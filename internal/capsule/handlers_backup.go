package capsule

import (
	"context"
	"errors"
	"net/http"
	"os"

	"temporal-capsule/internal/backup"
	"temporal-capsule/internal/httpx"
)

// POST /api/capsule/<token>/backups — auth: generates an immediate encrypted backup.
func (a *App) handleCreateBackup(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	if a.authenticate(r) == nil {
		writeUnauthorized(w)
		return
	}
	if !a.backups.Enabled() {
		httpx.WriteError(w, http.StatusServiceUnavailable, "backup_not_configured", "Backups are not configured (BACKUP_PASSWORD is missing).")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), backupTimeout)
	defer cancel()
	info, err := a.backups.Create(ctx)
	if err != nil {
		a.logger.Printf("Encrypted backup failed: %v", err)
		httpx.WriteError(w, http.StatusInternalServerError, "backup_failed", "The backup failed.")
		return
	}
	a.logger.Printf("Encrypted backup created: backups/%s (%d bytes)", info.Filename, info.SizeBytes)
	httpx.WriteJSON(w, http.StatusOK, info)
}

// GET /api/capsule/<token>/backups/latest — auth: downloads the latest encrypted backup.
func (a *App) handleLatestBackup(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		writeAPINotFound(w)
		return
	}
	if a.authenticate(r) == nil {
		writeUnauthorized(w)
		return
	}
	if !a.backups.Enabled() {
		httpx.WriteError(w, http.StatusServiceUnavailable, "backup_not_configured", "Backups are not configured (BACKUP_PASSWORD is missing).")
		return
	}
	info, path, err := a.backups.Latest()
	if errors.Is(err, backup.ErrNoBackup) {
		httpx.WriteError(w, http.StatusNotFound, "not_found", "No backup available.")
		return
	}
	if err != nil {
		a.internalError(w, err)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		a.internalError(w, err)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		a.internalError(w, err)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", `attachment; filename="`+info.Filename+`"`)
	h.Set("Cache-Control", "no-store")
	http.ServeContent(w, r, info.Filename, st.ModTime(), f)
}
