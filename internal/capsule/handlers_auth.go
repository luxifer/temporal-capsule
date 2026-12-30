package capsule

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/archive"
	"temporal-capsule/internal/config"
	"temporal-capsule/internal/httpx"
)

// --- Health, robots, root ---

func (a *App) handleHealthz(w http.ResponseWriter, r *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (a *App) handleRobots(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, archive.RobotsTxt)
	}
}

// --- Validation ---

// validateName applies the contract rule: 1 to 40 characters after trim.
func validateName(raw string) (string, bool) {
	name := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(name)
	if n < 1 || n > 40 {
		return "", false
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	return name, true
}

// validateTimezone checks that a timezone is a valid IANA timezone.
func validateTimezone(raw string) (string, bool) {
	tz := strings.TrimSpace(raw)
	if tz == "" || tz == "Local" || len(tz) > 64 {
		return "", false
	}
	if strings.HasPrefix(tz, "/") || strings.Contains(tz, "..") || strings.ContainsAny(tz, "\\\x00") {
		return "", false
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return "", false
	}
	return tz, true
}

// parseClientTime parses an RFC3339 createdAt and normalizes it to UTC.
// Wide bounds (2000-2100) to avoid any UnixNano overflow.
func parseClientTime(raw string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(raw))
	if err != nil {
		return time.Time{}, false
	}
	u := t.UTC()
	if u.Year() < 2000 || u.Year() > 2100 {
		return time.Time{}, false
	}
	return u, true
}

// decodeJSONBody decodes a JSON body limited to max bytes. An empty body is accepted if allowEmpty.
func decodeJSONBody(w http.ResponseWriter, r *http.Request, max int64, dst any, allowEmpty bool) error {
	r.Body = http.MaxBytesReader(w, r.Body, max)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		if allowEmpty {
			return nil
		}
		return io.ErrUnexpectedEOF
	}
	return json.Unmarshal(data, dst)
}

// --- State ---

