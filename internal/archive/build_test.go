package archive

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"image/jpeg"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"testing/fstest"

	"temporal-capsule/internal/media"
)

const testPNGBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

func testPNG() []byte {
	b, _ := base64.StdEncoding.DecodeString(testPNGBase64)
	return b
}

func makeWAV(ms int) []byte {
	const sampleRate = 8000
	dataSize := sampleRate * ms / 1000 * 2
	buf := make([]byte, 0, 44+dataSize)
	buf = append(buf, "RIFF"...)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(36+dataSize))
	buf = append(buf, "WAVE"...)
	buf = append(buf, "fmt "...)
	buf = binary.LittleEndian.AppendUint32(buf, 16)
	buf = binary.LittleEndian.AppendUint16(buf, 1)
	buf = binary.LittleEndian.AppendUint16(buf, 1)
	buf = binary.LittleEndian.AppendUint32(buf, sampleRate)
	buf = binary.LittleEndian.AppendUint32(buf, sampleRate*2)
	buf = binary.LittleEndian.AppendUint16(buf, 2)
	buf = binary.LittleEndian.AppendUint16(buf, 16)
	buf = append(buf, "data"...)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(dataSize))
	buf = append(buf, make([]byte, dataSize)...)
	return buf
}

func testDistFS() fstest.MapFS {
	return fstest.MapFS{
		"index.html":               &fstest.MapFile{Data: []byte(`<!doctype html><html><body>collect<script type="module" src="./assets/index-abc123.js"></script></body></html>`)},
		"archive.html":             &fstest.MapFile{Data: []byte(`<!doctype html><html><head><meta name="robots" content="noindex,nofollow,noarchive"></head><body><script src="./data.js"></script><script type="module" src="./assets/archive-def456.js"></script><link rel="stylesheet" href="./assets/style-789.css"></body></html>`)},
		"assets/index-abc123.js":   &fstest.MapFile{Data: []byte(`console.log("collect");`)},
		"assets/archive-def456.js": &fstest.MapFile{Data: []byte(`console.log("archive", window.__CAPSULE_ARCHIVE__);`)},
		"assets/style-789.css":     &fstest.MapFile{Data: []byte(`body{color:#333}`)},
		"manifest.webmanifest":     &fstest.MapFile{Data: []byte(`{"name":"Temporal Capsule"}`)},
		"sw.js":                    &fstest.MapFile{Data: []byte(`self.addEventListener("fetch", function(){});`)},
		"icons/icon-192.png":       &fstest.MapFile{Data: []byte("\x89PNG\r\n\x1a\nfake")},
	}
}

func readZipMap(t *testing.T, data []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("unreadable ZIP: %v", err)
	}
	out := map[string][]byte{}
	for _, f := range zr.File {
		if _, dup := out[f.Name]; dup {
			t.Errorf("duplicate ZIP entry: %s", f.Name)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("opening %s: %v", f.Name, err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		out[f.Name] = b
	}
	return out
}

type dataJSOut struct {
	Version   int              `json:"version"`
	OpeningAt string           `json:"openingAt"`
	SealedAt  string           `json:"sealedAt"`
	Entries   []map[string]any `json:"entries"`
}

func parseDataJS(t *testing.T, raw []byte) dataJSOut {
	t.Helper()
	s := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(s, DataJSPrefix) || !strings.HasSuffix(s, ";") {
		t.Fatalf("data.js: unexpected prefix/suffix")
	}
	body := strings.TrimSuffix(strings.TrimPrefix(s, DataJSPrefix), ";")
	var out dataJSOut
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("invalid data.js JSON: %v", err)
	}
	return out
}

func writeTemp(t *testing.T, dir, name string, data []byte) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, data, 0o644); err != nil {
		t.Fatalf("writing %s: %v", p, err)
	}
	return p
}

