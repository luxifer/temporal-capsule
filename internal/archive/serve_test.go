package archive

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"temporal-capsule/internal/media"
)

const serveTestToken = "open-Token_123"

type builtArchive struct {
	path      string
	entries   map[string][]byte
	audioID   string
	photoID   string
	textID    string
	audioData []byte
}

func buildServeTestZip(t *testing.T, openingAt string, tools media.Tools) builtArchive {
	t.Helper()
	dir := t.TempDir()
	pngPath := writeTemp(t, dir, "p.png", testPNG())
	audioData := makeWAV(3000)
	wavPath := writeTemp(t, dir, "a.wav", audioData)
	entries := []Entry{
		{ID: "text-1", Kind: "text", Text: "Text memory", Timezone: "Europe/Paris", CreatedAt: "2027-03-01T12:00:00Z", CreatedAtNS: 10, AuthorName: "Alice"},
		{ID: "photo-1", Kind: "photo", Text: "Photo caption", Timezone: "Europe/Paris", CreatedAt: "2027-03-02T12:00:00Z", CreatedAtNS: 20, AuthorName: "Alice", MediaPath: pngPath, MediaMime: "image/png"},
		{ID: "audio-1", Kind: "audio", Text: "Audio caption", Timezone: "America/Mexico_City", CreatedAt: "2027-03-03T12:00:00Z", CreatedAtNS: 30, AuthorName: "Bob", MediaPath: wavPath, MediaMime: "audio/wav", DurationMs: 3000},
	}
	var buf bytes.Buffer
	if _, err := BuildZip(context.Background(), BuildInput{
		OpeningAt: openingAt, SealedAt: "2027-03-04T00:00:00Z",
		OpeningToken: serveTestToken, OpeningURL: "https://opening.example.test/" + serveTestToken + "/",
		DistFS: testDistFS(), Entries: entries, Tools: tools,
	}, &buf); err != nil {
		t.Fatalf("BuildZip: %v", err)
	}
	zipPath := filepath.Join(t.TempDir(), ArchiveFilename)
	if err := os.WriteFile(zipPath, buf.Bytes(), 0o644); err != nil {
		t.Fatalf("writing ZIP: %v", err)
	}
	return builtArchive{
		path: zipPath, entries: readZipMap(t, buf.Bytes()),
		audioID: "audio-1", photoID: "photo-1", textID: "text-1", audioData: audioData,
	}
}

func rawGet(t *testing.T, url string, hdr map[string]string) (*http.Response, []byte) {
	t.Helper()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if got := resp.Header.Get("X-Robots-Tag"); got != "noindex, nofollow, noarchive" {
		t.Errorf("GET %s: X-Robots-Tag = %q", url, got)
	}
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("GET %s: X-Content-Type-Options = %q", url, got)
	}
	return resp, b
}

