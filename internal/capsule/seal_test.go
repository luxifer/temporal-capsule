package capsule

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"temporal-capsule/internal/archive"
	"temporal-capsule/internal/media"
)

// {PUBLIC_URL} + "/d/<downloadToken>/capsule-december-2027.zip" -> "/d/<downloadToken>/capsule-december-2027.zip"
func downloadPath(p sealedOut) string {
	return strings.TrimPrefix(p.Download.URL, "http://capsule.example.test")
}

func downloadTokenOf(p sealedOut) string {
	parts := strings.Split(p.Download.URL, "/")
	return parts[len(parts)-2]
}

type downloadOut struct {
	URL       string `json:"url"`
	Filename  string `json:"filename"`
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256"`
}

type openingOut struct {
	Token string `json:"token"`
	URL   string `json:"url"`
}

type sealedOut struct {
	Sealed   bool        `json:"sealed"`
	SealedAt string      `json:"sealedAt"`
	Download downloadOut `json:"download"`
	Opening  openingOut  `json:"opening"`
}

func decodeSealed(t *testing.T, data []byte) sealedOut {
	t.Helper()
	var out sealedOut
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("invalid sealed JSON payload: %v (%s)", err, data)
	}
	return out
}

func (e *testEnv) seal(c *http.Client) (sealedOut, []byte) {
	e.t.Helper()
	resp, data := e.do(c, http.MethodPost, e.api("/seal"), nil, "", nil)
	if resp.StatusCode != 200 {
		e.t.Fatalf("POST seal: status %d, body %s", resp.StatusCode, data)
	}
	return decodeSealed(e.t, data), data
}

func logLineSet(e *testEnv) map[string]int {
	out := map[string]int{}
	for _, l := range e.logs.Lines() {
		out[l]++
	}
	return out
}

func readZipEntries(t *testing.T, data []byte) map[string][]byte {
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
		if strings.HasPrefix(f.Name, "/") || strings.Contains(f.Name, "..") || strings.Contains(f.Name, "\\") {
			t.Errorf("dangerous ZIP entry name: %q", f.Name)
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("opening ZIP entry %s: %v", f.Name, err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("reading ZIP entry %s: %v", f.Name, err)
		}
		out[f.Name] = b
	}
	return out
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestReadyValidation(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	resp, data := e.setReady(e.client(), true)
	expectErr(t, resp, data, 401, "unauthorized")

	resp, data = e.do(alice, http.MethodPost, e.api("/ready"), strings.NewReader("{not json"), "application/json", nil)
	expectErr(t, resp, data, 400, "bad_request")

	resp, data = e.doJSON(alice, http.MethodPost, e.api("/ready"), map[string]any{}, nil)
	expectErr(t, resp, data, 422, "invalid_ready")

	resp, data = e.doJSON(alice, http.MethodPost, e.api("/ready"), map[string]any{"ready": true}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("ready: %d %s", resp.StatusCode, data)
	}
	var rs map[string]any
	_ = json.Unmarshal(data, &rs)
	if !sameKeySet(rs, "me", "partner", "both") || rs["me"] != true || rs["partner"] != false || rs["both"] != false {
		t.Errorf("ready without partner: %v", rs)
	}
	// Without a partner, partner=false and both=false even if me=true.
	resp, data = e.setReady(alice, true)
	if resp.StatusCode != 200 || !strings.Contains(string(data), `"both":false`) {
		t.Errorf("ready me=true without partner: %d %s", resp.StatusCode, data)
	}
}

func TestSealRequiresTwoProfilesAndBothReady(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	// Only one profile, ready: sealing refused.
	if resp, data := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatalf("ready: %d %s", resp.StatusCode, data)
	}
	resp, data := e.do(alice, http.MethodPost, e.api("/seal"), nil, "", nil)
	expectErr(t, resp, data, 409, "not_ready")
	if st := e.state(alice); st["sealed"] != false {
		t.Errorf("capsule sealed with only one profile")
	}
	if e.logs.Contains("Capsule sealed") {
		t.Errorf("seal log emitted despite failure")
	}

	// Second profile arrives, not ready.
	bob := e.client()
	e.register(bob, "Bob", "UTC")
	resp, data = e.do(alice, http.MethodPost, e.api("/seal"), nil, "", nil)
	expectErr(t, resp, data, 409, "not_ready")
	resp, data = e.do(bob, http.MethodPost, e.api("/seal"), nil, "", nil)
	expectErr(t, resp, data, 409, "not_ready")

	// Bob ready, Alice withdraws (ready=false) -> still refused.
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatalf("ready Bob")
	}
	resp, data = e.setReady(alice, false)
	if resp.StatusCode != 200 {
		t.Fatalf("unready Alice: %d %s", resp.StatusCode, data)
	}
	var rs map[string]any
	_ = json.Unmarshal(data, &rs)
	if rs["me"] != false || rs["partner"] != true || rs["both"] != false {
		t.Errorf("ready Alice=false, Bob=true: %v", rs)
	}
	resp, data = e.do(alice, http.MethodPost, e.api("/seal"), nil, "", nil)
	expectErr(t, resp, data, 409, "not_ready")
	// Bob sees Alice as not ready.
	st := e.state(bob)
	ready := st["ready"].(map[string]any)
	if ready["me"] != true || ready["partner"] != false || ready["both"] != false {
		t.Errorf("Bob's ready state: %v", ready)
	}

	// Alice is ready again: both are ready.
	resp, data = e.setReady(alice, true)
	_ = json.Unmarshal(data, &rs)
	if rs["me"] != true || rs["partner"] != true || rs["both"] != true {
		t.Errorf("both ready: %v", rs)
	}
	st = e.state(alice)
	ready = st["ready"].(map[string]any)
	if ready["me"] != true || ready["partner"] != true || ready["both"] != true {
		t.Errorf("Alice's ready state: %v", ready)
	}
	partner := st["partner"].(map[string]any)
	if partner["name"] != "Bob" {
		t.Errorf("Alice's partner: %v", partner)
	}

	// Sealing succeeds.
	resp, data = e.do(alice, http.MethodPost, e.api("/seal"), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("seal: %d %s", resp.StatusCode, data)
	}
	if p := decodeSealed(t, data); !p.Sealed {
		t.Errorf("sealed payload: %+v", p)
	}
}

