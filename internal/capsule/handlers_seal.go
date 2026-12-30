package capsule

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/archive"
	"temporal-capsule/internal/config"
	"temporal-capsule/internal/httpx"
)

// --- Dual confirmation (ready) ---

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (a *App) handleReady(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	me := a.authenticate(r)
	if me == nil {
		writeUnauthorized(w)
		return
	}

	var body struct {
		Ready *bool `json:"ready"`
	}
	if err := decodeJSONBody(w, r, 4<<10, &body, false); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "Invalid JSON body ({\"ready\":true|false} expected).")
		return
	}
	if body.Ready == nil {
		httpx.WriteError(w, http.StatusUnprocessableEntity, "invalid_ready", "The ready field (boolean) is required.")
		return
	}

	var rs readyState
	err := a.withTx(func(tx dbx.Builder) error {
		s, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if s.Sealed == 1 {
			return errSealed
		}
		if _, err := tx.NewQuery(`UPDATE profiles SET ready = {:r} WHERE id = {:id}`).
			Bind(dbx.Params{"r": boolToInt(*body.Ready), "id": me.ID}).Execute(); err != nil {
			return err
		}
		ps, err := listProfiles(tx)
		if err != nil {
			return err
		}
		rs = readyState{Me: *body.Ready}
		for _, p := range ps {
			if p.ID != me.ID {
				rs.Partner = p.Ready == 1
			}
		}
		rs.Both = rs.Me && rs.Partner
		return nil
	})
	if errors.Is(err, errSealed) {
		writeSealed(w)
		return
	}
	if err != nil {
		a.internalError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rs)
}

// --- Sealing ---

func hashFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func (a *App) handleSeal(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	if a.authenticate(r) == nil {
		writeUnauthorized(w)
		return
	}

	// Idempotent fast path: already sealed → 200 with the sealed payload.
	if s, err := a.settings(); err == nil && s.Sealed == 1 {
		httpx.WriteJSON(w, http.StatusOK, a.sealedPayload(s))
		return
	}

	a.sealMu.Lock()
	defer a.sealMu.Unlock()

	// Re-check under the sealing lock.
	if s, err := a.settings(); err != nil {
		a.internalError(w, err)
		return
	} else if s.Sealed == 1 {
		httpx.WriteJSON(w, http.StatusOK, a.sealedPayload(s))
		return
	}

	// All writes are blocked during sealing: no entry can be created or modified
	// between the data snapshot and the "sealed" flag.
	a.mu.Lock()
	payload, err := a.sealLocked()
	a.mu.Unlock()

	switch {
	case errors.Is(err, errNotReady):
		httpx.WriteError(w, http.StatusConflict, "not_ready", "The capsule is not ready to be sealed.")
		return
	case errors.Is(err, errAlreadySealed):
		// Should not happen (locks); return the current payload.
		if s, e := a.settings(); e == nil && s.Sealed == 1 {
			httpx.WriteJSON(w, http.StatusOK, a.sealedPayload(s))
			return
		}
		a.internalError(w, err)
		return
	case err != nil:
		// Failure: the capsule remains unsealed (no change to capsule_settings).
		a.logger.Printf("Sealing failed: %v", err)
		httpx.WriteError(w, http.StatusInternalServerError, "seal_failed", "Sealing failed; the capsule remains unsealed.")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, payload)
}

