package capsule

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"temporal-capsule/internal/config"
)

// --- Thread-safe log buffer ---

type logBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *logBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *logBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *logBuffer) Contains(sub string) bool { return strings.Contains(b.String(), sub) }

func (b *logBuffer) Lines() []string {
	var out []string
	for _, l := range strings.Split(b.String(), "\n") {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}

// --- Test images (1x1) ---

const (
	tinyPNGBase64  = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
	tinyJPEGBase64 = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="
)

func tinyPNG() []byte {
	b, err := base64.StdEncoding.DecodeString(tinyPNGBase64)
	if err != nil {
		panic(err)
	}
	return b
}

func tinyJPEG() []byte {
	b, err := base64.StdEncoding.DecodeString(tinyJPEGBase64)
	if err != nil {
		panic(err)
	}
	return b
}

// makeWAV generates a silent 16-bit mono 8 kHz PCM WAV of the requested duration.
func makeWAV(ms int) []byte {
	const sampleRate = 8000
	dataSize := sampleRate * ms / 1000 * 2
	buf := make([]byte, 0, 44+dataSize)
	buf = append(buf, "RIFF"...)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(36+dataSize))
	buf = append(buf, "WAVE"...)
	buf = append(buf, "fmt "...)
	buf = binary.LittleEndian.AppendUint32(buf, 16)
	buf = binary.LittleEndian.AppendUint16(buf, 1) // PCM
	buf = binary.LittleEndian.AppendUint16(buf, 1) // mono
	buf = binary.LittleEndian.AppendUint32(buf, sampleRate)
	buf = binary.LittleEndian.AppendUint32(buf, sampleRate*2)
	buf = binary.LittleEndian.AppendUint16(buf, 2)
	buf = binary.LittleEndian.AppendUint16(buf, 16)
	buf = append(buf, "data"...)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(dataSize))
	buf = append(buf, make([]byte, dataSize)...)
	return buf
}

// --- Test web/dist ---

func testDist() fstest.MapFS {
	return fstest.MapFS{
		"index.html":               &fstest.MapFile{Data: []byte(`<!doctype html><html lang="fr"><head><meta name="robots" content="noindex,nofollow,noarchive"><title>Collection</title></head><body><div id="app"></div><script type="module" src="./assets/index-abc123.js"></script></body></html>`)},
		"archive.html":             &fstest.MapFile{Data: []byte(`<!doctype html><html lang="fr"><head><meta name="robots" content="noindex,nofollow,noarchive"><title>Archive</title></head><body><div id="archive"></div><script src="./data.js"></script><script type="module" src="./assets/archive-def456.js"></script></body></html>`)},
		"assets/index-abc123.js":   &fstest.MapFile{Data: []byte(`console.log("collect");`)},
		"assets/archive-def456.js": &fstest.MapFile{Data: []byte(`console.log(window.__CAPSULE_ARCHIVE__);`)},
		"assets/style-789.css":     &fstest.MapFile{Data: []byte(`body{color:#333}`)},
		"manifest.webmanifest":     &fstest.MapFile{Data: []byte(`{"name":"Temporal Capsule","start_url":"./","scope":"./","display":"standalone"}`)},
		"sw.js":                    &fstest.MapFile{Data: []byte(`self.addEventListener("fetch", function(){});`)},
		"icons/icon-192.png":       &fstest.MapFile{Data: []byte("\x89PNG\r\n\x1a\nfakeicon")},
		"vendor/extra.txt":         &fstest.MapFile{Data: []byte("nested dist file")},
	}
}

// --- Test environment ---

type testEnv struct {
	t      *testing.T
	dir    string
	envMap map[string]string
	cfg    config.Config
	dist   fstest.MapFS
	logs   *logBuffer
	app    *App
	srv    *httptest.Server
}

func baseEnv(dir string) map[string]string {
	return map[string]string{
		"DATA_DIR":           dir,
		"PUBLIC_URL":         "http://capsule.example.test",
		"OPENING_PUBLIC_URL": "https://opening.example.test",
		"OPEN_AT":            "2027-12-25T18:00:00Z",
		"PORT":               "8090",
	}
}