func TestSealFlowIdempotentLogsLockAndDownload(t *testing.T) {
	e := newTestEnv(t, nil)
	tok := e.token()
	alice := e.client()
	bob := e.client()
	regA := e.register(alice, "Alice", "Europe/Paris")
	regB := e.register(bob, "Bob", "America/Mexico_City")

	// Contents of both profiles.
	resp, data := e.createText(alice, map[string]string{"text": "Alice's text", "createdAt": "2027-03-01T12:00:00Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice text: %d %s", resp.StatusCode, data)
	}
	aliceText := decodeEntry(t, data)
	resp, data = e.createPhoto(bob, "Bob's photo", tinyJPEG(), "image/jpeg", "bob.jpg")
	if resp.StatusCode != 201 {
		t.Fatalf("Bob photo: %d %s", resp.StatusCode, data)
	}
	bobPhoto := decodeEntry(t, data)
	resp, data = e.createAudio(alice, "Alice's audio", makeWAV(800), "audio/wav", "a.wav", "800")
	if resp.StatusCode != 201 {
		t.Fatalf("Alice audio: %d %s", resp.StatusCode, data)
	}
	aliceAudio := decodeEntry(t, data)
	resp, data = e.createText(bob, map[string]string{"text": "Bob's text", "createdAt": "2027-03-01T11:00:00Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("Bob text: %d %s", resp.StatusCode, data)
	}
	bobText := decodeEntry(t, data)
	_ = regA
	_ = regB

	// Before sealing: the download does not exist.
	resp, data = e.do(e.client(), http.MethodGet, "/d/"+strings.Repeat("A", 43)+"/capsule-december-2027.zip", nil, "", nil)
	if resp.StatusCode != 404 {
		t.Errorf("download before sealing: status %d", resp.StatusCode)
	}

	// Double confirmation.
	if resp, _ := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatal("ready Alice")
	}
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatal("ready Bob")
	}

	// Sealed by Alice (empty body, no Content-Type).
	payload, rawPayload := e.seal(alice)
	if !payload.Sealed || payload.SealedAt == "" {
		t.Fatalf("incomplete sealed payload: %s", rawPayload)
	}
	if _, err := time.Parse(time.RFC3339, payload.SealedAt); err != nil {
		t.Errorf("sealedAt not RFC3339: %q", payload.SealedAt)
	}
	if payload.Download.Filename != "capsule-december-2027.zip" {
		t.Errorf("filename = %q", payload.Download.Filename)
	}
	if !regexp.MustCompile(`^http://capsule\.example\.test/d/[A-Za-z0-9_-]{43,}/capsule-december-2027\.zip$`).MatchString(payload.Download.URL) {
		t.Errorf("unexpected download.url: %q", payload.Download.URL)
	}
	if payload.Download.SizeBytes <= 0 || !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(payload.Download.SHA256) {
		t.Errorf("unexpected download size/sha: %+v", payload.Download)
	}
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{43,}$`).MatchString(payload.Opening.Token) {
		t.Errorf("unexpected opening.token: %q", payload.Opening.Token)
	}
	if payload.Opening.URL != "https://opening.example.test/"+payload.Opening.Token+"/" {
		t.Errorf("opening.url = %q", payload.Opening.URL)
	}

	// Exact logs of the contract.
	lines := logLineSet(e)
	for _, want := range []string{
		"Capsule ready: http://capsule.example.test/c/" + tok + "/",
		"Capsule sealed: " + payload.SealedAt,
		"Download: " + payload.Download.URL,
		"Opening folder: " + payload.Opening.Token,
		"Opening URL: " + payload.Opening.URL,
		"SHA-256: " + payload.Download.SHA256,
	} {
		if lines[want] == 0 {
			t.Errorf("exact log line missing: %q\nlogs:\n%s", want, e.logs.String())
		}
	}
	// No forbidden secret in logs (session tokens, recovery, password).
	for _, secret := range []string{readCookie(t, alice, e), readCookie(t, bob, e)} {
		if secret != "" && e.logs.Contains(secret) {
			t.Errorf("session token present in logs")
		}
	}

	// Idempotence: Bob (other profile) seals again -> 200, same payload.
	resp, data2 := e.doJSON(bob, http.MethodPost, e.api("/seal"), map[string]any{}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("idempotent seal (Bob): %d %s", resp.StatusCode, data2)
	}
	if !bytes.Equal(bytes.TrimSpace(data2), bytes.TrimSpace(rawPayload)) {
		t.Errorf("different idempotent payload:\n%s\n%s", rawPayload, data2)
	}

	// After sealing: all mutations -> 409 sealed.
	resp, data = e.doJSON(e.client(), http.MethodPost, e.api("/register"), map[string]string{"name": "Charlie", "timezone": "UTC"}, nil)
	expectErr(t, resp, data, 409, "sealed")

	resp, data = e.createText(alice, map[string]string{"text": "After sealing"})
	expectErr(t, resp, data, 409, "sealed")
	resp, data = e.createPhoto(bob, "After", tinyJPEG(), "image/jpeg", "x.jpg")
	expectErr(t, resp, data, 409, "sealed")
	resp, data = e.createAudio(bob, "After", makeWAV(500), "audio/wav", "x.wav", "500")
	expectErr(t, resp, data, 409, "sealed")

	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+aliceText.ID), map[string]string{"text": "modified"}, nil)
	expectErr(t, resp, data, 409, "sealed")
	resp, data = e.do(bob, http.MethodDelete, e.api("/entries/"+bobPhoto.ID), nil, "", nil)
	expectErr(t, resp, data, 409, "sealed")
	resp, data = e.setReady(alice, false)
	expectErr(t, resp, data, 409, "sealed")
	// The recovery link remains valid, but registration stays closed.

	// The timeline remains readable and redaction is still strict.
	tl := e.timeline(alice)
	if len(tl.Entries) != 4 {
		t.Fatalf("timeline after sealing: %d entries", len(tl.Entries))
	}
	for _, ent := range tl.Entries {
		id := ent["id"].(string)
		if id == bobPhoto.ID || id == bobText.ID {
			if !sameKeySet(ent, "id", "kind", "createdAt", "timezone", "author", "redacted") || ent["redacted"] != true {
				t.Errorf("redaction after sealing broken: %v", ent)
			}
		}
	}
	// Refused modifications changed nothing (each sees their own text intact).
	for _, ent := range e.timeline(alice).Entries {
		if ent["id"].(string) == aliceText.ID && ent["text"] != "Alice's text" {
			t.Errorf("Alice's entry modified after sealing: %v", ent["text"])
		}
	}
	for _, ent := range e.timeline(bob).Entries {
		if ent["id"].(string) == bobText.ID && ent["text"] != "Bob's text" {
			t.Errorf("Bob's entry modified after sealing: %v", ent["text"])
		}
	}
	// Personal media still accessible, other's media still 404.
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+aliceAudio.ID), nil, "", nil)
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "audio/wav" {
		t.Errorf("personal media after sealing: %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+bobPhoto.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")

	// State without session: 4 fields, sealed, no link leak.
	anon := e.client()
	st := e.state(anon)
	if !sameKeySet(st, "sealed", "profileCount", "canRegister", "openAt") || st["sealed"] != true || st["canRegister"] != false || st["profileCount"] != float64(2) {
		t.Errorf("anonymous sealed state: %v", st)
	}
	_, _ = anon, st

	// Authenticated state: profile, partner, download, opening, no ready.
	st = e.state(alice)
	if st["sealed"] != true || st["sealedAt"] != payload.SealedAt {
		t.Errorf("authenticated sealed state: %v", st)
	}
	if _, has := st["ready"]; has {
		t.Errorf("ready present in sealed state: %v", st)
	}
	dl := st["download"].(map[string]any)
	op := st["opening"].(map[string]any)
	if dl["url"] != payload.Download.URL || dl["filename"] != payload.Download.Filename || dl["sha256"] != payload.Download.SHA256 || dl["sizeBytes"] != float64(payload.Download.SizeBytes) {
		t.Errorf("download state: %v", dl)
	}
	if op["token"] != payload.Opening.Token || op["url"] != payload.Opening.URL {
		t.Errorf("opening state: %v", op)
	}
	if st["profile"].(map[string]any)["name"] != "Alice" || st["partner"].(map[string]any)["name"] != "Bob" {
		t.Errorf("state profiles: %v / %v", st["profile"], st["partner"])
	}

	// The recovery link still works after sealing.
	recToken := regB.RecoveryURL[strings.LastIndex(regB.RecoveryURL, "/")+1:]
	bob2 := e.client()
	bob2.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, data = e.do(bob2, http.MethodGet, "/recover/"+recToken, nil, "", nil)
	if resp.StatusCode != 303 {
		t.Fatalf("recover after sealing: %d %s", resp.StatusCode, data)
	}
	bob2.CheckRedirect = nil
	st = e.state(bob2)
	if st["profile"].(map[string]any)["name"] != "Bob" || st["download"] == nil {
		t.Errorf("state after sealed recover: %v", st)
	}

	// --- Public secret download ---
	dlPath := downloadPath(payload)
	resp, zipData := e.do(e.client(), http.MethodGet, dlPath, nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("ZIP download: %d %s", resp.StatusCode, zipData)
	}
	xRobotsOK(t, resp)
	if ct := resp.Header.Get("Content-Type"); ct != "application/zip" {
		t.Errorf("ZIP Content-Type = %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="capsule-december-2027.zip"` {
		t.Errorf("Content-Disposition = %q", cd)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("ZIP Cache-Control = %q", cc)
	}
	if int64(len(zipData)) != payload.Download.SizeBytes {
		t.Errorf("ZIP size %d != sizeBytes %d", len(zipData), payload.Download.SizeBytes)
	}
	if got := sha256Hex(zipData); got != payload.Download.SHA256 {
		t.Errorf("ZIP SHA-256 %s != %s", got, payload.Download.SHA256)
	}

	// Invalid token, wrong file, incomplete path -> neutral 404.
	badPaths := []string{
		"/d/" + strings.Repeat("B", 43) + "/capsule-december-2027.zip",
		strings.TrimSuffix(dlPath, "capsule-december-2027.zip") + "other.zip",
		strings.TrimSuffix(dlPath, "capsule-december-2027.zip"),
		"/d/too-short/capsule-december-2027.zip",
	}
	for _, p := range badPaths {
		resp, data := e.do(e.client(), http.MethodGet, p, nil, "", nil)
		if resp.StatusCode != 404 || string(data) != "Not found\n" {
			t.Errorf("%s: status %d body %q (neutral 404 expected)", p, resp.StatusCode, data)
		}
		xRobotsOK(t, resp)
	}

	// --- Restart after sealing: same data, sealed logs replayed ---
	beforeLines := logLineSet(e)
	e.restart()
	if e.token() != tok {
		t.Errorf("token changed after sealed restart")
	}
	lines = logLineSet(e)
	for _, want := range []string{
		"Capsule sealed: " + payload.SealedAt,
		"Download: " + payload.Download.URL,
		"Opening folder: " + payload.Opening.Token,
		"Opening URL: " + payload.Opening.URL,
		"SHA-256: " + payload.Download.SHA256,
		"Capsule ready: http://capsule.example.test/c/" + tok + "/",
	} {
		if lines[want] <= beforeLines[want] {
			t.Errorf("line %q not replayed on restart (before %d, after %d)", want, beforeLines[want], lines[want])
		}
	}
	payload2, _ := e.seal(alice) // session survives restart, capsule already sealed
	if !reflect.DeepEqual(payload, payload2) {
		t.Errorf("sealed payload changed after restart:\n%+v\n%+v", payload, payload2)
	}
	resp, zipData2 := e.do(e.client(), http.MethodGet, dlPath, nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(zipData, zipData2) {
		t.Errorf("ZIP unavailable or changed after restart (status %d)", resp.StatusCode)
	}
}

