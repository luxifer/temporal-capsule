package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	yzip "github.com/yeka/zip"
)

// syncBuffer is a concurrency-safe log buffer.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func fakeSnapshot(t *testing.T, data []byte) func(ctx context.Context, dst string) error {
	t.Helper()
	return func(ctx context.Context, dst string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return os.WriteFile(dst, data, 0o600)
	}
}

// winzipAESStrength reads the WinZip AES extra field (0x9901): strength byte (1=AES-128, 2=AES-192, 3=AES-256).
func winzipAESStrength(extra []byte) (byte, bool) {
	for len(extra) >= 4 {
		id := int(extra[0]) | int(extra[1])<<8
		size := int(extra[2]) | int(extra[3])<<8
		if len(extra) < 4+size {
			return 0, false
		}
		if id == 0x9901 && size >= 7 {
			// version(2) + vendor "AE"(2) + strength(1) + method(2)
			return extra[4+4], true
		}
		extra = extra[4+size:]
	}
	return 0, false
}

func readEncrypted(t *testing.T, path, password string) map[string][]byte {
	t.Helper()
	zr, err := yzip.OpenReader(path)
	if err != nil {
		t.Fatalf("OpenReader: %v", err)
	}
	defer zr.Close()
	out := map[string][]byte{}
	for _, f := range zr.File {
		if !f.IsEncrypted() {
			t.Errorf("unencrypted entry: %s", f.Name)
		}
		if strength, ok := winzipAESStrength(f.Extra); !ok || strength != 3 {
			t.Errorf("entry %s: WinZip AES encryption %d (AES-256 = 3 expected, ok=%v)", f.Name, strength, ok)
		}
		f.SetPassword(password)
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("encrypted open %s: %v", f.Name, err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("reading %s: %v", f.Name, err)
		}
		out[f.Name] = b
	}
	return out
}

