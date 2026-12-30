package capsule

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/config"
	"temporal-capsule/internal/httpx"
	"temporal-capsule/internal/media"
)

// Contract limits (section 3.4).
const (
	maxTextRunes       = 5000
	maxCaptionRunes    = 1000
	maxPhotoBytes      = 25 << 20 // 25 MiB
	maxAudioBytes      = 30 << 20 // 30 MiB
	maxAudioMs         = 300000   // 5 minutes
	maxBodyBytes       = maxAudioBytes + (1 << 20)
	maxMemoryMultipart = 8 << 20
)

type apiErr struct {
	status  int
	code    string
	message string
}

func writeAPIErr(w http.ResponseWriter, e *apiErr) {
	httpx.WriteError(w, e.status, e.code, e.message)
}

// --- Multipart form ---

type entryForm struct {
	kind        string
	hasKind     bool
	text        string
	hasText     bool
	timezone    string
	hasTimezone bool
	createdAt   string
	hasCreated  bool
	durationMs  int64
	hasDuration bool

	media        *multipart.FileHeader
	tooManyMedia bool
	badFileField string
}

// parseEntryForm parses a multipart form without ever exceeding maxBodyBytes.
// On success, the caller must call r.MultipartForm.RemoveAll().
func parseEntryForm(w http.ResponseWriter, r *http.Request) (*entryForm, *apiErr) {
	ct := r.Header.Get("Content-Type")
	if ct == "" || !strings.HasPrefix(strings.ToLower(ct), "multipart/form-data") {
		return nil, &apiErr{http.StatusBadRequest, "bad_request", "A multipart/form-data form is expected."}
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	if err := r.ParseMultipartForm(maxMemoryMultipart); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return nil, &apiErr{http.StatusRequestEntityTooLarge, "too_large", "The file exceeds the maximum allowed size."}
		}
		return nil, &apiErr{http.StatusBadRequest, "bad_request", "Invalid multipart form."}
	}

	f := &entryForm{}
	vals := r.MultipartForm.Value
	first := func(key string) (string, bool) {
		v, ok := vals[key]
		if !ok || len(v) == 0 {
			return "", ok
		}
		return v[0], true
	}
	f.kind, f.hasKind = first("kind")
	f.text, f.hasText = first("text")
	f.timezone, f.hasTimezone = first("timezone")
	f.createdAt, f.hasCreated = first("createdAt")
	if raw, ok := first("durationMs"); ok {
		f.hasDuration = true
		n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil || n < 0 {
			return nil, &apiErr{http.StatusUnprocessableEntity, "invalid_duration", "Invalid durationMs."}
		}
		f.durationMs = n
	}

	var files []*multipart.FileHeader
	var keys []string
	for key, hs := range r.MultipartForm.File {
		for _, h := range hs {
			// Empty file input (null name and size): ignored.
			if h.Filename == "" && h.Size == 0 {
				continue
			}
			files = append(files, h)
			keys = append(keys, key)
		}
	}
	switch {
	case len(files) > 1:
		f.tooManyMedia = true
	case len(files) == 1:
		if keys[0] != "media" {
			f.badFileField = keys[0]
			f.media = files[0] // present but wrong field → rejected by the caller
		} else {
			f.media = files[0]
		}
	}
	return f, nil
}

// validateTextForKind applies the text (5000) / caption (1000) limits and the
// content requirements: only the text of a kind=text memory is required and
// non-empty after trim. The caption is optional (empty string accepted, ≤ 1000 runes)
// for kind=photo as well as kind=audio (contract §1, §3.4, §6).
func validateTextForKind(kind, text string, requireText bool) *apiErr {
	if kind == "text" {
		if utf8.RuneCountInString(text) > maxTextRunes {
			return &apiErr{http.StatusUnprocessableEntity, "text_too_long", "The text is too long (max 5000 characters)."}
		}
		if requireText && strings.TrimSpace(text) == "" {
			return &apiErr{http.StatusUnprocessableEntity, "text_required", "The text is required."}
		}
		return nil
	}
	if utf8.RuneCountInString(text) > maxCaptionRunes {
		return &apiErr{http.StatusUnprocessableEntity, "caption_too_long", "The caption is too long (max 1000 characters)."}
	}
	return nil
}