func TestBuildZipWithFFmpegNormalization(t *testing.T) {
	tools := media.Detect()
	if tools.FFmpeg == "" || tools.FFprobe == "" {
		t.Skip("ffmpeg/ffprobe unavailable: skipping normalization test")
	}
	dir := t.TempDir()
	pngPath := writeTemp(t, dir, "photo.png", testPNG())
	wavPath := writeTemp(t, dir, "audio.wav", makeWAV(1500))
	jpegData := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}
	jpegPath := writeTemp(t, dir, "already.jpg", jpegData)

	entries := []Entry{
		{ID: "zzz-audio", Kind: "audio", Text: "Song", Timezone: "Europe/Paris", CreatedAt: "2027-03-03T09:00:00Z", CreatedAtNS: 30, AuthorName: "Alice", MediaPath: wavPath, MediaMime: "audio/wav", DurationMs: 0},
		{ID: "bbb-text", Kind: "text", Text: "Hello <world> & friends", Timezone: "America/Mexico_City", CreatedAt: "2027-03-02T10:00:00Z", CreatedAtNS: 20, AuthorName: "Bob"},
		{ID: "aaa-photo", Kind: "photo", Text: "Caption", Timezone: "Europe/Paris", CreatedAt: "2027-03-02T10:00:00Z", CreatedAtNS: 20, AuthorName: "Alice", MediaPath: pngPath, MediaMime: "image/png"},
		{ID: "ccc-jpeg", Kind: "photo", Text: "", Timezone: "UTC", CreatedAt: "2027-03-01T08:00:00Z", CreatedAtNS: 10, AuthorName: "Bob", MediaPath: jpegPath, MediaMime: "image/jpeg"},
	}
	var buf bytes.Buffer
	stats, err := BuildZip(context.Background(), BuildInput{
		OpeningAt:    "2027-12-25T18:00:00Z",
		SealedAt:     "2027-12-26T00:00:00Z",
		OpeningToken: "open-token_ABC123",
		OpeningURL:   "https://opening.example.test/open-token_ABC123/",
		DistFS:       testDistFS(),
		Entries:      entries,
		Tools:        tools,
	}, &buf)
	if err != nil {
		t.Fatalf("BuildZip: %v", err)
	}
	if stats.Entries != 4 || stats.Media != 3 || stats.PhotosConverted != 1 || stats.AudioConverted != 1 || stats.Fallbacks != 0 {
		t.Errorf("unexpected stats: %+v", stats)
	}

	z := readZipMap(t, buf.Bytes())
	tok := "open-token_ABC123"
	want := []string{
		"README.txt", "_headers", "robots.txt",
		tok + "/assets/archive-def456.js", tok + "/assets/index-abc123.js", tok + "/assets/style-789.css",
		tok + "/data.js", tok + "/icons/icon-192.png", tok + "/index.html",
		tok + "/manifest.webmanifest", tok + "/media/aaa-photo.jpg", tok + "/media/ccc-jpeg.jpg",
		tok + "/media/zzz-audio.mp3", tok + "/sw.js",
	}
	sort.Strings(want)
	var names []string
	for n := range z {
		names = append(names, n)
	}
	sort.Strings(names)
	if strings.Join(names, "\n") != strings.Join(want, "\n") {
		t.Fatalf("ZIP entries:\n%s\nwant:\n%s", strings.Join(names, "\n"), strings.Join(want, "\n"))
	}
	if !media.IsJPEG(z[tok+"/media/aaa-photo.jpg"]) {
		t.Errorf("PNG photo was not converted to JPEG")
	}
	if !bytes.Equal(z[tok+"/media/ccc-jpeg.jpg"], jpegData) {
		t.Errorf("a JPEG that is already JPEG must be copied without re-encoding")
	}
	if !media.IsMP3(z[tok+"/media/zzz-audio.mp3"]) {
		t.Errorf("WAV audio was not converted to MP3")
	}
	if !bytes.Equal(z[tok+"/index.html"], testDistFS()["archive.html"].Data) {
		t.Errorf("index.html must be a copy of archive.html")
	}

	data := parseDataJS(t, z[tok+"/data.js"])
	if data.Version != 1 || data.OpeningAt != "2027-12-25T18:00:00Z" || data.SealedAt != "2027-12-26T00:00:00Z" {
		t.Errorf("data.js header: %+v", data)
	}
	wantOrder := []string{"ccc-jpeg", "aaa-photo", "bbb-text", "zzz-audio"} // CreatedAtNS 10, 20 (id: aaa<bbb), 30
	for i, id := range wantOrder {
		if data.Entries[i]["id"] != id {
			t.Errorf("data.js order[%d] = %v, want %s", i, data.Entries[i]["id"], id)
		}
	}
	// HTML escaping disabled: the text stays readable as-is, valid JSON.
	if data.Entries[2]["text"] != "Hello <world> & friends" {
		t.Errorf("data.js text altered: %v", data.Entries[2]["text"])
	}
	if _, has := data.Entries[2]["caption"]; has {
		t.Errorf("caption must not be present for a text entry")
	}
	if data.Entries[1]["caption"] != "Caption" || data.Entries[1]["media"] != "media/aaa-photo.jpg" || data.Entries[1]["mediaMime"] != "image/jpeg" {
		t.Errorf("photo entry: %v", data.Entries[1])
	}
	if data.Entries[0]["media"] != "media/ccc-jpeg.jpg" {
		t.Errorf("JPEG photo entry: %v", data.Entries[0])
	}
	if c, has := data.Entries[0]["caption"]; has && c != "" {
		t.Errorf("unexpected caption for an empty caption: %v", c)
	}
	au := data.Entries[3]
	if au["media"] != "media/zzz-audio.mp3" || au["mediaMime"] != "audio/mpeg" {
		t.Errorf("audio entry: %v", au)
	}
	if d, ok := au["durationMs"].(float64); !ok || d < 1400 || d > 1600 {
		t.Errorf("audio durationMs (measured by ffprobe) = %v", au["durationMs"])
	}
	// No absolute path in data.js.
	for _, ent := range data.Entries {
		if m, ok := ent["media"].(string); ok && (strings.HasPrefix(m, "/") || strings.Contains(m, "://")) {
			t.Errorf("non-relative media: %q", m)
		}
	}

	readme := string(z["README.txt"])
	if !strings.Contains(readme, "Opening URL: https://opening.example.test/open-token_ABC123/") ||
		!strings.Contains(readme, "Opening token (folder): open-token_ABC123") ||
		!strings.Contains(readme, "Opening date (UTC): 2027-12-25T18:00:00Z") ||
		!strings.Contains(readme, "Sealed at (UTC): 2027-12-26T00:00:00Z") ||
		!strings.Contains(readme, "Contents: 4 memories, 3 media files") ||
		!strings.Contains(readme, stats.ContentSHA256) ||
		!strings.Contains(readme, "SHA-256 digest of the archive content (data.js and media):") ||
		!strings.Contains(readme, "Note: the SHA-256 of the ZIP file itself cannot appear in this file") ||
		!strings.Contains(readme, "How to use") ||
		!strings.Contains(readme, "capsule serve-archive capsule-december-2027.zip") ||
		!strings.Contains(readme, "Keep this ZIP and its SHA-256 in a safe place") ||
		!strings.Contains(readme, "never publish it without protection") ||
		!strings.Contains(readme, "SHA-256") {
		t.Errorf("incomplete README:\n%s", readme)
	}
	if string(z["robots.txt"]) != RobotsTxt || !strings.Contains(string(z["_headers"]), "X-Robots-Tag: noindex, nofollow, noarchive") {
		t.Errorf("incorrect root files")
	}
}