func TestBackupCreateEncryptedContentsAndLatest(t *testing.T) {
	const password = "s3cret-pass!-with-spaces & accents"
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "media"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "media", "entry1-abc.bin"), []byte("raw media 1"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "media", "entry2-def.bin"), []byte("raw media 2"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "media", ".tmp-in-progress"), []byte("temporary"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "media", "ignore.txt"), []byte("x"), 0o644)
	// Directories that must never be included in the backup.
	_ = os.MkdirAll(filepath.Join(dir, "archive"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "archive", "capsule-december-2027.zip"), []byte("sealed archive"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "backups"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "backups", "backup-19990101-000000.zip"), []byte("old"), 0o600)
	// A hidden temporary media file is not included in the ZIP, but ignore.txt is
	// (media are stored as <id>-<rand>.bin; the manager includes every non-hidden file).

	snapshotData := []byte("SQLite format 3\x00database-content")
	m := New(dir, password, fakeSnapshot(t, snapshotData), nil)
	fixed := time.Date(2027, 3, 15, 10, 20, 30, 987654321, time.UTC)
	m.now = func() time.Time { return fixed }

	if !m.Enabled() {
		t.Fatal("Enabled() = false with password")
	}
	info, err := m.Create(context.Background())
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if info.Filename != "backup-20270315-102030.zip" {
		t.Errorf("filename = %q", info.Filename)
	}
	if info.CreatedAt != "2027-03-15T10:20:30Z" {
		t.Errorf("createdAt = %q", info.CreatedAt)
	}
	if info.SizeBytes <= 0 {
		t.Errorf("sizeBytes = %d", info.SizeBytes)
	}
	path := filepath.Join(dir, "backups", info.Filename)
	st, err := os.Stat(path)
	if err != nil || st.Size() != info.SizeBytes {
		t.Fatalf("backup file: %v (size %d vs %d)", err, st.Size(), info.SizeBytes)
	}

	raw, _ := os.ReadFile(path)
	if bytes.Contains(raw, []byte("SQLite format 3")) {
		t.Errorf("database appears in plaintext in the ZIP")
	}
	if bytes.Contains(raw, []byte("raw media 1")) {
		t.Errorf("media appears in plaintext in the ZIP")
	}
	if bytes.Contains(raw, []byte(password)) {
		t.Errorf("password appears in the ZIP")
	}
	if !bytes.HasPrefix(raw, []byte("PK\x03\x04")) {
		t.Errorf("file is not a ZIP")
	}

	entries := readEncrypted(t, path, password)
	if !bytes.Equal(entries["data.db"], snapshotData) {
		t.Errorf("unexpected decrypted data.db: %q", entries["data.db"])
	}
	if !bytes.Equal(entries["media/entry1-abc.bin"], []byte("raw media 1")) || !bytes.Equal(entries["media/entry2-def.bin"], []byte("raw media 2")) {
		t.Errorf("media missing or altered: %v", keysOf(entries))
	}
	if _, has := entries["media/.tmp-in-progress"]; has {
		t.Errorf("hidden temporary file included in backup")
	}
	for name := range entries {
		if strings.Contains(name, "archive") || strings.Contains(name, "backup-1999") {
			t.Errorf("forbidden entry in backup: %s", name)
		}
	}
	var manifest struct {
		Format     string   `json:"format"`
		CreatedAt  string   `json:"createdAt"`
		Encryption string   `json:"encryption"`
		Contents   []string `json:"contents"`
		Excludes   []string `json:"excludes"`
		Note       string   `json:"note"`
	}
	if err := json.Unmarshal(entries["manifest.json"], &manifest); err != nil {
		t.Fatalf("invalid manifest.json: %v", err)
	}
	if manifest.Format != FormatName || manifest.CreatedAt != "2027-03-15T10:20:30Z" ||
		manifest.Encryption != "AES-256 (WinZip AE-2, 7-Zip compatible)" ||
		len(manifest.Contents) == 0 || len(manifest.Excludes) == 0 ||
		manifest.Note != "The database is a consistent snapshot (VACUUM INTO). Media files are the raw uploaded files." {
		t.Errorf("unexpected manifest: %+v", manifest)
	}
	if strings.Contains(string(entries["manifest.json"]), password) {
		t.Errorf("password in manifest")
	}

	// No leftover temporary files.
	res, _ := os.ReadDir(filepath.Join(dir, "backups"))
	for _, e := range res {
		if strings.HasPrefix(e.Name(), ".") {
			t.Errorf("leftover temporary file: %s", e.Name())
		}
	}

	// Latest returns the most recent backup.
	linfo, lpath, err := m.Latest()
	if err != nil {
		t.Fatalf("Latest: %v", err)
	}
	if linfo.Filename != info.Filename || lpath != path || linfo.SizeBytes != info.SizeBytes {
		t.Errorf("Latest = %+v %q, expected %+v %q", linfo, lpath, info, path)
	}
	if linfo.CreatedAt == "" {
		t.Errorf("Latest CreatedAt empty")
	}
	if _, err := time.Parse(time.RFC3339, linfo.CreatedAt); err != nil {
		t.Errorf("Latest CreatedAt not RFC3339: %q", linfo.CreatedAt)
	}

	// Wrong password -> failure.
	zr, err := yzip.OpenReader(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	f := zr.File[0]
	f.SetPassword("wrong")
	rc, err := f.Open()
	if err == nil {
		_, err = io.ReadAll(rc)
		_ = rc.Close()
	}
	_ = zr.Close()
	if err == nil {
		t.Errorf("decryption with wrong password accepted")
	}
}

func TestBackupRotationKeepsSevenNewest(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "backups"), 0o755)
	// 3 old fake backups.
	for _, name := range []string{"backup-20200101-000001.zip", "backup-20200102-000002.zip", "backup-20200103-000003.zip"} {
		_ = os.WriteFile(filepath.Join(dir, "backups", name), []byte("old"), 0o600)
	}
	m := New(dir, "pw", fakeSnapshot(t, []byte("db")), nil)
	base := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 9; i++ {
		ts := base.Add(time.Duration(i) * time.Minute)
		m.now = func() time.Time { return ts }
		if _, err := m.Create(context.Background()); err != nil {
			t.Fatalf("Create %d: %v", i, err)
		}
		res, _ := os.ReadDir(filepath.Join(dir, "backups"))
		var names []string
		for _, e := range res {
			if strings.HasPrefix(e.Name(), "backup-") && strings.HasSuffix(e.Name(), ".zip") {
				names = append(names, e.Name())
			}
		}
		if len(names) > Keep {
			t.Fatalf("after %d creations: %d backups (max %d)", i+1, len(names), Keep)
		}
	}
	res, _ := os.ReadDir(filepath.Join(dir, "backups"))
	var names []string
	for _, e := range res {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	// 12 backups in total (3 fake + 9 real): the 7 most recent are 000200..000800.
	want := []string{
		"backup-20270101-000200.zip", "backup-20270101-000300.zip", "backup-20270101-000400.zip",
		"backup-20270101-000500.zip", "backup-20270101-000600.zip", "backup-20270101-000700.zip",
		"backup-20270101-000800.zip",
	}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Errorf("rotation: %v\nexpected: %v", names, want)
	}
	// All retained backups are decryptable.
	for _, n := range names {
		entries := readEncrypted(t, filepath.Join(dir, "backups", n), "pw")
		if !bytes.Equal(entries["data.db"], []byte("db")) {
			t.Errorf("%s: unexpected data.db", n)
		}
	}
}