// normalizeCaption turns a caption made only of whitespace into the empty string
// (photo and audio); non-empty captions are kept as-is.
func normalizeCaption(kind, text string) string {
	if kind != "text" && strings.TrimSpace(text) == "" {
		return ""
	}
	return text
}

var allowedMediaTypes = map[string]bool{
	"text":  true,
	"photo": true,
	"audio": true,
}

// resolveMediaMime validates the declared MIME type (or guesses it if generic/absent).
func resolveMediaMime(kind, declared string, head []byte) (string, bool) {
	canon := func(s string) (string, bool) {
		if kind == "photo" {
			return media.CanonicalPhotoMime(s)
		}
		return media.CanonicalAudioMime(s)
	}
	base := ""
	if declared != "" {
		if mt, _, err := mime.ParseMediaType(declared); err == nil {
			base = strings.ToLower(strings.TrimSpace(mt))
		}
	}
	if base != "" && base != "application/octet-stream" {
		return canon(base)
	}
	if sniffed := media.SniffMime(head); sniffed != "" {
		return canon(sniffed)
	}
	return "", false
}

// saveMediaTemp copies the uploaded file into a temporary file in the media directory
// after validating the MIME type, binary signature and size.
func (a *App) saveMediaTemp(header *multipart.FileHeader, kind string, limit int64) (tmpPath, mimeType string, size int64, aerr *apiErr) {
	if header.Size > limit {
		return "", "", 0, &apiErr{http.StatusRequestEntityTooLarge, "too_large", "The media exceeds the maximum allowed size."}
	}
	src, err := header.Open()
	if err != nil {
		return "", "", 0, &apiErr{http.StatusBadRequest, "bad_request", "The uploaded media is unreadable."}
	}
	defer src.Close()

	tmp, err := os.CreateTemp(a.mediaDir, ".tmp-upload-*")
	if err != nil {
		return "", "", 0, &apiErr{http.StatusInternalServerError, "internal_error", internalErrorDetail}
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}

	head := make([]byte, 512)
	n, err := io.ReadFull(src, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		cleanup()
		return "", "", 0, &apiErr{http.StatusBadRequest, "bad_request", "The uploaded media is unreadable."}
	}
	head = head[:n]
	if n == 0 {
		cleanup()
		return "", "", 0, &apiErr{http.StatusUnprocessableEntity, "invalid_media", "The media is empty."}
	}
	mt, ok := resolveMediaMime(kind, header.Header.Get("Content-Type"), head)
	if !ok {
		cleanup()
		return "", "", 0, &apiErr{http.StatusUnprocessableEntity, "invalid_media_type", "This media type is not allowed for this entry type."}
	}
	if !media.MatchesMagic(mt, head) {
		cleanup()
		return "", "", 0, &apiErr{http.StatusUnprocessableEntity, "invalid_media_content", "The media content does not match its type."}
	}

	total := int64(n)
	if _, err := tmp.Write(head); err != nil {
		cleanup()
		return "", "", 0, &apiErr{http.StatusInternalServerError, "internal_error", internalErrorDetail}
	}
	copied, err := io.Copy(tmp, io.LimitReader(src, limit-total+1))
	if err != nil {
		cleanup()
		return "", "", 0, &apiErr{http.StatusBadRequest, "bad_request", "The uploaded media is unreadable."}
	}
	total += copied
	if total > limit {
		cleanup()
		return "", "", 0, &apiErr{http.StatusRequestEntityTooLarge, "too_large", "The media exceeds the maximum allowed size."}
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return "", "", 0, &apiErr{http.StatusInternalServerError, "internal_error", internalErrorDetail}
	}
	return tmpName, mt, total, nil
}

// probeDuration measures the duration via ffprobe; 0 if unavailable (non-blocking).
func (a *App) probeDuration(ctx context.Context, path string) int64 {
	d, err := a.tools.ProbeDurationMS(ctx, path)
	if err != nil || d < 0 {
		return 0
	}
	return d
}