// sealLocked requires the caller to hold a.mu (and a.sealMu).
// Generates the archive into a temporary file, computes its SHA-256, publishes it by
// atomic rename, then marks the capsule as sealed in the same SQLite transaction.
func (a *App) sealLocked() (sealedPayload, error) {
	var payload sealedPayload

	s, err := loadSettings(a.db())
	if err != nil {
		return payload, err
	}
	if s.Sealed == 1 {
		return payload, errAlreadySealed
	}

	profiles, err := listProfiles(a.db())
	if err != nil {
		return payload, err
	}
	if len(profiles) != maxProfiles {
		return payload, errNotReady
	}
	for _, p := range profiles {
		if p.Ready != 1 {
			return payload, errNotReady
		}
	}

	entries, err := listEntries(a.db())
	if err != nil {
		return payload, err
	}
	archiveEntries := make([]archive.Entry, 0, len(entries))
	for _, e := range entries {
		ae := archive.Entry{
			ID:          e.ID,
			Kind:        e.Kind,
			Text:        e.Body,
			Timezone:    e.Timezone,
			CreatedAt:   e.CreatedAt,
			CreatedAtNS: e.CreatedAtNS,
			UpdatedAt:   e.UpdatedAt,
			AuthorName:  e.AuthorName,
			MediaMime:   e.MediaMime,
			DurationMs:  e.DurationMs,
		}
		if e.MediaFile != "" {
			ae.MediaPath = filepath.Join(a.mediaDir, e.MediaFile)
		}
		archiveEntries = append(archiveEntries, ae)
	}

	now := time.Now().UTC().Truncate(time.Second)
	sealedAt := config.FormatTime(now)
	openingToken := newTokenMust(32)
	downloadToken := newTokenMust(32)
	openingURL := a.openingURL(openingToken)
	archiveDir := filepath.Join(a.cfg.DataDir, "archive")

	if err := os.MkdirAll(archiveDir, 0o755); err != nil {
		return payload, err
	}
	tmp, err := os.CreateTemp(archiveDir, ".tmp-archive-*.zip")
	if err != nil {
		return payload, err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), maxSealDuration)
	defer cancel()

	stats, err := archive.BuildZip(ctx, archive.BuildInput{
		OpeningAt:    a.cfg.OpenAtText(),
		SealedAt:     sealedAt,
		OpeningToken: openingToken,
		OpeningURL:   openingURL,
		DistFS:       a.distFS,
		Entries:      archiveEntries,
		Tools:        a.tools,
		Logf:         a.logger.Printf,
	}, tmp)
	if err != nil {
		return payload, err
	}
	if err := tmp.Sync(); err != nil {
		return payload, err
	}
	if err := tmp.Close(); err != nil {
		return payload, err
	}

	sha, size, err := hashFile(tmpPath)
	if err != nil {
		return payload, err
	}

	// Atomic publication: rename within the same directory.
	finalPath := filepath.Join(archiveDir, archive.ArchiveFilename)
	if err := os.Rename(tmpPath, finalPath); err != nil {
		return payload, err
	}
	cleanupTmp = false // tmpPath no longer exists

	// Atomic marking in the database: either everything is sealed, or nothing is.
	filename := archive.ArchiveFilename
	err = a.txLocked(func(tx dbx.Builder) error {
		cur, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if cur.Sealed == 1 {
			return errAlreadySealed
		}
		res, err := tx.NewQuery(`UPDATE capsule_settings
			SET sealed = 1, sealed_at = {:sa}, download_token = {:dt}, opening_token = {:ot}, sha256 = {:sha}, size_bytes = {:sz}, archive_filename = {:fn}
			WHERE id = 1 AND sealed = 0`).
			Bind(dbx.Params{
				"sa": sealedAt, "dt": downloadToken, "ot": openingToken, "sha": sha, "sz": size, "fn": filename,
			}).Execute()
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return errors.New("sealing update: no row modified")
		}
		return nil
	})
	if err != nil {
		// Failure after rename: remove the archive so the capsule stays cleanly unsealed.
		_ = os.Remove(finalPath)
		return payload, err
	}

	s.Sealed = 1
	s.SealedAt = sealedAt
	s.DownloadToken = downloadToken
	s.OpeningToken = openingToken
	s.SHA256 = sha
	s.SizeBytes = size
	s.ArchiveFilename = filename
	payload = a.sealedPayload(s)

	a.logger.Printf("Archive generated: %d entries, %d media files, %d bytes", stats.Entries, stats.Media, size)
	a.logSealed(s)
	return payload, nil
}

// --- Public secret download ---

func (a *App) handleDownload(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("downloadToken")
	filename := r.PathValue("filename")

	s, err := a.settings()
	if err != nil {
		a.internalError(w, err)
		return
	}
	// Invalid token, unsealed capsule or unexpected filename → neutral 404.
	if s.Sealed != 1 || s.DownloadToken == "" || s.ArchiveFilename == "" ||
		!tokensEqual(tok, s.DownloadToken) || filename != s.ArchiveFilename || filename != archive.ArchiveFilename {
		httpx.Neutral404(w)
		return
	}

	path := filepath.Join(a.cfg.DataDir, "archive", archive.ArchiveFilename)
	f, err := os.Open(path)
	if err != nil {
		a.logger.Printf("Sealed archive not found on disk: %v", err)
		httpx.Neutral404(w)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		httpx.Neutral404(w)
		return
	}

	h := w.Header()
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", `attachment; filename="`+archive.ArchiveFilename+`"`)
	h.Set("Cache-Control", "no-store")
	http.ServeContent(w, r, archive.ArchiveFilename, info.ModTime(), f)
}