func TestSealWithoutOpeningPublicURL(t *testing.T) {
	e := newTestEnv(t, func(m map[string]string) {
		delete(m, "OPENING_PUBLIC_URL")
	})
	alice := e.client()
	bob := e.client()
	e.register(alice, "Alice", "UTC")
	e.register(bob, "Bob", "UTC")
	if resp, _ := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatal("ready Alice")
	}
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatal("ready Bob")
	}
	payload, _ := e.seal(alice)
	wantOpening := "/" + payload.Opening.Token + "/"
	if payload.Opening.URL != wantOpening {
		t.Errorf("opening.url without OPENING_PUBLIC_URL = %q, expected %q", payload.Opening.URL, wantOpening)
	}
	lines := logLineSet(e)
	if lines["Opening URL: "+wantOpening] == 0 {
		t.Errorf("expected opening log %q\nlogs:\n%s", "Opening URL: "+wantOpening, e.logs.String())
	}
	// The README contains the relative opening URL.
	resp, zipData := e.do(e.client(), http.MethodGet, downloadPath(payload), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("download: %d", resp.StatusCode)
	}
	entries := readZipEntries(t, zipData)
	readme := string(entries["README.txt"])
	if !strings.Contains(readme, "Opening URL: "+wantOpening) {
		t.Errorf("README without OPENING_PUBLIC_URL: relative URL missing")
	}
	_ = alice
	// Authenticated state: relative opening.url.
	st := e.state(bob)
	if st["opening"].(map[string]any)["url"] != wantOpening {
		t.Errorf("opening.url in /state = %v", st["opening"])
	}
}