// storeUpload moves a temporary file to its final name in DATA_DIR/media.
func (a *App) storeUpload(tmpPath, entryID string) (string, error) {
	name := entryID + "-" + newTokenMust(6) + ".bin"
	if err := os.Rename(tmpPath, filepath.Join(a.mediaDir, name)); err != nil {
		return "", err
	}
	return name, nil
}

func (a *App) ownEntryViewFrom(e Entry) ownEntryView {
	v := ownEntryView{
		ID:        e.ID,
		Kind:      e.Kind,
		Text:      e.Body,
		CreatedAt: e.CreatedAt,
		UpdatedAt: e.UpdatedAt,
		Timezone:  e.Timezone,
		Author:    authorView{ID: e.ProfileID, Name: e.AuthorName},
		Redacted:  false,
	}
	if e.Kind == "photo" || e.Kind == "audio" {
		v.MediaURL = "/api/capsule/" + a.capsuleToken + "/media/" + e.ID
		v.MediaMime = e.MediaMime
		if e.Kind == "audio" {
			d := e.DurationMs
			v.DurationMs = &d
		}
	}
	return v
}

// redactedEntryViewFrom builds the redacted view: only the 6 allowed fields.
func redactedEntryViewFrom(e Entry) redactedEntryView {
	return redactedEntryView{
		ID:        e.ID,
		Kind:      e.Kind,
		CreatedAt: e.CreatedAt,
		Timezone:  e.Timezone,
		Author:    authorView{ID: e.ProfileID, Name: e.AuthorName},
		Redacted:  true,
	}
}

// --- Timeline ---