func (a *App) handleState(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	s, err := a.settings()
	if err != nil {
		a.internalError(w, err)
		return
	}
	profiles, err := listProfiles(a.db())
	if err != nil {
		a.internalError(w, err)
		return
	}
	sealed := s.Sealed == 1
	count := len(profiles)
	openAt := a.cfg.OpenAtText()

	me := a.authenticate(r)
	if me == nil {
		httpx.WriteJSON(w, http.StatusOK, unauthState{
			Sealed:       sealed,
			ProfileCount: count,
			CanRegister:  !sealed && count < maxProfiles,
			OpenAt:       openAt,
		})
		return
	}

	resp := authState{
		Sealed:       sealed,
		ProfileCount: count,
		CanRegister:  false, // one profile per browser/session
		OpenAt:       openAt,
		Profile:      profileView{ID: me.ID, Name: me.Name, Timezone: me.Timezone},
	}
	partnerReady := false
	for _, p := range profiles {
		if p.ID != me.ID {
			resp.Partner = &partnerView{ID: p.ID, Name: p.Name}
			partnerReady = p.Ready == 1
		}
	}
	if sealed {
		payload := a.sealedPayload(s)
		resp.SealedAt = payload.SealedAt
		d := payload.Download
		o := payload.Opening
		resp.Download = &d
		resp.Opening = &o
	} else {
		readyMe := me.Ready == 1
		resp.Ready = &readyState{Me: readyMe, Partner: partnerReady, Both: readyMe && partnerReady}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// sealedPayload builds the sealed payload from the persisted settings.
func (a *App) sealedPayload(s capsuleSettings) sealedPayload {
	return sealedPayload{
		Sealed:   true,
		SealedAt: s.SealedAt,
		Download: downloadInfo{
			URL:       a.downloadURL(s),
			Filename:  s.ArchiveFilename,
			SizeBytes: s.SizeBytes,
			SHA256:    s.SHA256,
		},
		Opening: openingInfo{
			Token: s.OpeningToken,
			URL:   a.openingURL(s.OpeningToken),
		},
	}
}

func (a *App) logSealed(s capsuleSettings) {
	a.logger.Printf("Capsule sealed: %s", s.SealedAt)
	a.logger.Printf("Download: %s", a.downloadURL(s))
	a.logger.Printf("Opening folder: %s", s.OpeningToken)
	a.logger.Printf("Opening URL: %s", a.openingURL(s.OpeningToken))
	a.logger.Printf("SHA-256: %s", s.SHA256)
}

// --- Registration ---

func (a *App) handleRegister(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}

	var body struct {
		Name     string `json:"name"`
		Timezone string `json:"timezone"`
	}
	if err := decodeJSONBody(w, r, 16<<10, &body, false); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "bad_request", "Invalid JSON body.")
		return
	}
	name, ok := validateName(body.Name)
	if !ok {
		httpx.WriteError(w, http.StatusUnprocessableEntity, "invalid_name", "The name must be between 1 and 40 characters.")
		return
	}
	tzRaw := strings.TrimSpace(body.Timezone)
	if tzRaw == "" {
		tzRaw = "UTC"
	}
	tz, ok := validateTimezone(tzRaw)
	if !ok {
		httpx.WriteError(w, http.StatusUnprocessableEntity, "invalid_timezone", "Invalid IANA timezone.")
		return
	}

	// One profile per browser/session.
	if a.authenticate(r) != nil {
		httpx.WriteError(w, http.StatusConflict, "already_registered", "A session is already active in this browser.")
		return
	}

	var resp registerResponse
	var sessionToken string
	err := a.withTx(func(tx dbx.Builder) error {
		s, err := loadSettings(tx)
		if err != nil {
			return err
		}
		if s.Sealed == 1 {
			return errSealed
		}
		n, err := countProfiles(tx)
		if err != nil {
			return err
		}
		if n >= maxProfiles {
			return errCapsuleFull
		}

		now := time.Now().UTC()
		nowText := config.FormatTime(now.Truncate(time.Second))
		id := newID()
		if _, err := tx.NewQuery(`INSERT INTO profiles (id, name, timezone, ready, created_at) VALUES ({:id}, {:name}, {:tz}, 0, {:c})`).
			Bind(dbx.Params{"id": id, "name": name, "tz": tz, "c": nowText}).Execute(); err != nil {
			if strings.Contains(err.Error(), "capsule_full") {
				return errCapsuleFull
			}
			return err
		}

		recoveryToken := newTokenMust(32)
		if _, err := tx.NewQuery(`INSERT INTO recovery_tokens (token_hash, profile_id, created_at) VALUES ({:h}, {:p}, {:c})`).
			Bind(dbx.Params{"h": hashToken(recoveryToken), "p": id, "c": nowText}).Execute(); err != nil {
			return err
		}

		sessionToken = newTokenMust(32)
		if _, err := tx.NewQuery(`INSERT INTO sessions (token_hash, profile_id, created_at, expires_at_ns) VALUES ({:h}, {:p}, {:c}, {:e})`).
			Bind(dbx.Params{
				"h": hashToken(sessionToken),
				"p": id,
				"c": nowText,
				"e": now.Add(sessionDuration).UnixNano(),
			}).Execute(); err != nil {
			return err
		}

		resp = registerResponse{
			Profile:     profileView{ID: id, Name: name, Timezone: tz},
			RecoveryURL: a.cfg.PublicURL + "/recover/" + recoveryToken,
		}
		return nil
	})

	switch {
	case errors.Is(err, errSealed):
		httpx.WriteError(w, http.StatusConflict, "sealed", "The capsule is already sealed: registration is closed.")
		return
	case errors.Is(err, errCapsuleFull):
		httpx.WriteError(w, http.StatusConflict, "capsule_full", "This capsule is full: two profiles already exist.")
		return
	case err != nil:
		a.internalError(w, err)
		return
	}

	a.setSessionCookie(w, r, sessionToken)
	httpx.WriteJSON(w, http.StatusCreated, resp)
}

// --- Recovery link ---

func (a *App) handleRecover(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("recoveryToken")
	if tok == "" || len(tok) > 512 {
		httpx.Neutral404(w)
		return
	}
	h := hashToken(tok)

	var sessionToken string
	err := a.withTx(func(tx dbx.Builder) error {
		var profileID string
		err := tx.NewQuery(`SELECT profile_id FROM recovery_tokens WHERE token_hash = {:h}`).
			Bind(dbx.Params{"h": h}).Row(&profileID)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		now := time.Now().UTC()
		sessionToken = newTokenMust(32)
		_, err = tx.NewQuery(`INSERT INTO sessions (token_hash, profile_id, created_at, expires_at_ns) VALUES ({:h}, {:p}, {:c}, {:e})`).
			Bind(dbx.Params{
				"h": hashToken(sessionToken),
				"p": profileID,
				"c": config.FormatTime(now.Truncate(time.Second)),
				"e": now.Add(sessionDuration).UnixNano(),
			}).Execute()
		return err
	})
	if errors.Is(err, errNotFound) {
		httpx.Neutral404(w)
		return
	}
	if err != nil {
		a.internalError(w, err)
		return
	}

	// The recovery link remains valid before and after sealing, and can be reused.
	a.setSessionCookie(w, r, sessionToken)
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, a.publicBase(r)+"/c/"+a.capsuleToken+"/", http.StatusSeeOther)
}