func TestBuildZipFallbackWithoutFFmpeg(t *testing.T) {
	dir := t.TempDir()
	pngPath := writeTemp(t, dir, "photo.png", testPNG())
	wavPath := writeTemp(t, dir, "audio.wav", makeWAV(700))
	mp3Path := writeTemp(t, dir, "already.mp3", []byte("ID3\x04\x00\x00\x00\x00\x00\x00fake mp3"))
	entries := []Entry{
		{ID: "p1", Kind: "photo", Text: "PNG photo", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:00Z", CreatedAtNS: 1, AuthorName: "A", MediaPath: pngPath, MediaMime: "image/png"},
		{ID: "a1", Kind: "audio", Text: "WAV audio", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:01Z", CreatedAtNS: 2, AuthorName: "A", MediaPath: wavPath, MediaMime: "audio/wav", DurationMs: 700},
		{ID: "a2", Kind: "audio", Text: "MP3 audio", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:02Z", CreatedAtNS: 3, AuthorName: "A", MediaPath: mp3Path, MediaMime: "audio/mpeg", DurationMs: 42},
		{ID: "h1", Kind: "photo", Text: "HEIC", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:03Z", CreatedAtNS: 4, AuthorName: "A", MediaPath: pngPath, MediaMime: "image/heic"},
	}
	var buf bytes.Buffer
	logs := 0
	stats, err := BuildZip(context.Background(), BuildInput{
		OpeningAt:    "2027-12-25T18:00:00Z",
		SealedAt:     "2027-12-26T00:00:00Z",
		OpeningToken: "tok",
		OpeningURL:   "/tok/",
		DistFS:       testDistFS(),
		Entries:      entries,
		Tools:        media.Tools{}, // ffmpeg unavailable -> fall back to the original
		Logf:         func(string, ...any) { logs++ },
	}, &buf)
	if err != nil {
		t.Fatalf("BuildZip: %v", err)
	}
	if stats.Fallbacks != 4 || stats.PhotosConverted != 0 || stats.AudioConverted != 0 {
		t.Errorf("unexpected fallback stats: %+v", stats)
	}
	if logs != 1 {
		t.Errorf("expected exactly one fallback log, got %d", logs)
	}
	z := readZipMap(t, buf.Bytes())
	if !bytes.Equal(z["tok/media/p1.png"], testPNG()) {
		t.Errorf("PNG photo fallback: original expected under media/p1.png")
	}
	if !bytes.Equal(z["tok/media/a1.wav"], makeWAV(700)) {
		t.Errorf("WAV audio fallback: original expected under media/a1.wav")
	}
	if !bytes.Equal(z["tok/media/a2.mp3"], []byte("ID3\x04\x00\x00\x00\x00\x00\x00fake mp3")) {
		t.Errorf("MP3 audio fallback: original expected under media/a2.mp3")
	}
	// HEIC type declared: .heic extension and original MIME type preserved.
	if !bytes.Equal(z["tok/media/h1.heic"], testPNG()) {
		t.Errorf("HEIC photo fallback: original expected under media/h1.heic")
	}
	data := parseDataJS(t, z["tok/data.js"])
	wantMime := map[string][2]string{
		"p1": {"media/p1.png", "image/png"},
		"a1": {"media/a1.wav", "audio/wav"},
		"a2": {"media/a2.mp3", "audio/mpeg"},
		"h1": {"media/h1.heic", "image/heic"},
	}
	for _, raw := range data.Entries {
		id := raw["id"].(string)
		wm := wantMime[id]
		if raw["media"] != wm[0] || raw["mediaMime"] != wm[1] {
			t.Errorf("entry %s: media=%v mime=%v, want %v", id, raw["media"], raw["mediaMime"], wm)
		}
	}
	if data.Entries[1]["durationMs"] != float64(700) || data.Entries[2]["durationMs"] != float64(42) {
		t.Errorf("fallback durationMs not preserved: %v / %v", data.Entries[1]["durationMs"], data.Entries[2]["durationMs"])
	}
}

func TestBuildZipExclusionsAndErrors(t *testing.T) {
	dir := t.TempDir()
	src := writeTemp(t, dir, "p.png", testPNG())

	baseDist := func() fstest.MapFS {
		return fstest.MapFS{
			"index.html":               &fstest.MapFile{Data: []byte("collect")},
			"archive.html":             &fstest.MapFile{Data: []byte("archive")},
			"robots.txt":               &fstest.MapFile{Data: []byte("User-agent: *\nAllow: /\n")},
			"_headers":                 &fstest.MapFile{Data: []byte("fake")},
			"data.js":                  &fstest.MapFile{Data: []byte("window.__CAPSULE_ARCHIVE__ = \"fake\";")},
			"media/evil.txt":           &fstest.MapFile{Data: []byte("must not exist")},
			"assets/archive-nested.js": &fstest.MapFile{Data: []byte("console.log('kept');")},
		}
	}
	build := func(dist fstest.MapFS, entries []Entry) (map[string][]byte, error) {
		var buf bytes.Buffer
		_, err := BuildZip(context.Background(), BuildInput{
			OpeningAt: "2027-12-25T18:00:00Z", SealedAt: "2027-12-26T00:00:00Z",
			OpeningToken: "tok", OpeningURL: "/tok/", DistFS: dist, Entries: entries, Tools: media.Tools{},
		}, &buf)
		if err != nil {
			return nil, err
		}
		return readZipMap(t, buf.Bytes()), nil
	}

	z, err := build(baseDist(), nil)
	if err != nil {
		t.Fatalf("BuildZip: %v", err)
	}
	for _, forbidden := range []string{"index.html", "archive.html", "tok/assets/index.html", "tok/archive.html", "tok/media/evil.txt", "tok/robots.txt", "tok/_headers"} {
		if _, has := z[forbidden]; has {
			t.Errorf("forbidden entry present in ZIP: %s", forbidden)
		}
	}
	if _, has := z["tok/assets/archive-nested.js"]; !has {
		t.Errorf("nested asset named archive-* should have been kept")
	}
	if string(z["robots.txt"]) != RobotsTxt || z["_headers"][0] != '/' {
		t.Errorf("generated robots.txt/_headers overwritten by those from dist")
	}
	if !strings.HasPrefix(string(z["tok/data.js"]), DataJSPrefix) || !strings.Contains(string(z["tok/data.js"]), `"entries": []`) {
		t.Errorf("generated data.js overwritten by the one from dist: %s", z["tok/data.js"])
	}
	// Empty archive: entries is an empty array, not null.
	if !strings.Contains(string(z["tok/data.js"]), `"entries": []`) {
		t.Errorf("entries must be [] for an empty archive")
	}

	// Errors.
	if _, err := build(baseDist(), []Entry{{ID: "x", Kind: "photo", MediaPath: filepath.Join(dir, "absent.png"), MediaMime: "image/png"}}); err == nil {
		t.Errorf("missing media: expected an error")
	}
	if _, err := build(baseDist(), []Entry{{ID: "x", Kind: "audio", MediaPath: "", MediaMime: "audio/wav"}}); err == nil {
		t.Errorf("empty media path: expected an error")
	}
	if _, err := build(baseDist(), []Entry{{ID: "x", Kind: "video", MediaPath: src, MediaMime: "video/mp4"}}); err == nil {
		t.Errorf("unknown kind: expected an error")
	}
	noArchive := baseDist()
	delete(noArchive, "archive.html")
	if _, err := build(noArchive, nil); err == nil {
		t.Errorf("missing archive.html: expected an error")
	}
	if _, err := build(nil, nil); err == nil {
		t.Errorf("nil DistFS: expected an error")
	}
	for _, bad := range []string{"", "..", "../x", "a/b", `a\b`} {
		var buf bytes.Buffer
		_, err := BuildZip(context.Background(), BuildInput{OpeningToken: bad, DistFS: baseDist(), OpeningAt: "x", SealedAt: "y"}, &buf)
		if err == nil {
			t.Errorf("opening token %q: expected an error", bad)
		}
	}
}

func TestBuildZipDeterministicContentDigest(t *testing.T) {
	dir := t.TempDir()
	pngPath := writeTemp(t, dir, "p.png", testPNG())
	entries := []Entry{
		{ID: "p", Kind: "photo", Text: "caption", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:00Z", CreatedAtNS: 5, AuthorName: "A", MediaPath: pngPath, MediaMime: "image/png"},
	}
	in := BuildInput{OpeningAt: "2027-12-25T18:00:00Z", SealedAt: "2027-12-26T00:00:00Z", OpeningToken: "tok", OpeningURL: "/tok/", DistFS: testDistFS(), Entries: entries, Tools: media.Tools{}}
	var b1, b2 bytes.Buffer
	s1, err := BuildZip(context.Background(), in, &b1)
	if err != nil {
		t.Fatalf("BuildZip 1: %v", err)
	}
	s2, err := BuildZip(context.Background(), in, &b2)
	if err != nil {
		t.Fatalf("BuildZip 2: %v", err)
	}
	if s1.ContentSHA256 == "" || s1.ContentSHA256 != s2.ContentSHA256 {
		t.Errorf("non-deterministic content digest: %q vs %q", s1.ContentSHA256, s2.ContentSHA256)
	}
	if !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(s1.ContentSHA256) {
		t.Errorf("content digest is not hex: %q", s1.ContentSHA256)
	}
	z1 := readZipMap(t, b1.Bytes())
	z2 := readZipMap(t, b2.Bytes())
	if !bytes.Equal(z1["README.txt"], z2["README.txt"]) || !bytes.Equal(z1["tok/data.js"], z2["tok/data.js"]) {
		t.Errorf("README/data.js are not deterministic")
	}
}

// TestBuildZipHEICGridConversionWithLibheif verifies a photo still marked
// image/heic is converted through libheif heif-dec to the full 1024x768 JPEG
// frame (not the 512x512 tile ffmpeg alone would produce, and not the fallback).
func TestBuildZipHEICGridConversionWithLibheif(t *testing.T) {
	tools := media.Detect()
	if tools.FFmpeg == "" || tools.HeifDec == "" {
		t.Skip("ffmpeg or libheif heif-dec missing: HEIC archive test skipped")
	}
	gridPath := filepath.Join("..", "media", "testdata", "photo-grid.heic")
	if _, err := os.Stat(gridPath); err != nil {
		t.Fatalf("grid fixture missing: %v", err)
	}
	entries := []Entry{
		{ID: "grid", Kind: "photo", Text: "Grid photo", Timezone: "UTC", CreatedAt: "2027-01-01T00:00:00Z", CreatedAtNS: 1, AuthorName: "A", MediaPath: gridPath, MediaMime: "image/heic"},
	}
	var buf bytes.Buffer
	logs := 0
	stats, err := BuildZip(context.Background(), BuildInput{
		OpeningAt:    "2027-12-25T18:00:00Z",
		SealedAt:     "2027-12-26T00:00:00Z",
		OpeningToken: "tok",
		OpeningURL:   "/tok/",
		DistFS:       testDistFS(),
		Entries:      entries,
		Tools:        tools,
		Logf:         func(string, ...any) { logs++ },
	}, &buf)
	if err != nil {
		t.Fatalf("BuildZip: %v", err)
	}
	if stats.PhotosConverted != 1 || stats.Fallbacks != 0 || stats.Media != 1 {
		t.Errorf("unexpected stats: %+v", stats)
	}
	if logs != 0 {
		t.Errorf("HEIC conversion should not log a fallback warning, got %d log(s)", logs)
	}
	z := readZipMap(t, buf.Bytes())
	if _, hasFallback := z["tok/media/grid.heic"]; hasFallback {
		t.Errorf("HEIC grid fell back to original file instead of converting")
	}
	jpg, ok := z["tok/media/grid.jpg"]
	if !ok {
		t.Fatalf("tok/media/grid.jpg missing from ZIP (entries: %v)", keysOfZip(z))
	}
	if !bytes.HasPrefix(jpg, []byte{0xFF, 0xD8, 0xFF}) {
		t.Errorf("grid JPEG does not start with FF D8 FF")
	}
	img, err := jpeg.Decode(bytes.NewReader(jpg))
	if err != nil {
		t.Fatalf("decoding grid JPEG from ZIP: %v", err)
	}
	if b := img.Bounds(); b.Dx() != 1024 || b.Dy() != 768 {
		t.Errorf("grid JPEG dimensions in ZIP = %dx%d, want 1024x768", b.Dx(), b.Dy())
	}
	data := parseDataJS(t, z["tok/data.js"])
	if len(data.Entries) != 1 || data.Entries[0]["media"] != "media/grid.jpg" || data.Entries[0]["mediaMime"] != "image/jpeg" {
		t.Errorf("data.js entry not pointing to converted JPEG: %v", data.Entries)
	}
}

func keysOfZip(z map[string][]byte) []string {
	out := make([]string, 0, len(z))
	for k := range z {
		out = append(out, k)
	}
	return out
}