func (a *App) handleTimeline(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}
	entries, err := listEntries(a.db())
	if err != nil {
		a.internalError(w, err)
		return
	}
	resp := timelineResponse{
		Profile: profileView{ID: me.ID, Name: me.Name, Timezone: me.Timezone},
		Entries: make([]any, 0, len(entries)),
	}
	for _, e := range entries {
		if e.ProfileID == me.ID {
			resp.Entries = append(resp.Entries, a.ownEntryViewFrom(e))
		} else {
			// Strict redaction: dedicated type, never the content fields.
			resp.Entries = append(resp.Entries, redactedEntryViewFrom(e))
		}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// --- Creation ---

func (a *App) handleCreateEntry(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}
	if s, err := a.settings(); err != nil {
		a.internalError(w, err)
		return
	} else if s.Sealed == 1 {
		writeSealed(w)
		return
	}

	form, aerr := parseEntryForm(w, r)
	if aerr != nil {
		writeAPIErr(w, aerr)
		return
	}
	defer r.MultipartForm.RemoveAll()

	if form.tooManyMedia {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "too_many_media", "Only one media file is allowed per entry."})
		return
	}
	if form.badFileField != "" {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_field", "The file must be sent in the \"media\" field."})
		return
	}
	if !form.hasKind {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_kind", "The kind field is required (text, photo or audio)."})
		return
	}
	kind := strings.TrimSpace(form.kind)
	if !allowedMediaTypes[kind] {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_kind", "Invalid entry type (text, photo or audio)."})
		return
	}

	text := ""
	if form.hasText {
		text = form.text
	}
	if e := validateTextForKind(kind, text, true); e != nil {
		writeAPIErr(w, e)
		return
	}
	text = normalizeCaption(kind, text)

	tz := me.Timezone
	if form.hasTimezone {
		t, ok := validateTimezone(form.timezone)
		if !ok {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_timezone", "Invalid IANA timezone."})
			return
		}
		tz = t
	}

	now := time.Now().UTC()
	created := now.Truncate(time.Millisecond)
	if form.hasCreated {
		t, ok := parseClientTime(form.createdAt)
		if !ok {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_created_at", "createdAt must be a valid RFC3339 date."})
			return
		}
		created = t
	}
	updated := now.Truncate(time.Microsecond)
	if updated.Equal(created) {
		updated = updated.Add(time.Microsecond)
	}

	// Optional media: temporary file cleaned up if an error occurs before final storage.
	var tmpPath, mediaMime string
	var mediaSize, durationMs int64
	cleanupTmp := func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
			tmpPath = ""
		}
	}
	defer cleanupTmp()

	switch kind {
	case "text":
		if form.media != nil {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "unexpected_media", "Media is not allowed for a text entry."})
			return
		}
	case "photo":
		if form.media == nil {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "media_required", "A photo is required for this entry type."})
			return
		}
		tmp, mt, sz, e := a.saveMediaTemp(form.media, kind, maxPhotoBytes)
		if e != nil {
			writeAPIErr(w, e)
			return
		}
		// HEIC/HEIF is accepted at upload but stored as JPEG for browser
		// compatibility. Failure returns 422 photo_conversion_failed and no entry.
		if media.IsHEICLike(mt) {
			jpegTmp, jpegSize, err := a.convertHEICToJPEG(r.Context(), tmp)
			if err != nil {
				_ = os.Remove(tmp)
				a.logger.Printf("HEIC/HEIF photo conversion failed: %v", err)
				writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "photo_conversion_failed", "The HEIC/HEIF photo could not be converted to JPEG."})
				return
			}
			_ = os.Remove(tmp)
			tmp, mt, sz = jpegTmp, media.MimeJPEG, jpegSize
		}
		tmpPath, mediaMime, mediaSize = tmp, mt, sz
	case "audio":
		if form.media == nil {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "media_required", "An audio is required for this entry type."})
			return
		}
		tmp, mt, sz, e := a.saveMediaTemp(form.media, kind, maxAudioBytes)
		if e != nil {
			writeAPIErr(w, e)
			return
		}
		tmpPath, mediaMime, mediaSize = tmp, mt, sz
		probed := a.probeDuration(r.Context(), tmp)
		declared := int64(0)
		if form.hasDuration {
			declared = form.durationMs
		}
		eff := declared
		if probed > eff {
			eff = probed
		}
		if eff > maxAudioMs {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "audio_too_long", "The audio is too long (max 5 minutes)."})
			return
		}
		durationMs = declared
		if probed > 0 {
			durationMs = probed
		}
	}

	id := newID()
	var storedName string
	if tmpPath != "" {
		name, err := a.storeUpload(tmpPath, id)
		if err != nil {
			a.internalError(w, err)
			return
		}
		tmpPath = ""
		storedName = name
	}

	entry := Entry{
		ID:          id,
		ProfileID:   me.ID,
		Kind:        kind,
		Body:        text,
		Timezone:    tz,
		CreatedAt:   config.FormatTime(created),
		CreatedAtNS: created.UnixNano(),
		UpdatedAt:   config.FormatTime(updated),
		MediaFile:   storedName,
		MediaMime:   mediaMime,
		MediaSize:   mediaSize,
		DurationMs:  durationMs,
		AuthorName:  me.Name,
	}

	err := a.withTx(func(tx dbx.Builder) error {
		s, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if s.Sealed == 1 {
			return errSealed
		}
		_, err = tx.NewQuery(`INSERT INTO entries (id, profile_id, kind, body, timezone, created_at, created_at_ns, updated_at, media_file, media_mime, media_size, duration_ms)
			VALUES ({:id}, {:pid}, {:kind}, {:body}, {:tz}, {:ca}, {:cans}, {:ua}, {:mf}, {:mm}, {:ms}, {:dm})`).
			Bind(dbx.Params{
				"id": entry.ID, "pid": entry.ProfileID, "kind": entry.Kind, "body": entry.Body,
				"tz": entry.Timezone, "ca": entry.CreatedAt, "cans": entry.CreatedAtNS, "ua": entry.UpdatedAt,
				"mf": entry.MediaFile, "mm": entry.MediaMime, "ms": entry.MediaSize, "dm": entry.DurationMs,
			}).Execute()
		return err
	})
	if err != nil {
		if storedName != "" {
			_ = os.Remove(filepath.Join(a.mediaDir, storedName))
		}
		if errors.Is(err, errSealed) {
			writeSealed(w)
			return
		}
		a.internalError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, a.ownEntryViewFrom(entry))
}

// --- Update ---

