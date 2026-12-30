package archive

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"temporal-capsule/internal/httpx"
)

const (
	maxExtractFiles   = 20000
	maxExtractBytes   = int64(8) << 30 // 8 GiB, zip-bomb safeguard
	maxArchiveTokenLn = 256
)

// Archive is a sealed archive safely extracted into a temporary directory.
type Archive struct {
	// Token is the opening token (name of the top-level folder containing index.html).
	Token string
	// Dir is the temporary extraction directory (removed by Close).
	Dir string

	robots  []byte
	handler http.Handler
}

// OpenArchive opens the ZIP, validates its tree, finds the opening folder
// and extracts the content into a temporary directory. Nothing is written outside it.
func OpenArchive(zipPath string) (*Archive, error) {
	if strings.TrimSpace(zipPath) == "" {
		return nil, errors.New("missing ZIP path")
	}
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, fmt.Errorf("opening ZIP: %w", err)
	}
	defer zr.Close()

	token, err := findOpeningToken(zr.File)
	if err != nil {
		return nil, err
	}
	robots, err := readRootFile(zr.File, "robots.txt")
	if err != nil {
		return nil, err
	}
	if len(robots) == 0 {
		robots = []byte(RobotsTxt)
	}

	tmpDir, err := os.MkdirTemp("", "capsule-archive-*")
	if err != nil {
		return nil, fmt.Errorf("temp directory: %w", err)
	}
	if err := extractZip(zr.File, tmpDir); err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, err
	}

	a := &Archive{Token: token, Dir: tmpDir, robots: robots}
	a.handler = a.buildHandler()
	return a, nil
}

// Close removes the temporary extraction directory.
func (a *Archive) Close() error {
	if a == nil || a.Dir == "" {
		return nil
	}
	err := os.RemoveAll(a.Dir)
	a.Dir = ""
	return err
}

// Handler returns the HTTP handler of the archive server (with security headers).
func (a *Archive) Handler() http.Handler {
	return a.handler
}

// validTokenChars only accepts characters safe for a folder name / URL segment.
func validTokenChars(s string) bool {
	if s == "" || len(s) > maxArchiveTokenLn {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
		default:
			return false
		}
	}
	return true
}

// safeZipName validates a ZIP entry name and returns its clean relative path (without trailing slash).
// Rejects absolute paths, `..`, empty segments, backslashes, Windows drives and NUL bytes.
func safeZipName(name string) (string, error) {
	if name == "" || !utf8.ValidString(name) {
		return "", fmt.Errorf("invalid ZIP entry name")
	}
	if strings.ContainsAny(name, "\\:\x00") {
		return "", fmt.Errorf("forbidden ZIP entry name: %q", name)
	}
	if strings.HasPrefix(name, "/") {
		return "", fmt.Errorf("absolute path forbidden in ZIP: %q", name)
	}
	trimmed := strings.TrimSuffix(name, "/")
	if trimmed == "" {
		return "", fmt.Errorf("empty ZIP entry name")
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("forbidden path in ZIP: %q", name)
		}
	}
	return trimmed, nil
}

// findOpeningToken looks for the single top-level folder containing index.html.
func findOpeningToken(files []*zip.File) (string, error) {
	candidates := map[string]bool{}
	for _, f := range files {
		name, err := safeZipName(f.Name)
		if err != nil {
			return "", err
		}
		segs := strings.Split(name, "/")
		if len(segs) == 2 && segs[1] == "index.html" && !f.FileInfo().IsDir() {
			if !validTokenChars(segs[0]) {
				return "", fmt.Errorf("invalid opening token in ZIP: %q", segs[0])
			}
			candidates[segs[0]] = true
		}
	}
	if len(candidates) == 0 {
		return "", errors.New("no opening folder (index.html) found in ZIP")
	}
	if len(candidates) > 1 {
		return "", errors.New("multiple opening folders found in ZIP")
	}
	for tok := range candidates {
		return tok, nil
	}
	return "", errors.New("opening token not found")
}

