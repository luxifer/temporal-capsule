package capsule

import (
	"bytes"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"

	"temporal-capsule/internal/httpx"
)

// GET /c/<token> → 308 to /c/<token>/ (invalid token → neutral 404).
func (a *App) handleFrontRoot(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		httpx.Neutral404(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, "/c/"+a.capsuleToken+"/", http.StatusPermanentRedirect)
}

// GET /c/<token>/ and /c/<token>/<file>: serves the embedded web/dist (index.html for the root).
func (a *App) handleFrontFile(w http.ResponseWriter, r *http.Request) {
	if !a.validCapsuleToken(r.PathValue("token")) {
		httpx.Neutral404(w)
		return
	}
	p := r.PathValue("path")
	if p == "" {
		p = "index.html"
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, "..") || strings.ContainsAny(p, "\\:\x00") {
		httpx.Neutral404(w)
		return
	}
	clean := path.Clean(p)
	if clean == "." || clean == "" || clean == ".." || strings.HasPrefix(clean, "../") {
		httpx.Neutral404(w)
		return
	}
	// archive.html is the viewer template: it is only served inside the sealed archive.
	if clean == "archive.html" {
		httpx.Neutral404(w)
		return
	}
	data, err := fs.ReadFile(a.distFS, clean)
	if err != nil {
		httpx.Neutral404(w)
		return
	}

	h := w.Header()
	h.Set("Content-Type", httpx.ContentTypeFor(clean))
	switch {
	case clean == "sw.js" || clean == "manifest.webmanifest" || strings.HasSuffix(clean, ".html"):
		h.Set("Cache-Control", "no-cache")
	default:
		h.Set("Cache-Control", "public, max-age=3600")
	}
	http.ServeContent(w, r, clean, time.Time{}, bytes.NewReader(data))
}