func (a *App) handleUpdateEntry(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}
	if s, err := a.settings(); err != nil {
		a.internalError(w, err)
		return
	} else if s.Sealed == 1 {
		writeSealed(w)
		return
	}

	id := r.PathValue("id")
	existing, err := entryByID(a.db(), id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeAPINotFound(w)
		} else {
			a.internalError(w, err)
		}
		return
	}
	// Only its own entries: the other's → 404.
	if existing.ProfileID != me.ID {
		writeAPINotFound(w)
		return
	}

	form, aerr := parseEntryForm(w, r)
	if aerr != nil {
		writeAPIErr(w, aerr)
		return
	}
	defer r.MultipartForm.RemoveAll()

	if form.tooManyMedia {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "too_many_media", "Only one media file is allowed per entry."})
		return
	}
	if form.badFileField != "" {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_field", "The file must be sent in the \"media\" field."})
		return
	}
	// kind and createdAt are not editable via PUT (ignored if present).

	newBody := existing.Body
	if form.hasText {
		if e := validateTextForKind(existing.Kind, form.text, true); e != nil {
			writeAPIErr(w, e)
			return
		}
		newBody = form.text
	}
	// Optional caption for photo and audio: a PUT that empties it is accepted, a
	// whitespace-only caption is equivalent to an empty caption (only kind=text stays
	// required and non-empty, checked above). The media is not touched in this case.
	newBody = normalizeCaption(existing.Kind, newBody)
	if existing.Kind == "text" && form.media != nil {
		writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "unexpected_media", "Media is not allowed for a text entry."})
		return
	}

	newTZ := existing.Timezone
	if form.hasTimezone {
		t, ok := validateTimezone(form.timezone)
		if !ok {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "invalid_timezone", "Invalid IANA timezone."})
			return
		}
		newTZ = t
	}

	newDuration := existing.DurationMs
	if existing.Kind == "audio" && form.hasDuration {
		if form.durationMs > maxAudioMs {
			writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "audio_too_long", "The audio is too long (max 5 minutes)."})
			return
		}
		newDuration = form.durationMs
	}

	var newTmp, newMime string
	var newSize int64
	hasNewMedia := false
	defer func() {
		if newTmp != "" {
			_ = os.Remove(newTmp)
		}
	}()
	if form.media != nil {
		limit := int64(maxPhotoBytes)
		if existing.Kind == "audio" {
			limit = maxAudioBytes
		}
		tmp, mt, sz, e := a.saveMediaTemp(form.media, existing.Kind, limit)
		if e != nil {
			writeAPIErr(w, e)
			return
		}
		// Replacement HEIC/HEIF photo: convert to JPEG at upload (422
		// photo_conversion_failed on failure; the existing entry is untouched).
		if existing.Kind == "photo" && media.IsHEICLike(mt) {
			jpegTmp, jpegSize, err := a.convertHEICToJPEG(r.Context(), tmp)
			if err != nil {
				_ = os.Remove(tmp)
				a.logger.Printf("HEIC/HEIF photo conversion failed: %v", err)
				writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "photo_conversion_failed", "The HEIC/HEIF photo could not be converted to JPEG."})
				return
			}
			_ = os.Remove(tmp)
			tmp, mt, sz = jpegTmp, media.MimeJPEG, jpegSize
		}
		newTmp, newMime, newSize, hasNewMedia = tmp, mt, sz, true
		if existing.Kind == "audio" {
			probed := a.probeDuration(r.Context(), tmp)
			declared := int64(0)
			if form.hasDuration {
				declared = form.durationMs
			}
			eff := declared
			if probed > eff {
				eff = probed
			}
			if eff > maxAudioMs {
				writeAPIErr(w, &apiErr{http.StatusUnprocessableEntity, "audio_too_long", "The audio is too long (max 5 minutes)."})
				return
			}
			if probed > 0 {
				newDuration = probed
			}
		}
	}

	// updatedAt strictly after createdAt, createdAt preserved.
	now := time.Now().UTC().Truncate(time.Microsecond)
	if now.UnixNano() <= existing.CreatedAtNS {
		now = time.Unix(0, existing.CreatedAtNS+1000).UTC()
	}
	updatedAt := config.FormatTime(now)

	newFile, newMimeStored, newSizeStored := existing.MediaFile, existing.MediaMime, existing.MediaSize
	if hasNewMedia {
		name, err := a.storeUpload(newTmp, existing.ID)
		if err != nil {
			a.internalError(w, err)
			return
		}
		newTmp = ""
		newFile, newMimeStored, newSizeStored = name, newMime, newSize
	}

	var saved Entry
	err = a.withTx(func(tx dbx.Builder) error {
		s, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if s.Sealed == 1 {
			return errSealed
		}
		cur, err := entryByID(tx, id)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if cur.ProfileID != me.ID {
			return errNotFound
		}
		if _, err := tx.NewQuery(`UPDATE entries SET body = {:body}, timezone = {:tz}, updated_at = {:ua}, media_file = {:mf}, media_mime = {:mm}, media_size = {:ms}, duration_ms = {:dm}
			WHERE id = {:id} AND profile_id = {:pid}`).
			Bind(dbx.Params{
				"body": newBody, "tz": newTZ, "ua": updatedAt, "mf": newFile, "mm": newMimeStored, "ms": newSizeStored,
				"dm": newDuration, "id": id, "pid": me.ID,
			}).Execute(); err != nil {
			return err
		}
		saved = cur
		saved.Body = newBody
		saved.Timezone = newTZ
		saved.UpdatedAt = updatedAt
		saved.MediaFile = newFile
		saved.MediaMime = newMimeStored
		saved.MediaSize = newSizeStored
		saved.DurationMs = newDuration
		return nil
	})
	if err != nil {
		if hasNewMedia && newFile != "" && newFile != existing.MediaFile {
			_ = os.Remove(filepath.Join(a.mediaDir, newFile))
		}
		switch {
		case errors.Is(err, errSealed):
			writeSealed(w)
		case errors.Is(err, errNotFound):
			writeAPINotFound(w)
		default:
			a.internalError(w, err)
		}
		return
	}

	// Old media deleted after commit.
	if hasNewMedia && existing.MediaFile != "" && existing.MediaFile != newFile {
		_ = os.Remove(filepath.Join(a.mediaDir, existing.MediaFile))
	}
	httpx.WriteJSON(w, http.StatusOK, a.ownEntryViewFrom(saved))
}