func readRootFile(files []*zip.File, name string) ([]byte, error) {
	for _, f := range files {
		clean, err := safeZipName(f.Name)
		if err != nil {
			return nil, err
		}
		if clean != name || f.FileInfo().IsDir() {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, fmt.Errorf("reading %s: %w", name, err)
		}
		b, err := io.ReadAll(io.LimitReader(rc, 1<<20))
		_ = rc.Close()
		if err != nil {
			return nil, fmt.Errorf("reading %s: %w", name, err)
		}
		return b, nil
	}
	return nil, nil
}

// extractZip extracts all entries into destDir after strict path validation.
func extractZip(files []*zip.File, destDir string) error {
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	var total int64
	count := 0

	for _, f := range files {
		clean, err := safeZipName(f.Name)
		if err != nil {
			return err
		}
		mode := f.Mode()
		if mode&os.ModeSymlink != 0 {
			return fmt.Errorf("symbolic link forbidden in ZIP: %q", f.Name)
		}
		if !mode.IsRegular() && !mode.IsDir() && mode != 0 {
			return fmt.Errorf("file type forbidden in ZIP: %q", f.Name)
		}
		target := filepath.Join(absDest, filepath.FromSlash(clean))
		rel, err := filepath.Rel(absDest, target)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
			return fmt.Errorf("path outside extraction directory: %q", f.Name)
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}

		count++
		if count > maxExtractFiles {
			return errors.New("too many files in ZIP")
		}
		if f.UncompressedSize64 > uint64(maxExtractBytes) || total+int64(f.UncompressedSize64) > maxExtractBytes {
			return errors.New("archive too large when decompressed")
		}

		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return fmt.Errorf("extracting %s: %w", f.Name, err)
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return fmt.Errorf("writing %s: %w", f.Name, err)
		}
		remaining := maxExtractBytes - total
		n, copyErr := io.Copy(out, io.LimitReader(rc, remaining+1))
		closeErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return fmt.Errorf("extracting %s: %w", f.Name, copyErr)
		}
		if closeErr != nil {
			return fmt.Errorf("writing %s: %w", f.Name, closeErr)
		}
		if n > remaining || total+n > maxExtractBytes {
			return errors.New("archive too large when decompressed")
		}
		total += n
	}
	return nil
}

func (a *Archive) buildHandler() http.Handler {
	token := a.Token
	// a.Token is validated by validTokenChars: safe as a ServeMux pattern.
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("GET /robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=300")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(a.robots)
		}
	})

	// /<token> → 308 /<token>/
	mux.HandleFunc("GET /"+token, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/"+token+"/", http.StatusPermanentRedirect)
	})

	// /<token>/... → extracted static files (Range supported via http.ServeContent).
	root := filepath.Join(a.Dir, token)
	static := http.StripPrefix("/"+token+"/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serveStaticFile(w, r, root, r.URL.Path)
	}))
	mux.Handle("GET /"+token+"/", static)

	// Any other route → neutral 404.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		httpx.Neutral404(w)
	})

	return httpx.SecurityHeaders(mux)
}

// serveStaticFile serves a file from the extracted folder, without listing or traversal.
func serveStaticFile(w http.ResponseWriter, r *http.Request, root, urlPath string) {
	p := urlPath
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
	target := filepath.Join(root, filepath.FromSlash(clean))
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		httpx.Neutral404(w)
		return
	}
	f, err := os.Open(target)
	if err != nil {
		httpx.Neutral404(w)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		httpx.Neutral404(w)
		return
	}

	h := w.Header()
	h.Set("Content-Type", httpx.ContentTypeFor(clean))
	switch clean {
	case "index.html", "data.js", "sw.js":
		// Must always be revalidated (key archive content / service worker update).
		h.Set("Cache-Control", "no-cache")
	default:
		h.Set("Cache-Control", "public, max-age=3600")
	}
	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
}

// ExtractToDirectory extracts an archive into destDir (test / static verification utility).
func ExtractToDirectory(zipPath, destDir string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	return extractZip(zr.File, destDir)
}