func newTestEnv(t *testing.T, mutate func(map[string]string)) *testEnv {
	t.Helper()
	dir := t.TempDir()
	m := baseEnv(dir)
	if mutate != nil {
		mutate(m)
	}
	e := &testEnv{t: t, dir: dir, envMap: m, dist: testDist(), logs: &logBuffer{}}
	e.start()
	t.Cleanup(func() { e.stop() })
	return e
}

func (e *testEnv) start() {
	e.t.Helper()
	cfg, err := config.Load(func(k string) string { return e.envMap[k] })
	if err != nil {
		e.t.Fatalf("config.Load: %v", err)
	}
	e.cfg = cfg
	app, err := New(cfg, e.dist, log.New(e.logs, "", 0))
	if err != nil {
		e.t.Fatalf("New: %v", err)
	}
	e.app = app
	e.srv = httptest.NewServer(app.Handler())
}

func (e *testEnv) stop() {
	if e.srv != nil {
		e.srv.Close()
		e.srv = nil
	}
	if e.app != nil {
		_ = e.app.Close()
		e.app = nil
	}
}

// restart simulates a server restart on the same DATA_DIR.
func (e *testEnv) restart() {
	e.stop()
	e.start()
}

func (e *testEnv) url(path string) string { return e.srv.URL + path }

func (e *testEnv) token() string { return e.app.CapsuleToken() }

func (e *testEnv) api(suffix string) string { return "/api/capsule/" + e.token() + suffix }

func (e *testEnv) client() *http.Client {
	jar, err := cookiejar.New(nil)
	if err != nil {
		e.t.Fatalf("cookiejar: %v", err)
	}
	return &http.Client{Jar: jar}
}

// --- Requests ---

func (e *testEnv) do(c *http.Client, method, path string, body io.Reader, contentType string, hdr map[string]string) (*http.Response, []byte) {
	e.t.Helper()
	req, err := http.NewRequest(method, e.url(path), body)
	if err != nil {
		e.t.Fatalf("NewRequest: %v", err)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("reading response: %v", err)
	}
	return resp, data
}

func (e *testEnv) doJSON(c *http.Client, method, path string, body any, hdr map[string]string) (*http.Response, []byte) {
	e.t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	return e.do(c, method, path, rdr, "application/json", hdr)
}

type uploadFile struct {
	field       string
	filename    string
	contentType string
	data        []byte
}

func encodeMultipart(t *testing.T, fields map[string]string, files []uploadFile) (body []byte, contentType string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("WriteField: %v", err)
		}
	}
	for _, f := range files {
		field := f.field
		if field == "" {
			field = "media"
		}
		ct := f.contentType
		if ct == "" {
			ct = "application/octet-stream"
		}
		fn := f.filename
		if fn == "" {
			fn = "file.bin"
		}
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, field, fn))
		h.Set("Content-Type", ct)
		part, err := mw.CreatePart(h)
		if err != nil {
			t.Fatalf("CreatePart: %v", err)
		}
		if _, err := part.Write(f.data); err != nil {
			t.Fatalf("writing part: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("closing multipart: %v", err)
	}
	return buf.Bytes(), mw.FormDataContentType()
}

func (e *testEnv) doMultipart(c *http.Client, method, path string, fields map[string]string, files []uploadFile) (*http.Response, []byte) {
	e.t.Helper()
	body, ct := encodeMultipart(e.t, fields, files)
	return e.do(c, method, path, bytes.NewReader(body), ct, nil)
}

// --- Business shortcuts ---

type registerOut struct {
	Profile struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Timezone string `json:"timezone"`
	} `json:"profile"`
	RecoveryURL string `json:"recoveryUrl"`
}