// --- Deletion ---

func (a *App) handleDeleteEntry(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}
	if s, err := a.settings(); err != nil {
		a.internalError(w, err)
		return
	} else if s.Sealed == 1 {
		writeSealed(w)
		return
	}

	id := r.PathValue("id")
	var mediaFile string
	err := a.withTx(func(tx dbx.Builder) error {
		s, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if s.Sealed == 1 {
			return errSealed
		}
		var e Entry
		if err := tx.NewQuery(`SELECT id, profile_id, media_file FROM entries WHERE id = {:id}`).
			Bind(dbx.Params{"id": id}).One(&e); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		if e.ProfileID != me.ID {
			return errNotFound
		}
		if _, err := tx.NewQuery(`DELETE FROM entries WHERE id = {:id} AND profile_id = {:pid}`).
			Bind(dbx.Params{"id": id, "pid": me.ID}).Execute(); err != nil {
			return err
		}
		mediaFile = e.MediaFile
		return nil
	})
	switch {
	case errors.Is(err, errSealed):
		writeSealed(w)
		return
	case errors.Is(err, errNotFound):
		writeAPINotFound(w)
		return
	case err != nil:
		a.internalError(w, err)
		return
	}
	if mediaFile != "" {
		_ = os.Remove(filepath.Join(a.mediaDir, mediaFile))
	}
	w.WriteHeader(http.StatusNoContent)
}

// --- Media ---

func (a *App) handleMedia(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}
	e, err := entryByID(a.db(), r.PathValue("id"))
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			a.logger.Printf("Internal error (media): %v", err)
		}
		writeAPINotFound(w)
		return
	}
	// Owner only: the other's media → 404, never served.
	if e.ProfileID != me.ID || e.MediaFile == "" {
		writeAPINotFound(w)
		return
	}
	f, err := os.Open(filepath.Join(a.mediaDir, e.MediaFile))
	if err != nil {
		writeAPINotFound(w)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		writeAPINotFound(w)
		return
	}
	h := w.Header()
	h.Set("Content-Type", e.MediaMime)
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Disposition", "inline")
	http.ServeContent(w, r, "", info.ModTime(), f)
}