func TestBackupMayHaveNoMediaDir(t *testing.T) {
	dir := t.TempDir()
	m := New(dir, "pw", fakeSnapshot(t, []byte("db")), nil)
	if _, err := m.Create(context.Background()); err != nil {
		t.Fatalf("Create without media directory: %v", err)
	}
	info, _, err := m.Latest()
	if err != nil {
		t.Fatalf("Latest: %v", err)
	}
	entries := readEncrypted(t, filepath.Join(dir, "backups", info.Filename), "pw")
	if len(entries) != 2 {
		t.Errorf("backup without media: %d entries (manifest + data.db expected)", len(entries))
	}
}

func TestBackupSnapshotFailureLeavesNothing(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "backups"), 0o755)
	failing := func(ctx context.Context, dst string) error { return errors.New("simulated failure") }
	var logBuf syncBuffer
	m := New(dir, "pw", failing, log.New(&logBuf, "", 0))
	if _, err := m.Create(context.Background()); err == nil {
		t.Fatal("Create should have failed")
	}
	res, _ := os.ReadDir(filepath.Join(dir, "backups"))
	for _, e := range res {
		t.Errorf("leftover file after failure: %s", e.Name())
	}
	if _, _, err := m.Latest(); !errors.Is(err, ErrNoBackup) {
		t.Errorf("Latest empty: err = %v (ErrNoBackup expected)", err)
	}
	// The failure log must not contain the password.
	m.now = time.Now
	m.runOnce(context.Background())
	if !strings.Contains(logBuf.String(), "Encrypted backup failed") {
		t.Errorf("failure not logged: %q", logBuf.String())
	}
	if strings.Contains(logBuf.String(), "pw") && strings.Contains(logBuf.String(), "password") {
		t.Errorf("password in logs: %q", logBuf.String())
	}
}

func TestBackupNotConfigured(t *testing.T) {
	dir := t.TempDir()
	called := false
	m := New(dir, "", func(ctx context.Context, dst string) error { called = true; return nil }, nil)
	if m.Enabled() {
		t.Error("Enabled() = true without password")
	}
	if _, err := m.Create(context.Background()); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("Create without password: %v", err)
	}
	if _, _, err := m.Latest(); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("Latest without password: %v", err)
	}
	if called {
		t.Error("snapshot called without password")
	}
	m.Run(context.Background()) // must do nothing
	if _, err := os.Stat(filepath.Join(dir, "backups")); !os.IsNotExist(err) {
		t.Errorf("backups directory created without password")
	}
	var nilM *Manager
	if nilM.Enabled() {
		t.Error("nil Manager Enabled()")
	}
	// An unconfigured manager must not crash in Run.
}

func TestBackupRunStartupThenStopsOnCancel(t *testing.T) {
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "media"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "media", "m1.bin"), []byte("media"), 0o644)
	var logBuf syncBuffer
	var mu sync.Mutex
	snapCalls := 0
	snap := func(ctx context.Context, dst string) error {
		mu.Lock()
		snapCalls++
		mu.Unlock()
		return os.WriteFile(dst, []byte("SQLite format 3\x00"+time.Now().Format(time.RFC3339Nano)), 0o600)
	}
	const password = "UltraSecretPassword-42"
	m := New(dir, password, snap, log.New(&logBuf, "", 0))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		m.Run(ctx)
		close(done)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for {
		res, _ := os.ReadDir(filepath.Join(dir, "backups"))
		found := false
		for _, e := range res {
			if regexp.MustCompile(`^backup-\d{8}-\d{6}\.zip$`).MatchString(e.Name()) {
				found = true
			}
		}
		if found {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no automatic backup at startup")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run does not stop after context cancellation")
	}
	if !strings.Contains(logBuf.String(), "Encrypted backup created: backups/backup-") {
		t.Errorf("creation log missing: %q", logBuf.String())
	}
	if strings.Contains(logBuf.String(), password) {
		t.Errorf("password present in logs")
	}
	mu.Lock()
	calls := snapCalls
	mu.Unlock()
	if calls != 1 {
		t.Errorf("snapshot called %d times, expected 1 (startup only)", calls)
	}
	if Interval != 24*time.Hour {
		t.Errorf("Interval = %v, expected 24 h", Interval)
	}
	if Keep != 7 {
		t.Errorf("Keep = %d, expected 7", Keep)
	}
}

func keysOf(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
