package capsule

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	yzip "github.com/yeka/zip"
)

func backupFiles(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dir, "backups"))
	if err != nil {
		t.Fatalf("reading backups: %v", err)
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "backup-") && strings.HasSuffix(e.Name(), ".zip") {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

func decryptBackupEntries(t *testing.T, path, password string) map[string][]byte {
	t.Helper()
	zr, err := yzip.OpenReader(path)
	if err != nil {
		t.Fatalf("opening encrypted backup: %v", err)
	}
	defer zr.Close()
	out := map[string][]byte{}
	for _, f := range zr.File {
		if !f.IsEncrypted() {
			t.Errorf("unencrypted backup entry: %s", f.Name)
		}
		f.SetPassword(password)
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("decrypting %s: %v", f.Name, err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("reading decrypted %s: %v", f.Name, err)
		}
		out[f.Name] = b
	}
	return out
}

func TestBackupsFlowEncryptionAndAuth(t *testing.T) {
	const password = "Backup-Password-Very-Strong-123!"
	e := newTestEnv(t, func(m map[string]string) { m["BACKUP_PASSWORD"] = password })

	alice := e.client()
	bob := e.client()
	e.register(alice, "Alice", "Europe/Paris")
	e.register(bob, "Bob", "UTC")
	resp, data := e.createText(alice, map[string]string{"text": "Backed-up memory"})
	if resp.StatusCode != 201 {
		t.Fatalf("text: %d %s", resp.StatusCode, data)
	}
	resp, data = e.createPhoto(alice, "Backed-up photo", tinyPNG(), "image/png", "p.png")
	if resp.StatusCode != 201 {
		t.Fatalf("photo: %d %s", resp.StatusCode, data)
	}
	photo := decodeEntry(t, data)

	// Automatic backup at startup (asynchronous): wait for it to appear.
	deadline := time.Now().Add(10 * time.Second)
	for len(backupFiles(t, e.dir)) == 0 && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	if files := backupFiles(t, e.dir); len(files) == 0 {
		t.Fatalf("no automatic backup at startup")
	}
	if !e.logs.Contains("Encrypted backup created: backups/backup-") {
		t.Errorf("automatic backup log missing:\n%s", e.logs.String())
	}

	// POST /backups without auth → 401; with auth → 200.
	resp, data = e.do(e.client(), http.MethodPost, e.api("/backups"), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")
	resp, data = e.do(e.client(), http.MethodGet, e.api("/backups/latest"), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")
	// Wrong capsule token → 404.
	resp, data = e.do(alice, http.MethodPost, "/api/capsule/wrong/backups", nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")

	// Add 8 fake old backups to exercise rotation (last 7 kept).
	bdir := filepath.Join(e.dir, "backups")
	for i := 0; i < 8; i++ {
		name := "backup-2020" + "0101-00000" + string(rune('0'+i)) + ".zip"
		if err := os.WriteFile(filepath.Join(bdir, name), []byte("old"), 0o600); err != nil {
			t.Fatalf("writing fake backup: %v", err)
		}
	}

	resp, data = e.do(alice, http.MethodPost, e.api("/backups"), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("POST backups: %d %s", resp.StatusCode, data)
	}
	xRobotsOK(t, resp)
	var info struct {
		Filename  string `json:"filename"`
		SizeBytes int64  `json:"sizeBytes"`
		CreatedAt string `json:"createdAt"`
	}
	if err := json.Unmarshal(data, &info); err != nil {
		t.Fatalf("backup JSON: %v (%s)", err, data)
	}
	if !regexp.MustCompile(`^backup-\d{8}-\d{6}\.zip$`).MatchString(info.Filename) {
		t.Errorf("unexpected backup filename: %q", info.Filename)
	}
	if info.SizeBytes <= 0 {
		t.Errorf("sizeBytes = %d", info.SizeBytes)
	}
	if _, err := time.Parse(time.RFC3339, info.CreatedAt); err != nil {
		t.Errorf("createdAt is not RFC3339: %q", info.CreatedAt)
	}
	backupPath := filepath.Join(bdir, info.Filename)
	st, err := os.Stat(backupPath)
	if err != nil || st.Size() != info.SizeBytes {
		t.Fatalf("backup file missing or size mismatch: %v", err)
	}

	// Rotation: 8 fake + the new ones → only the 7 most recent remain.
	files := backupFiles(t, e.dir)
	if len(files) != 7 {
		t.Errorf("rotation: %d backups remaining, expected 7: %v", len(files), files)
	}
	if files[len(files)-1] != info.Filename {
		t.Errorf("the most recent backup is not last: %v", files)
	}
	// The 2 oldest (among the 8 fake ones) were deleted; the 6 most recent remain.
	for _, gone := range []string{"backup-20200101-000000.zip", "backup-20200101-000001.zip"} {
		if _, err := os.Stat(filepath.Join(bdir, gone)); !os.IsNotExist(err) {
			t.Errorf("the oldest backup %s should have been deleted by rotation", gone)
		}
	}

	// GET latest: encrypted download, as an attachment.
	resp, latestBytes := e.do(bob, http.MethodGet, e.api("/backups/latest"), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("GET backups/latest: %d %s", resp.StatusCode, latestBytes)
	}
	xRobotsOK(t, resp)
	if ct := resp.Header.Get("Content-Type"); ct != "application/zip" {
		t.Errorf("backup Content-Type = %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="`+info.Filename+`"` {
		t.Errorf("Content-Disposition = %q", cd)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("backup Cache-Control = %q", cc)
	}
	onDisk, _ := os.ReadFile(backupPath)
	if !bytes.Equal(latestBytes, onDisk) {
		t.Errorf("the download does not match the file on disk")
	}

	// The file is indeed encrypted: no SQLite header or PNG signature in clear text, nor the password.
	if bytes.Contains(latestBytes, []byte("SQLite format 3")) {
		t.Errorf("the database appears in clear text in the backup")
	}
	if bytes.Contains(latestBytes, tinyPNG()) {
		t.Errorf("a media file appears in clear text in the backup")
	}
	if bytes.Contains(latestBytes, []byte(password)) {
		t.Errorf("the password appears in the backup")
	}

	// AES-256 decryption (WinZip AE-2) with the right password.
	entries := decryptBackupEntries(t, backupPath, password)
	dbBytes, ok := entries["data.db"]
	if !ok || !bytes.HasPrefix(dbBytes, []byte("SQLite format 3\x00")) {
		t.Fatalf("data.db missing or not SQLite after decryption (keys: %v)", keysOfBytes(entries))
	}
	if !bytes.Contains(dbBytes, []byte("Backed-up memory")) {
		t.Errorf("the database content is not in the snapshot")
	}
	if _, ok := entries["manifest.json"]; !ok {
		t.Errorf("manifest.json missing from the backup")
	}
	foundMedia := false
	for name, content := range entries {
		if strings.HasPrefix(name, "media/") && bytes.Equal(content, tinyPNG()) {
			foundMedia = true
		}
		if strings.Contains(name, "archive") || strings.HasPrefix(name, "backups/") {
			t.Errorf("forbidden entry in the backup: %s", name)
		}
	}
	if !foundMedia {
		t.Errorf("raw media missing from the backup (keys: %v)", keysOfBytes(entries))
	}
	var manifest map[string]any
	if err := json.Unmarshal(entries["manifest.json"], &manifest); err != nil || manifest["format"] != "temporal-capsule-backup-v1" {
		t.Errorf("unexpected manifest: %v (%v)", manifest, err)
	}
	if strings.Contains(string(entries["manifest.json"]), password) {
		t.Errorf("password present in the manifest")
	}

	// Wrong password: decryption fails.
	zr, err := yzip.OpenReader(backupPath)
	if err != nil {
		t.Fatalf("reopening: %v", err)
	}
	zf := zr.File[0]
	zf.SetPassword("wrong-password")
	rc, err := zf.Open()
	if err == nil {
		_, err = io.ReadAll(rc)
		_ = rc.Close()
	}
	_ = zr.Close()
	if err == nil {
		t.Errorf("decryption with a wrong password should have failed")
	}

	// The password never appears in the logs.
	if e.logs.Contains(password) {
		t.Errorf("password present in the logs")
	}

	// The sealed archive is not included in backups: seal, then verify.
	_ = photo
	if resp, _ := e.setReady(alice, true); resp.StatusCode != 200 {
		t.Fatal("ready Alice")
	}
	if resp, _ := e.setReady(bob, true); resp.StatusCode != 200 {
		t.Fatal("ready Bob")
	}
	payload, _ := e.seal(alice)
	resp, data = e.do(alice, http.MethodPost, e.api("/backups"), nil, "", nil)
	if resp.StatusCode != 200 {
		t.Fatalf("POST backups after sealing: %d %s", resp.StatusCode, data)
	}
	var info2 struct {
		Filename string `json:"filename"`
	}
	_ = json.Unmarshal(data, &info2)
	entries = decryptBackupEntries(t, filepath.Join(bdir, info2.Filename), password)
	for name := range entries {
		if strings.Contains(name, "archive") || strings.Contains(name, "capsule-december") {
			t.Errorf("sealed archive included in the backup: %s", name)
		}
		if strings.Contains(name, payload.Opening.Token) {
			t.Errorf("opening folder included in the backup: %s", name)
		}
	}
}

func keysOfBytes(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func TestBackupsNotConfigured(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	resp, data := e.do(alice, http.MethodPost, e.api("/backups"), nil, "", nil)
	expectErr(t, resp, data, 503, "backup_not_configured")
	resp, data = e.do(alice, http.MethodGet, e.api("/backups/latest"), nil, "", nil)
	expectErr(t, resp, data, 503, "backup_not_configured")
	resp, data = e.do(e.client(), http.MethodPost, e.api("/backups"), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")

	if files := backupFiles(t, e.dir); len(files) != 0 {
		t.Errorf("backups created without a password: %v", files)
	}
	if e.logs.Contains("backup") {
		t.Errorf("unexpected backup log without a password:\n%s", e.logs.String())
	}
}