func (e *testEnv) register(c *http.Client, name, tz string) registerOut {
	e.t.Helper()
	resp, data := e.doJSON(c, http.MethodPost, e.api("/register"), map[string]string{"name": name, "timezone": tz}, nil)
	if resp.StatusCode != http.StatusCreated {
		e.t.Fatalf("register(%s): status %d, body %s", name, resp.StatusCode, data)
	}
	var out registerOut
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatalf("register(%s): invalid JSON: %v (%s)", name, err, data)
	}
	return out
}

func (e *testEnv) createText(c *http.Client, fields map[string]string) (*http.Response, []byte) {
	e.t.Helper()
	if fields == nil {
		fields = map[string]string{}
	}
	f := map[string]string{"kind": "text"}
	for k, v := range fields {
		f[k] = v
	}
	return e.doMultipart(c, http.MethodPost, e.api("/entries"), f, nil)
}

func (e *testEnv) createPhoto(c *http.Client, caption string, data []byte, mime string, filename string) (*http.Response, []byte) {
	e.t.Helper()
	return e.doMultipart(c, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo", "text": caption},
		[]uploadFile{{field: "media", filename: filename, contentType: mime, data: data}})
}

func (e *testEnv) createAudio(c *http.Client, caption string, data []byte, mime string, filename string, durationMs string) (*http.Response, []byte) {
	e.t.Helper()
	fields := map[string]string{"kind": "audio", "text": caption}
	if durationMs != "" {
		fields["durationMs"] = durationMs
	}
	return e.doMultipart(c, http.MethodPost, e.api("/entries"), fields,
		[]uploadFile{{field: "media", filename: filename, contentType: mime, data: data}})
}

type entryOut struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
	Timezone  string `json:"timezone"`
	Author    struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"author"`
	Redacted   bool   `json:"redacted"`
	MediaURL   string `json:"mediaUrl"`
	MediaMime  string `json:"mediaMime"`
	DurationMs *int64 `json:"durationMs"`
}

func decodeEntry(t *testing.T, data []byte) entryOut {
	t.Helper()
	var out entryOut
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("invalid entry JSON: %v (%s)", err, data)
	}
	return out
}

type timelineRaw struct {
	Profile map[string]any   `json:"profile"`
	Entries []map[string]any `json:"entries"`
}

func (e *testEnv) timeline(c *http.Client) timelineRaw {
	e.t.Helper()
	resp, data := e.doJSON(c, http.MethodGet, e.api("/timeline"), nil, nil)
	if resp.StatusCode != http.StatusOK {
		e.t.Fatalf("timeline: status %d, body %s", resp.StatusCode, data)
	}
	var out timelineRaw
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatalf("invalid timeline JSON: %v (%s)", err, data)
	}
	return out
}

func (e *testEnv) state(c *http.Client) map[string]any {
	e.t.Helper()
	resp, data := e.doJSON(c, http.MethodGet, e.api("/state"), nil, nil)
	if resp.StatusCode != http.StatusOK {
		e.t.Fatalf("state: status %d, body %s", resp.StatusCode, data)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatalf("invalid state JSON: %v (%s)", err, data)
	}
	return out
}

func (e *testEnv) setReady(c *http.Client, ready bool) (*http.Response, []byte) {
	e.t.Helper()
	return e.doJSON(c, http.MethodPost, e.api("/ready"), map[string]bool{"ready": ready}, nil)
}

func keysOf(m map[string]any) map[string]bool {
	out := make(map[string]bool, len(m))
	for k := range m {
		out[k] = true
	}
	return out
}

func sameKeySet(m map[string]any, want ...string) bool {
	got := keysOf(m)
	if len(got) != len(want) {
		return false
	}
	for _, k := range want {
		if !got[k] {
			return false
		}
	}
	return true
}

func errCode(t *testing.T, data []byte) string {
	t.Helper()
	var e struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(data, &e); err != nil {
		t.Fatalf("invalid error JSON: %v (%s)", err, data)
	}
	if e.Message == "" {
		t.Fatalf("empty error message: %s", data)
	}
	return e.Error
}