func readCookie(t *testing.T, c *http.Client, e *testEnv) string {
	t.Helper()
	u, _ := http.NewRequest(http.MethodGet, e.url("/"), nil)
	for _, ck := range c.Jar.Cookies(u.URL) {
		if ck.Name == cookieName {
			return ck.Value
		}
	}
	return ""
}

func TestSealAtomicFailureKeepsCapsuleUnsealed(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	bob := e.client()
	e.register(alice, "Alice", "UTC")
	e.register(bob, "Bob", "UTC")

	resp, data := e.createPhoto(alice, "Important photo", tinyPNG(), "image/png", "p.png")
	if resp.StatusCode != 201 {
		t.Fatalf("photo: %d %s", resp.StatusCode, data)
	}
	photo := decodeEntry(t, data)
	if resp, data := e.createText(bob, map[string]string{"text": "Bob's text"}); resp.StatusCode != 201 {
		t.Fatalf("Bob text: %d %s", resp.StatusCode, data)
	}
	if resp, _ := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatal("ready Alice")
	}
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatal("ready Bob")
	}

	// Simulates an impossible export: the photo's raw media file has disappeared from disk.
	var mediaFile string
	if err := e.app.db().NewQuery(`SELECT media_file FROM entries WHERE id = {:id}`).Bind(map[string]any{"id": photo.ID}).Row(&mediaFile); err != nil || mediaFile == "" {
		t.Fatalf("reading media_file: %v (%q)", err, mediaFile)
	}
	mediaPath := filepath.Join(e.dir, "media", mediaFile)
	if err := os.Remove(mediaPath); err != nil {
		t.Fatalf("removing media: %v", err)
	}

	resp, data = e.do(alice, http.MethodPost, e.api("/seal"), nil, "", nil)
	expectErr(t, resp, data, 500, "seal_failed")

	// The capsule remains unsealed and consistent.
	st := e.state(alice)
	if st["sealed"] != false {
		t.Errorf("capsule sealed despite export failure: %v", st)
	}
	ready := st["ready"].(map[string]any)
	if ready["both"] != true {
		t.Errorf("ready states lost after failure: %v", ready)
	}
	// Database unchanged: no download/opening token, no hash.
	s, err := e.app.settings()
	if err != nil {
		t.Fatalf("settings: %v", err)
	}
	if s.Sealed != 0 || s.SealedAt != "" || s.DownloadToken != "" || s.OpeningToken != "" || s.SHA256 != "" || s.SizeBytes != 0 || s.ArchiveFilename != "" {
		t.Errorf("capsule_settings modified after failure: %+v", s)
	}
	// No final or residual temporary archive.
	archDir := filepath.Join(e.dir, "archive")
	entries, _ := os.ReadDir(archDir)
	for _, en := range entries {
		t.Errorf("residual file in archive/ after failure: %s", en.Name())
	}
	// Logs: failure logged, no sealing log.
	if !e.logs.Contains("Sealing failed") {
		t.Errorf("sealing failure not logged")
	}
	if e.logs.Contains("Capsule sealed:") || e.logs.Contains("Download:") {
		t.Errorf("sealing logs emitted despite failure:\n%s", e.logs.String())
	}
	// Entries are intact, download does not exist.
	if tl := e.timeline(alice); len(tl.Entries) != 2 {
		t.Errorf("entries lost after failure: %d", len(tl.Entries))
	}

	// Restore the media: sealing succeeds (clean retry).
	if err := os.WriteFile(mediaPath, tinyPNG(), 0o644); err != nil {
		t.Fatalf("restoring media: %v", err)
	}
	payload, _ := e.seal(alice)
	if !payload.Sealed {
		t.Fatalf("sealing after restore: %+v", payload)
	}
	resp, zipData := e.do(e.client(), http.MethodGet, downloadPath(payload), nil, "", nil)
	if resp.StatusCode != 200 || sha256Hex(zipData) != payload.Download.SHA256 {
		t.Errorf("ZIP after retry: status %d", resp.StatusCode)
	}
}