func TestServeArchiveEndpointsAndRange(t *testing.T) {
	ba := buildServeTestZip(t, "2027-12-25T18:00:00Z", media.Tools{})
	arch, err := OpenArchive(ba.path)
	if err != nil {
		t.Fatalf("OpenArchive: %v", err)
	}
	defer arch.Close()
	if arch.Token != serveTestToken {
		t.Fatalf("token = %q, want %q", arch.Token, serveTestToken)
	}
	srv := httptest.NewServer(arch.Handler())
	defer srv.Close()

	// /healthz
	resp, body := rawGet(t, srv.URL+"/healthz", nil)
	if resp.StatusCode != 200 || strings.TrimSpace(string(body)) != `{"status":"ok"}` {
		t.Errorf("/healthz: %d %q", resp.StatusCode, body)
	}

	// /robots.txt (from the root of the ZIP)
	resp, body = rawGet(t, srv.URL+"/robots.txt", nil)
	if resp.StatusCode != 200 || string(body) != RobotsTxt || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/plain") {
		t.Errorf("/robots.txt: %d %q %q", resp.StatusCode, body, resp.Header.Get("Content-Type"))
	}

	// /<token> -> 308 /<token>/
	resp, body = rawGet(t, srv.URL+"/"+serveTestToken, nil)
	if resp.StatusCode != 308 || resp.Header.Get("Location") != "/"+serveTestToken+"/" {
		t.Errorf("/%s: status %d, Location %q", serveTestToken, resp.StatusCode, resp.Header.Get("Location"))
	}
	// /<token>/ -> index.html (copy of archive.html)
	resp, body = rawGet(t, srv.URL+"/"+serveTestToken+"/", nil)
	if resp.StatusCode != 200 || !bytes.Equal(body, testDistFS()["archive.html"].Data) {
		t.Errorf("/%s/: status %d, unexpected index", serveTestToken, resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("index Content-Type = %q", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("index Cache-Control = %q", cc)
	}

	// data.js
	resp, body = rawGet(t, srv.URL+"/"+serveTestToken+"/data.js", nil)
	if resp.StatusCode != 200 || !bytes.HasPrefix(body, []byte(DataJSPrefix)) {
		t.Fatalf("data.js: status %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/javascript; charset=utf-8" {
		t.Errorf("data.js Content-Type = %q", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("data.js Cache-Control = %q", cc)
	}
	var data dataJSOut
	if err := json.Unmarshal([]byte(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(string(body)), DataJSPrefix), ";")), &data); err != nil || len(data.Entries) != 3 {
		t.Errorf("invalid served data.js: %v (%d entries)", err, len(data.Entries))
	}

	// Assets: JS/CSS with explicit MIME types and reasonable caching.
	resp, body = rawGet(t, srv.URL+"/"+serveTestToken+"/assets/archive-def456.js", nil)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "__CAPSULE_ARCHIVE__") {
		t.Errorf("JS asset: %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/javascript; charset=utf-8" {
		t.Errorf("JS asset Content-Type = %q", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "max-age=") {
		t.Errorf("JS asset Cache-Control = %q", cc)
	}
	resp, _ = rawGet(t, srv.URL+"/"+serveTestToken+"/assets/style-789.css", nil)
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "text/css; charset=utf-8" {
		t.Errorf("CSS asset: %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	resp, _ = rawGet(t, srv.URL+"/"+serveTestToken+"/manifest.webmanifest", nil)
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "application/manifest+json; charset=utf-8" {
		t.Errorf("manifest: %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	// Media.
	photoPath := "/" + serveTestToken + "/media/" + ba.photoID + ".png"
	resp, body = rawGet(t, srv.URL+photoPath, nil)
	if resp.StatusCode != 200 || !bytes.Equal(body, testPNG()) || resp.Header.Get("Content-Type") != "image/png" {
		t.Errorf("photo: %d, %d bytes, type %q", resp.StatusCode, len(body), resp.Header.Get("Content-Type"))
	}
	audioPath := "/" + serveTestToken + "/media/" + ba.audioID + ".wav"
	resp, body = rawGet(t, srv.URL+audioPath, nil)
	if resp.StatusCode != 200 || !bytes.Equal(body, ba.audioData) || resp.Header.Get("Content-Type") != "audio/wav" {
		t.Errorf("audio: %d, %d bytes, type %q", resp.StatusCode, len(body), resp.Header.Get("Content-Type"))
	}
	if resp.Header.Get("Accept-Ranges") != "bytes" {
		t.Errorf("Accept-Ranges = %q (Range not supported)", resp.Header.Get("Accept-Ranges"))
	}
	total := len(ba.audioData)

	// Range: bytes=0-99
	resp, body = rawGet(t, srv.URL+audioPath, map[string]string{"Range": "bytes=0-99"})
	if resp.StatusCode != 206 {
		t.Fatalf("Range 0-99: status %d, want 206", resp.StatusCode)
	}
	if cr := resp.Header.Get("Content-Range"); cr != "bytes 0-99/"+itoa(total) {
		t.Errorf("Content-Range = %q", cr)
	}
	if resp.Header.Get("Content-Length") != "100" || len(body) != 100 || !bytes.Equal(body, ba.audioData[:100]) {
		t.Errorf("unexpected Range 0-99 body (%d bytes)", len(body))
	}
	if resp.Header.Get("Content-Type") != "audio/wav" {
		t.Errorf("Range Content-Type = %q", resp.Header.Get("Content-Type"))
	}
	// Open-ended range: bytes=48000-
	resp, body = rawGet(t, srv.URL+audioPath, map[string]string{"Range": "bytes=48000-"})
	if resp.StatusCode != 206 || len(body) != total-48000 || !bytes.Equal(body, ba.audioData[48000:]) {
		t.Errorf("Range 48000-: status %d, %d bytes", resp.StatusCode, len(body))
	}
	// Suffix range: bytes=-50
	resp, body = rawGet(t, srv.URL+audioPath, map[string]string{"Range": "bytes=-50"})
	if resp.StatusCode != 206 || len(body) != 50 || !bytes.Equal(body, ba.audioData[total-50:]) {
		t.Errorf("Range -50: status %d, %d bytes", resp.StatusCode, len(body))
	}
	// Unsatisfiable range -> 416 + security headers.
	resp, _ = rawGet(t, srv.URL+audioPath, map[string]string{"Range": "bytes=99999999-"})
	if resp.StatusCode != 416 {
		t.Errorf("invalid range: status %d, want 416", resp.StatusCode)
	}
	if cr := resp.Header.Get("Content-Range"); cr != "bytes */"+itoa(total) {
		t.Errorf("416 Content-Range = %q", cr)
	}

	// HEAD on media (mobile audio players).
	client := &http.Client{}
	req, _ := http.NewRequest(http.MethodHead, srv.URL+audioPath, nil)
	hresp, err := client.Do(req)
	if err != nil {
		t.Fatalf("HEAD: %v", err)
	}
	hb, _ := io.ReadAll(hresp.Body)
	_ = hresp.Body.Close()
	if hresp.StatusCode != 200 || len(hb) != 0 || hresp.Header.Get("Content-Length") != itoa(total) {
		t.Errorf("media HEAD: %d, body %d bytes, Content-Length %q", hresp.StatusCode, len(hb), hresp.Header.Get("Content-Length"))
	}
	if hresp.Header.Get("X-Robots-Tag") != "noindex, nofollow, noarchive" {
		t.Errorf("missing X-Robots-Tag on HEAD")
	}

	// Unknown routes -> neutral 404.
	for _, p := range []string{
		"/",
		"/unknown",
		"/other-token/",
		"/other-token/data.js",
		"/api/collections/users/records",
		"/api/capsule/x/state",
		"/" + serveTestToken + "/unknown.html",
		"/" + serveTestToken + "/media/",
		"/" + serveTestToken + "/assets",
		"/" + serveTestToken + "/media/missing.wav",
		"/" + serveTestToken + "/assets/",
		"/favicon.ico",
	} {
		resp, body := rawGet(t, srv.URL+p, nil)
		if resp.StatusCode != 404 {
			t.Errorf("GET %s: status %d (want 404), body %q", p, resp.StatusCode, body)
			continue
		}
		if string(body) != "Not found\n" {
			t.Errorf("GET %s: non-neutral 404 body %q", p, body)
		}
		if strings.Contains(strings.ToLower(string(body)), "pocketbase") {
			t.Errorf("GET %s: PocketBase leak", p)
		}
	}

	// Path containing "..": Go net/http normalizes it through an internal redirect to the
	// same opening folder (never a leak outside the extracted folder).
	resp, _ = rawGet(t, srv.URL+"/"+serveTestToken+"/media/../data.js", nil)
	if resp.StatusCode != 307 || resp.Header.Get("Location") != "/"+serveTestToken+"/data.js" {
		t.Errorf("path with ..: status %d Location %q (internal redirect expected)", resp.StatusCode, resp.Header.Get("Location"))
	}

	// Encoded traversal attempts: never content outside the folder.
	for _, p := range []string{
		"/" + serveTestToken + "/%2e%2e/%2e%2e/etc/passwd",
		"/" + serveTestToken + "/..%2f..%2fsecret.txt",
		"/" + serveTestToken + "/%2e%2e%5csecret.txt",
	} {
		resp, body := rawGet(t, srv.URL+p, nil)
		if resp.StatusCode == 200 {
			t.Errorf("traversal %s: unexpected 200 status (%q)", p, body)
		}
	}

	// _headers is not served as a route (hosting provider configuration file).
	resp, _ = rawGet(t, srv.URL+"/"+serveTestToken+"/../_headers", nil)
	if resp.StatusCode == 200 {
		t.Errorf("access to /_headers via traversal: 200 status")
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

// TestServeArchiveBeforeAndAfterOpening: the archive server is purely static.
// Before and after OPEN_AT, it serves the same complete files; data.js carries openingAt
// and all content (redaction before opening is done on the client side, honor rule).
func TestServeArchiveBeforeAndAfterOpening(t *testing.T) {
	for _, openingAt := range []string{"2027-12-25T18:00:00Z", "2020-01-01T00:00:00Z"} {
		ba := buildServeTestZip(t, openingAt, media.Tools{})
		arch, err := OpenArchive(ba.path)
		if err != nil {
			t.Fatalf("OpenArchive(%s): %v", openingAt, err)
		}
		srv := httptest.NewServer(arch.Handler())

		resp, body := rawGet(t, srv.URL+"/"+serveTestToken+"/data.js", nil)
		if resp.StatusCode != 200 {
			t.Fatalf("data.js (%s): %d", openingAt, resp.StatusCode)
		}
		var data dataJSOut
		jsonPart := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(string(body)), DataJSPrefix), ";")
		if err := json.Unmarshal([]byte(jsonPart), &data); err != nil {
			t.Fatalf("invalid data.js: %v", err)
		}
		if data.OpeningAt != openingAt {
			t.Errorf("served openingAt = %q, want %q", data.OpeningAt, openingAt)
		}
		if len(data.Entries) != 3 {
			t.Errorf("served entries = %d, want 3 (full content in clear text)", len(data.Entries))
		}
		if data.Entries[0]["text"] != "Text memory" {
			t.Errorf("text missing from data.js")
		}
		// Same static behavior before/after: media and index served in full.
		for _, p := range []string{"/" + serveTestToken + "/", "/" + serveTestToken + "/media/" + ba.photoID + ".png", "/" + serveTestToken + "/media/" + ba.audioID + ".wav"} {
			resp, _ := rawGet(t, srv.URL+p, nil)
			if resp.StatusCode != 200 {
				t.Errorf("%s (%s): status %d", p, openingAt, resp.StatusCode)
			}
		}
		srv.Close()
		_ = arch.Close()
	}
}

type rawZipEntry struct {
	name string
	data []byte
	mode os.FileMode
}

func writeRawZip(t *testing.T, entries []rawZipEntry) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "raw.zip")
	f, err := os.Create(p)
	if err != nil {
		t.Fatalf("creating zip: %v", err)
	}
	zw := zip.NewWriter(f)
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		} else if strings.HasSuffix(e.name, "/") {
			hdr.SetMode(os.ModeDir | 0o755)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("CreateHeader %s: %v", e.name, err)
		}
		if _, err := w.Write(e.data); err != nil {
			t.Fatalf("writing %s: %v", e.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close file: %v", err)
	}
	return p
}

func TestOpenArchiveRejectsUnsafeZips(t *testing.T) {
	valid := rawZipEntry{name: "tok/index.html", data: []byte("<html>ok</html>")}

	cases := []struct {
		name    string
		entries []rawZipEntry
	}{
		{"parent", []rawZipEntry{valid, {name: "../evil.txt", data: []byte("x")}}},
		{"deep parent", []rawZipEntry{valid, {name: "tok/../../evil.txt", data: []byte("x")}}},
		{"absolute", []rawZipEntry{valid, {name: "/tmp/evil.txt", data: []byte("x")}}},
		{"backslash", []rawZipEntry{valid, {name: `tok\evil.txt`, data: []byte("x")}}},
		{"windows drive", []rawZipEntry{valid, {name: "C:/evil.txt", data: []byte("x")}}},
		{"dot", []rawZipEntry{valid, {name: "./tok/evil.txt", data: []byte("x")}}},
		{"double slash", []rawZipEntry{valid, {name: "tok//evil.txt", data: []byte("x")}}},
		{"symlink", []rawZipEntry{valid, {name: "tok/link", data: []byte("/etc/passwd"), mode: os.ModeSymlink | 0o777}}},
		{"two folders", []rawZipEntry{valid, {name: "tok2/index.html", data: []byte("other")}}},
		{"no root index", []rawZipEntry{{name: "index.html", data: []byte("x")}, {name: "tok/other.html", data: []byte("x")}}},
		{"index too deep", []rawZipEntry{{name: "a/b/index.html", data: []byte("x")}}},
		{"invalid token", []rawZipEntry{{name: "bad token/index.html", data: []byte("x")}}},
		{"token with dot", []rawZipEntry{{name: "tok.en/index.html", data: []byte("x")}}},
		{"empty", nil},
	}
	for _, tc := range cases {
		p := writeRawZip(t, tc.entries)
		arch, err := OpenArchive(p)
		if err == nil {
			_ = arch.Close()
			t.Errorf("%s: OpenArchive should have failed", tc.name)
		}
	}

	// A minimal healthy ZIP is accepted.
	p := writeRawZip(t, []rawZipEntry{valid, {name: "robots.txt", data: []byte("User-agent: *\nDisallow: /\n")}, {name: "tok/", mode: os.ModeDir | 0o755}})
	arch, err := OpenArchive(p)
	if err != nil {
		t.Fatalf("healthy ZIP rejected: %v", err)
	}
	defer arch.Close()
	if arch.Token != "tok" {
		t.Errorf("token = %q", arch.Token)
	}
	srv := httptest.NewServer(arch.Handler())
	defer srv.Close()
	resp, body := rawGet(t, srv.URL+"/tok/", nil)
	if resp.StatusCode != 200 || string(body) != "<html>ok</html>" {
		t.Errorf("/tok/: %d %q", resp.StatusCode, body)
	}

	// Opening errors.
	for _, bad := range []string{"", filepath.Join(t.TempDir(), "missing.zip")} {
		if a, err := OpenArchive(bad); err == nil {
			_ = a.Close()
			t.Errorf("OpenArchive(%q) should have failed", bad)
		}
	}
	notZip := filepath.Join(t.TempDir(), "not-a-zip.zip")
	_ = os.WriteFile(notZip, []byte("this is not a zip"), 0o644)
	if a, err := OpenArchive(notZip); err == nil {
		_ = a.Close()
		t.Errorf("OpenArchive(non-ZIP file) should have failed")
	}
}