func TestSealArchiveContentStructureAndStaticHost(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	bob := e.client()
	regA := e.register(alice, "Alice", "Europe/Paris")
	regB := e.register(bob, "Bob", "America/Mexico_City")

	// Four memories, dates deliberately unsorted at creation.
	resp, d := e.createText(alice, map[string]string{"text": "Hello everyone", "createdAt": "2027-03-01T12:00:00Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice text: %d %s", resp.StatusCode, d)
	}
	aliceText := decodeEntry(t, d)

	resp, d = e.createText(bob, map[string]string{"text": "Bob's reply", "createdAt": "2027-03-01T11:00:00Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("Bob text: %d %s", resp.StatusCode, d)
	}
	bobText := decodeEntry(t, d)

	resp, d = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind": "photo", "text": "New Year's Eve photo", "createdAt": "2027-03-02T08:00:00-06:00",
	}, []uploadFile{{field: "media", filename: "photo.png", contentType: "image/png", data: tinyPNG()}})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice photo: %d %s", resp.StatusCode, d)
	}
	photo := decodeEntry(t, d)

	resp, d = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind": "audio", "text": "Song", "createdAt": "2027-03-03T09:00:00Z",
	}, []uploadFile{{field: "media", filename: "song.wav", contentType: "audio/wav", data: makeWAV(1200)}})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice audio: %d %s", resp.StatusCode, d)
	}
	audio := decodeEntry(t, d)

	if resp, _ := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatal("ready Alice")
	}
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatal("ready Bob")
	}
	payload, _ := e.seal(alice)
	openTok := payload.Opening.Token

	// Public download.
	resp, zipData := e.do(e.client(), http.MethodGet, downloadPath(payload), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("ZIP download: %d", resp.StatusCode)
	}
	if sha256Hex(zipData) != payload.Download.SHA256 || int64(len(zipData)) != payload.Download.SizeBytes {
		t.Fatalf("ZIP SHA/size inconsistent with payload")
	}

	entries := readZipEntries(t, zipData)

	// --- Exact ZIP structure ---
	ffmpegOK := e.app.tools.FFmpeg != ""
	audioExt, audioMime := ".mp3", "audio/mpeg"
	if !ffmpegOK {
		audioExt, audioMime = ".wav", "audio/wav"
	}
	wantNames := []string{
		"README.txt",
		"_headers",
		"robots.txt",
		openTok + "/assets/archive-def456.js",
		openTok + "/assets/index-abc123.js",
		openTok + "/assets/style-789.css",
		openTok + "/data.js",
		openTok + "/icons/icon-192.png",
		openTok + "/index.html",
		openTok + "/manifest.webmanifest",
		openTok + "/media/" + photo.ID + ".jpg",
		openTok + "/media/" + audio.ID + audioExt,
		openTok + "/sw.js",
		openTok + "/vendor/extra.txt",
	}
	sort.Strings(wantNames)
	var gotNames []string
	for name := range entries {
		gotNames = append(gotNames, name)
	}
	sort.Strings(gotNames)
	if strings.Join(gotNames, "\n") != strings.Join(wantNames, "\n") {
		t.Errorf("unexpected ZIP structure:\n%s\n--- expected ---\n%s", strings.Join(gotNames, "\n"), strings.Join(wantNames, "\n"))
	}
	if _, has := entries["index.html"]; has {
		t.Errorf("collection index.html present at ZIP root")
	}
	if _, has := entries["archive.html"]; has {
		t.Errorf("archive.html present at ZIP root")
	}
	if _, has := entries["data.js"]; has {
		t.Errorf("data.js present at ZIP root")
	}
	if _, has := entries[openTok+"/archive.html"]; has {
		t.Errorf("archive.html not renamed to index.html in opening folder")
	}

	// index.html = exact copy of web/dist/archive.html, relative paths only.
	distArchive := testDist()["archive.html"].Data
	if !bytes.Equal(entries[openTok+"/index.html"], distArchive) {
		t.Errorf("archive index.html differs from web/dist/archive.html")
	}
	html := string(entries[openTok+"/index.html"])
	if !strings.Contains(html, `src="./data.js"`) || strings.Contains(html, `src="/`) || strings.Contains(html, `href="/`) {
		t.Errorf("archive index.html does not use relative paths: %s", html)
	}
	// dist files copied identically.
	for _, name := range []string{"assets/index-abc123.js", "assets/archive-def456.js", "assets/style-789.css", "manifest.webmanifest", "sw.js", "vendor/extra.txt"} {
		if !bytes.Equal(entries[openTok+"/"+name], testDist()[name].Data) {
			t.Errorf("dist file %s not copied identically", name)
		}
	}

	// --- data.js ---
	dataJS := string(entries[openTok+"/data.js"])
	if !strings.HasPrefix(dataJS, "window.__CAPSULE_ARCHIVE__ = ") || !strings.HasSuffix(strings.TrimSpace(dataJS), ";") {
		t.Fatalf("data.js: unexpected prefix/suffix: %q", dataJS[:min(80, len(dataJS))])
	}
	jsonPart := strings.TrimSuffix(strings.TrimSpace(strings.TrimPrefix(dataJS, "window.__CAPSULE_ARCHIVE__ = ")), ";")
	var data struct {
		Version   int              `json:"version"`
		OpeningAt string           `json:"openingAt"`
		SealedAt  string           `json:"sealedAt"`
		Entries   []map[string]any `json:"entries"`
	}
	if err := json.Unmarshal([]byte(jsonPart), &data); err != nil {
		t.Fatalf("invalid data.js JSON: %v", err)
	}
	if data.Version != 1 || data.OpeningAt != "2027-12-25T18:00:00Z" || data.SealedAt != payload.SealedAt {
		t.Errorf("unexpected data.js header: version=%d openingAt=%q sealedAt=%q", data.Version, data.OpeningAt, data.SealedAt)
	}
	if len(data.Entries) != 4 {
		t.Fatalf("data.js: %d entries, expected 4", len(data.Entries))
	}
	// Chronological order: Bob 11:00Z, Alice text 12:00Z, photo 14:00Z, audio 09:00Z on the 3rd.
	wantOrder := []string{bobText.ID, aliceText.ID, photo.ID, audio.ID}
	for i, id := range wantOrder {
		if data.Entries[i]["id"] != id {
			t.Errorf("data.js entry %d: id %v, expected %s", i, data.Entries[i]["id"], id)
		}
	}

	// Text entries: no caption, no media, no duration.
	for _, i := range []int{0, 1} {
		ent := data.Entries[i]
		if !sameKeySet(ent, "id", "kind", "text", "createdAt", "timezone", "author") {
			t.Errorf("data.js text entry %d: fields %v", i, keysOf(ent))
		}
		author := ent["author"].(map[string]any)
		if !sameKeySet(author, "name") {
			t.Errorf("data.js author: %v (only name expected)", author)
		}
	}
	if data.Entries[0]["text"] != "Bob's reply" || data.Entries[0]["author"].(map[string]any)["name"] != "Bob" ||
		data.Entries[0]["timezone"] != "America/Mexico_City" || data.Entries[0]["createdAt"] != "2027-03-01T11:00:00Z" {
		t.Errorf("unexpected data.js Bob entry: %v", data.Entries[0])
	}
	if data.Entries[1]["text"] != "Hello everyone" || data.Entries[1]["author"].(map[string]any)["name"] != "Alice" ||
		data.Entries[1]["timezone"] != "Europe/Paris" || data.Entries[1]["createdAt"] != "2027-03-01T12:00:00Z" {
		t.Errorf("unexpected data.js Alice text entry: %v", data.Entries[1])
	}

	// Photo entry.
	ep := data.Entries[2]
	if !sameKeySet(ep, "id", "kind", "text", "caption", "createdAt", "timezone", "author", "media", "mediaMime") {
		t.Errorf("data.js photo entry: fields %v", keysOf(ep))
	}
	if ep["kind"] != "photo" || ep["text"] != "New Year's Eve photo" || ep["caption"] != "New Year's Eve photo" ||
		ep["media"] != "media/"+photo.ID+".jpg" || ep["mediaMime"] != "image/jpeg" ||
		ep["createdAt"] != "2027-03-02T14:00:00Z" || ep["timezone"] != "Europe/Paris" {
		t.Errorf("unexpected data.js photo entry: %v", ep)
	}

	// Audio entry.
	ea := data.Entries[3]
	if !sameKeySet(ea, "id", "kind", "text", "caption", "createdAt", "timezone", "author", "media", "mediaMime", "durationMs") {
		t.Errorf("data.js audio entry: fields %v", keysOf(ea))
	}
	if ea["kind"] != "audio" || ea["text"] != "Song" || ea["caption"] != "Song" ||
		ea["media"] != "media/"+audio.ID+audioExt || ea["mediaMime"] != audioMime || ea["durationMs"] != float64(1200) {
		t.Errorf("unexpected data.js audio entry: %v", ea)
	}

	// Relative paths and no secret in data.js.
	if strings.Contains(strings.ToLower(dataJS), "http://") || strings.Contains(strings.ToLower(dataJS), "https://") {
		t.Errorf("absolute URL in data.js")
	}
	for _, ent := range data.Entries {
		if m, ok := ent["media"].(string); ok {
			if strings.HasPrefix(m, "/") || strings.Contains(m, "..") || strings.Contains(m, "://") {
				t.Errorf("non-relative media path: %q", m)
			}
		}
	}
	// Normalized media.
	jpg := entries[openTok+"/media/"+photo.ID+".jpg"]
	if !media.IsJPEG(jpg) {
		t.Errorf("archive photo not JPEG: % x", jpg[:min(8, len(jpg))])
	}
	audioBytes := entries[openTok+"/media/"+audio.ID+audioExt]
	if ffmpegOK {
		if !media.IsMP3(audioBytes) {
			t.Errorf("archive audio not MP3: % x", audioBytes[:min(8, len(audioBytes))])
		}
	} else if !bytes.HasPrefix(audioBytes, []byte("RIFF")) {
		t.Errorf("fallback audio not WAV")
	} else if audioMime != "audio/wav" {
		t.Errorf("unexpected fallback audio mime: %s", audioMime)
	}

	// --- Root files ---
	if string(entries["robots.txt"]) != "User-agent: *\nDisallow: /\n" {
		t.Errorf("archive robots.txt: %q", entries["robots.txt"])
	}
	hdrs := string(entries["_headers"])
	if !strings.Contains(hdrs, "X-Robots-Tag: noindex, nofollow, noarchive") || !strings.Contains(hdrs, "X-Content-Type-Options: nosniff") || !strings.Contains(hdrs, "/*") {
		t.Errorf("unexpected _headers: %q", hdrs)
	}
	readme := string(entries["README.txt"])
	openingURL := "https://opening.example.test/" + openTok + "/"
	for _, want := range []string{
		"Opening URL: " + openingURL,
		"Opening token (folder): " + openTok,
		"Opening date (UTC): 2027-12-25T18:00:00Z",
		"Sealed at (UTC): " + payload.SealedAt,
		"SHA-256",
		"serve-archive",
		"capsule-december-2027.zip",
	} {
		if !strings.Contains(readme, want) {
			t.Errorf("README.txt: %q missing", want)
		}
	}
	hashesInReadme := regexp.MustCompile(`[0-9a-f]{64}`).FindAllString(readme, -1)
	if len(hashesInReadme) != 1 || hashesInReadme[0] == payload.Download.SHA256 {
		t.Errorf("README.txt must contain the content SHA-256 (distinct from the ZIP SHA, self-reference impossible): %v", hashesInReadme)
	}
	if strings.Contains(readme, e.token()) || strings.Contains(readme, payload.Download.URL) {
		t.Errorf("README.txt contains a forbidden secret (capsule token or download URL)")
	}

	// --- No forbidden secret anywhere in the ZIP ---
	secrets := []string{
		e.token(),                // capsule token
		downloadTokenOf(payload), // download token
		readCookie(t, alice, e),
		readCookie(t, bob, e),
		regA.RecoveryURL[strings.LastIndex(regA.RecoveryURL, "/")+1:],
		regB.RecoveryURL[strings.LastIndex(regB.RecoveryURL, "/")+1:],
		regA.Profile.ID,
		regB.Profile.ID,
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		if strings.Contains(dataJS, secret) {
			t.Errorf("secret present in data.js: %q", secret)
		}
		for name, content := range entries {
			if strings.Contains(name, secret) || bytes.Contains(content, []byte(secret)) {
				t.Errorf("secret %q present in ZIP entry %s", secret, name)
			}
		}
	}
	// Neither capsule token nor download token in README (already verified), nor in index.html.
	if strings.Contains(html, e.token()) || strings.Contains(html, payload.Download.URL) {
		t.Errorf("secret present in index.html")
	}

	// --- The archive works deployed under /<openingToken>/ on a static host ---
	zipPath := filepath.Join(t.TempDir(), archive.ArchiveFilename)
	if err := os.WriteFile(zipPath, zipData, 0o644); err != nil {
		t.Fatalf("writing ZIP: %v", err)
	}
	arch, err := archive.OpenArchive(zipPath)
	if err != nil {
		t.Fatalf("OpenArchive: %v", err)
	}
	defer arch.Close()
	if arch.Token != openTok {
		t.Errorf("token detected by serve-archive: %q, expected %q", arch.Token, openTok)
	}
	srv := httptest.NewServer(arch.Handler())
	defer srv.Close()

	get := func(p string) (int, http.Header, []byte) {
		resp, err := http.Get(srv.URL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header, b
	}
	status, hdr, body := get("/" + openTok + "/")
	if status != 200 || !bytes.Equal(body, distArchive) {
		t.Errorf("archive under /%s/: status %d, unexpected index", openTok, status)
	}
	if hdr.Get("X-Robots-Tag") != "noindex, nofollow, noarchive" {
		t.Errorf("X-Robots-Tag missing on served archive")
	}
	status, _, body = get("/" + openTok + "/data.js")
	if status != 200 || !bytes.HasPrefix(body, []byte("window.__CAPSULE_ARCHIVE__ = ")) {
		t.Errorf("data.js served under /%s/data.js: status %d", openTok, status)
	}
	status, hdr, body = get("/" + openTok + "/media/" + photo.ID + ".jpg")
	if status != 200 || hdr.Get("Content-Type") != "image/jpeg" || !media.IsJPEG(body) {
		t.Errorf("photo media served under /%s/media/: status %d, type %q", openTok, status, hdr.Get("Content-Type"))
	}
	status, hdr, body = get("/" + openTok + "/media/" + audio.ID + audioExt)
	if status != 200 || hdr.Get("Content-Type") != audioMime || !bytes.Equal(body, audioBytes) {
		t.Errorf("audio media served: status %d, type %q", status, hdr.Get("Content-Type"))
	}
	status, hdr, body = get("/" + openTok + "/assets/archive-def456.js")
	if status != 200 || hdr.Get("Content-Type") != "text/javascript; charset=utf-8" || !strings.Contains(string(body), "__CAPSULE_ARCHIVE__") {
		t.Errorf("archive JS asset: status %d, type %q", status, hdr.Get("Content-Type"))
	}
	status, _, body = get("/robots.txt")
	if status != 200 || string(body) != "User-agent: *\nDisallow: /\n" {
		t.Errorf("served archive robots.txt: %d %q", status, body)
	}
}
