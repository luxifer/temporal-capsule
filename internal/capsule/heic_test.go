package capsule

import (
	"bytes"
	"image/jpeg"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/media"
)

// --- HEIC/HEIF helpers ---

func requireFFmpeg(t *testing.T) {
	t.Helper()
	if media.Detect().FFmpeg == "" {
		t.Skip("ffmpeg missing: test skipped")
	}
}

func requireHEICConversion(t *testing.T) {
	t.Helper()
	tools := media.Detect()
	if tools.FFmpeg == "" || tools.HeifDec == "" {
		t.Skip("ffmpeg or libheif heif-dec missing: HEIC conversion tests skipped")
	}
}

func jpegDimensions(t *testing.T, data []byte) (int, int) {
	t.Helper()
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decoding JPEG: %v (%d bytes)", err, len(data))
	}
	b := img.Bounds()
	return b.Dx(), b.Dy()
}

func heicFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatalf("reading fixture %s: %v", name, err)
	}
	return b
}

// corruptHEIC passes MatchesMagic (valid ftyp/heic header) but is not decodable,
// so ffmpeg fails during conversion.
func corruptHEIC() []byte {
	b := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 'm', 'i', 'f', '1', 'h', 'e', 'i', 'c'}
	return append(b, bytes.Repeat([]byte{0x00}, 32)...)
}

func assertJPEGBytes(t *testing.T, data []byte, context string) {
	t.Helper()
	if len(data) == 0 || !bytes.HasPrefix(data, []byte{0xFF, 0xD8, 0xFF}) {
		t.Errorf("%s: expected JPEG bytes (FF D8 FF), got %d bytes", context, len(data))
	}
}

func assertNoTempMediaFiles(t *testing.T, e *testEnv) {
	t.Helper()
	dir := filepath.Join(e.dir, "media")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("reading media dir: %v", err)
	}
	for _, en := range entries {
		if strings.HasPrefix(en.Name(), ".") {
			t.Errorf("temporary file left in media dir: %s", en.Name())
		}
	}
}

func countEntries(t *testing.T, e *testEnv) int {
	t.Helper()
	var n int
	if err := e.app.db().NewQuery(`SELECT COUNT(*) FROM entries`).Row(&n); err != nil {
		t.Fatalf("counting entries: %v", err)
	}
	return n
}

type storedPhotoRow struct {
	MediaFile   string `db:"media_file"`
	MediaMime   string `db:"media_mime"`
	MediaSize   int64  `db:"media_size"`
	CreatedAt   string `db:"created_at"`
	CreatedAtNS int64  `db:"created_at_ns"`
	UpdatedAt   string `db:"updated_at"`
	Body        string `db:"body"`
}

func storedPhoto(t *testing.T, e *testEnv, id string) storedPhotoRow {
	t.Helper()
	var row storedPhotoRow
	err := e.app.db().NewQuery(`SELECT media_file, media_mime, media_size, created_at, created_at_ns, updated_at, body
		FROM entries WHERE id = {:id}`).Bind(dbx.Params{"id": id}).One(&row)
	if err != nil {
		t.Fatalf("reading entry %s: %v", id, err)
	}
	return row
}

func fetchMedia(t *testing.T, e *testEnv, c *http.Client, entryID string) []byte {
	t.Helper()
	resp, data := e.do(c, http.MethodGet, e.api("/media/"+entryID), nil, "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET media %s: status %d, body %s", entryID, resp.StatusCode, data)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "image/jpeg" {
		t.Errorf("GET media %s: Content-Type %q, want image/jpeg", entryID, ct)
	}
	assertJPEGBytes(t, data, "GET /media/"+entryID)
	return data
}

// TestHEICPhotoUploadConvertedToJPEG covers POST with HEIC and HEIF uploads:
// accepted, converted to JPEG on disk, mediaMime image/jpeg, media_size = JPEG
// size, and GET /media serves JPEG with Content-Type image/jpeg.
func TestHEICPhotoUploadConvertedToJPEG(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	cases := []struct {
		name     string
		fixture  string
		mime     string
		filename string
		caption  string
	}{
		{"heic", "photo.heic", "image/heic", "photo.heic", "Converted HEIC photo"},
		{"heif", "photo.heif", "image/heif", "photo.heif", "Converted HEIF photo"},
	}
	for _, tc := range cases {
		resp, data := e.createPhoto(alice, tc.caption, heicFixture(t, tc.fixture), tc.mime, tc.filename)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("%s upload: status %d, body %s", tc.name, resp.StatusCode, data)
		}
		entry := decodeEntry(t, data)
		if entry.Kind != "photo" || entry.MediaMime != "image/jpeg" || entry.Text != tc.caption {
			t.Errorf("%s upload entry: %+v", tc.name, entry)
		}
		if entry.MediaURL != e.api("/media/"+entry.ID) {
			t.Errorf("%s upload mediaUrl = %q", tc.name, entry.MediaURL)
		}

		row := storedPhoto(t, e, entry.ID)
		if row.MediaMime != "image/jpeg" {
			t.Errorf("%s stored media_mime = %q, want image/jpeg", tc.name, row.MediaMime)
		}
		if row.MediaFile == "" || !strings.HasSuffix(row.MediaFile, ".bin") {
			t.Errorf("%s stored media_file = %q, want .bin", tc.name, row.MediaFile)
		}
		disk, err := os.ReadFile(filepath.Join(e.dir, "media", row.MediaFile))
		if err != nil {
			t.Fatalf("%s reading stored file: %v", tc.name, err)
		}
		assertJPEGBytes(t, disk, tc.name+" stored file")
		if int64(len(disk)) != row.MediaSize {
			t.Errorf("%s stored media_size = %d, actual JPEG size = %d", tc.name, row.MediaSize, len(disk))
		}
		served := fetchMedia(t, e, alice, entry.ID)
		if !bytes.Equal(served, disk) || int64(len(served)) != row.MediaSize {
			t.Errorf("%s GET /media bytes/size differ from stored JPEG", tc.name)
		}

		// Timeline exposes the converted MIME type.
		tl := e.timeline(alice)
		found := false
		for _, ent := range tl.Entries {
			if ent["id"] == entry.ID {
				found = true
				if ent["mediaMime"] != "image/jpeg" {
					t.Errorf("%s timeline mediaMime = %v, want image/jpeg", tc.name, ent["mediaMime"])
				}
			}
		}
		if !found {
			t.Errorf("%s: entry %s missing from timeline", tc.name, entry.ID)
		}
	}
	assertNoTempMediaFiles(t, e)
	if n := countEntries(t, e); n != len(cases) {
		t.Errorf("entries = %d, want %d", n, len(cases))
	}
}

// TestHEICPhotoReplacementConverted covers PUT replacing an existing photo with
// a HEIC file: converted to JPEG, old stored file removed, entry updated.
func TestHEICPhotoReplacementConverted(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	resp, data := e.createPhoto(alice, "Initial PNG", tinyPNG(), "image/png", "initial.png")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("initial photo: status %d, body %s", resp.StatusCode, data)
	}
	entry := decodeEntry(t, data)
	if entry.MediaMime != "image/png" {
		t.Fatalf("initial mediaMime = %q, want image/png", entry.MediaMime)
	}
	oldRow := storedPhoto(t, e, entry.ID)
	oldPath := filepath.Join(e.dir, "media", oldRow.MediaFile)

	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+entry.ID), nil,
		[]uploadFile{{field: "media", filename: "replacement.heic", contentType: "image/heic", data: heicFixture(t, "photo.heic")}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT HEIC replacement: status %d, body %s", resp.StatusCode, data)
	}
	updated := decodeEntry(t, data)
	if updated.MediaMime != "image/jpeg" || updated.Text != "Initial PNG" || updated.Kind != "photo" {
		t.Errorf("updated entry: %+v", updated)
	}
	row := storedPhoto(t, e, entry.ID)
	if row.MediaMime != "image/jpeg" {
		t.Errorf("stored media_mime after PUT = %q, want image/jpeg", row.MediaMime)
	}
	if row.MediaFile == oldRow.MediaFile {
		t.Errorf("stored media_file did not change after replacement")
	}
	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Errorf("old media file %s should have been removed (err=%v)", oldRow.MediaFile, err)
	}
	newBytes, err := os.ReadFile(filepath.Join(e.dir, "media", row.MediaFile))
	if err != nil {
		t.Fatalf("reading replacement file: %v", err)
	}
	assertJPEGBytes(t, newBytes, "replacement stored file")
	if int64(len(newBytes)) != row.MediaSize {
		t.Errorf("replacement media_size = %d, actual JPEG size = %d", row.MediaSize, len(newBytes))
	}
	served := fetchMedia(t, e, alice, entry.ID)
	if !bytes.Equal(served, newBytes) {
		t.Errorf("GET /media after replacement differs from stored JPEG")
	}
	assertNoTempMediaFiles(t, e)
}

// TestHEICPhotoCorruptConversionFails covers POST and PUT with a corrupt HEIC
// (valid magic, ffmpeg failure): 422 photo_conversion_failed, no entry created
// or modified, no temp file left in mediaDir.
func TestHEICPhotoCorruptConversionFails(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	// POST corrupt HEIC -> 422, no entry created.
	beforeFiles := e.mediaFiles()
	resp, data := e.createPhoto(alice, "Corrupt", corruptHEIC(), "image/heic", "corrupt.heic")
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("corrupt HEIC POST: status %d, want 422, body %s", resp.StatusCode, data)
	}
	if code := errCode(t, data); code != "photo_conversion_failed" {
		t.Errorf("corrupt HEIC POST: error code %q, want photo_conversion_failed", code)
	}
	if !strings.Contains(string(data), "The HEIC/HEIF photo could not be converted to JPEG.") {
		t.Errorf("corrupt HEIC POST: English message missing: %s", data)
	}
	if n := countEntries(t, e); n != 0 {
		t.Errorf("corrupt HEIC POST created %d entries, want 0", n)
	}
	if got := e.mediaFiles(); len(got) != len(beforeFiles) {
		t.Errorf("corrupt HEIC POST left media files: %v (before %v)", got, beforeFiles)
	}
	assertNoTempMediaFiles(t, e)

	// Create a valid photo, then PUT a corrupt HEIC -> 422, entry untouched.
	resp, data = e.createPhoto(alice, "Keep me", tinyPNG(), "image/png", "keep.png")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("initial photo: status %d, body %s", resp.StatusCode, data)
	}
	entry := decodeEntry(t, data)
	beforeRow := storedPhoto(t, e, entry.ID)
	beforeFiles = e.mediaFiles()

	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+entry.ID), nil,
		[]uploadFile{{field: "media", filename: "corrupt.heic", contentType: "image/heic", data: corruptHEIC()}})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("corrupt HEIC PUT: status %d, want 422, body %s", resp.StatusCode, data)
	}
	if code := errCode(t, data); code != "photo_conversion_failed" {
		t.Errorf("corrupt HEIC PUT: error code %q, want photo_conversion_failed", code)
	}
	if !strings.Contains(string(data), "The HEIC/HEIF photo could not be converted to JPEG.") {
		t.Errorf("corrupt HEIC PUT: English message missing: %s", data)
	}
	afterRow := storedPhoto(t, e, entry.ID)
	if afterRow != beforeRow {
		t.Errorf("corrupt HEIC PUT modified entry: before %+v, after %+v", beforeRow, afterRow)
	}
	if _, err := os.Stat(filepath.Join(e.dir, "media", beforeRow.MediaFile)); err != nil {
		t.Errorf("existing media file missing after failed PUT: %v", err)
	}
	if got := e.mediaFiles(); len(got) != len(beforeFiles) {
		t.Errorf("corrupt HEIC PUT left media files: %v (before %v)", got, beforeFiles)
	}
	assertNoTempMediaFiles(t, e)
	if n := countEntries(t, e); n != 1 {
		t.Errorf("entries after failed PUT = %d, want 1", n)
	}
}

// --- Legacy migration helpers ---

func insertLegacyPhoto(t *testing.T, e *testEnv, id, profileID, body, createdAt string, createdNS int64, updatedAt, mediaFile, mime string, size int64) {
	t.Helper()
	_, err := e.app.db().NewQuery(`INSERT INTO entries
		(id, profile_id, kind, body, timezone, created_at, created_at_ns, updated_at, media_file, media_mime, media_size, duration_ms)
		VALUES ({:id}, {:pid}, 'photo', {:body}, 'Europe/Paris', {:ca}, {:cans}, {:ua}, {:mf}, {:mm}, {:ms}, 0)`).
		Bind(dbx.Params{
			"id": id, "pid": profileID, "body": body, "ca": createdAt, "cans": createdNS,
			"ua": updatedAt, "mf": mediaFile, "mm": mime, "ms": size,
		}).Execute()
	if err != nil {
		t.Fatalf("inserting legacy entry %s: %v", id, err)
	}
}

func writeLegacyMedia(t *testing.T, e *testEnv, name string, data []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(e.dir, "media", name), data, 0o644); err != nil {
		t.Fatalf("writing legacy media %s: %v", name, err)
	}
}

func timelineEntry(t *testing.T, e *testEnv, c *http.Client, id string) map[string]any {
	t.Helper()
	tl := e.timeline(c)
	for _, ent := range tl.Entries {
		if ent["id"] == id {
			return ent
		}
	}
	t.Fatalf("entry %s not found in timeline", id)
	return nil
}

// TestLegacyHEICMigrationOnStartup inserts HEIC and HEIF photo entries with
// media_mime image/heic / image/heif, restarts the app and verifies conversion
// to JPEG in place, DB update, unchanged timestamps, timeline/GET media, log
// emission, and idempotence on the next restart.
func TestLegacyHEICMigrationOnStartup(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")

	heicData := heicFixture(t, "photo.heic")
	heifData := heicFixture(t, "photo.heif")
	writeLegacyMedia(t, e, "legacy-heic.bin", heicData)
	writeLegacyMedia(t, e, "legacy-heif.bin", heifData)

	insertLegacyPhoto(t, e, "legacy-heic", reg.Profile.ID, "Legacy HEIC", "2027-03-01T10:00:00Z", 1000,
		"2027-03-01T10:05:00Z", "legacy-heic.bin", "image/heic", int64(len(heicData)))
	insertLegacyPhoto(t, e, "legacy-heif", reg.Profile.ID, "Legacy HEIF", "2027-03-02T10:00:00Z", 2000,
		"2027-03-02T10:05:00Z", "legacy-heif.bin", "image/heif", int64(len(heifData)))

	e.restart()

	for _, tc := range []struct {
		id      string
		body    string
		created string
		updated string
		file    string
	}{
		{"legacy-heic", "Legacy HEIC", "2027-03-01T10:00:00Z", "2027-03-01T10:05:00Z", "legacy-heic.bin"},
		{"legacy-heif", "Legacy HEIF", "2027-03-02T10:00:00Z", "2027-03-02T10:05:00Z", "legacy-heif.bin"},
	} {
		row := storedPhoto(t, e, tc.id)
		if row.MediaMime != "image/jpeg" {
			t.Errorf("%s: media_mime = %q, want image/jpeg", tc.id, row.MediaMime)
		}
		if row.MediaFile != tc.file {
			t.Errorf("%s: media_file = %q, want %q (same .bin file)", tc.id, row.MediaFile, tc.file)
		}
		if row.Body != tc.body || row.CreatedAt != tc.created || row.UpdatedAt != tc.updated {
			t.Errorf("%s: content/timestamps changed: %+v", tc.id, row)
		}
		disk, err := os.ReadFile(filepath.Join(e.dir, "media", tc.file))
		if err != nil {
			t.Fatalf("%s: reading migrated file: %v", tc.id, err)
		}
		assertJPEGBytes(t, disk, tc.id+" migrated file")
		if int64(len(disk)) != row.MediaSize {
			t.Errorf("%s: media_size = %d, actual JPEG size = %d", tc.id, row.MediaSize, len(disk))
		}
		wantLog := "Converted legacy HEIC photo " + tc.id + " to JPEG (" + strconv.Itoa(len(disk)) + " bytes)"
		if !e.logs.Contains(wantLog) {
			t.Errorf("%s: log line missing: %q", tc.id, wantLog)
		}
		// Timeline still exposes the entry with the converted MIME type, and media is JPEG.
		ent := timelineEntry(t, e, alice, tc.id)
		if ent["mediaMime"] != "image/jpeg" || ent["text"] != tc.body {
			t.Errorf("%s: timeline entry after migration: %v", tc.id, ent)
		}
		served := fetchMedia(t, e, alice, tc.id)
		if !bytes.Equal(served, disk) {
			t.Errorf("%s: GET /media differs from migrated JPEG", tc.id)
		}
	}
	assertNoTempMediaFiles(t, e)

	// Second restart: idempotent, no new conversion and identical files.
	heicAfterFirst, _ := os.ReadFile(filepath.Join(e.dir, "media", "legacy-heic.bin"))
	heifAfterFirst, _ := os.ReadFile(filepath.Join(e.dir, "media", "legacy-heif.bin"))
	logCount := strings.Count(e.logs.String(), "Converted legacy HEIC photo ")
	if logCount != 2 {
		t.Fatalf("conversion log lines after first restart = %d, want 2", logCount)
	}
	e.restart()
	if n := strings.Count(e.logs.String(), "Converted legacy HEIC photo "); n != logCount {
		t.Errorf("second restart re-ran conversion: log lines %d -> %d", logCount, n)
	}
	heicAfterSecond, _ := os.ReadFile(filepath.Join(e.dir, "media", "legacy-heic.bin"))
	heifAfterSecond, _ := os.ReadFile(filepath.Join(e.dir, "media", "legacy-heif.bin"))
	if !bytes.Equal(heicAfterFirst, heicAfterSecond) || !bytes.Equal(heifAfterFirst, heifAfterSecond) {
		t.Errorf("second restart modified already-converted media files")
	}
	if row := storedPhoto(t, e, "legacy-heic"); row.MediaMime != "image/jpeg" || row.UpdatedAt != "2027-03-01T10:05:00Z" {
		t.Errorf("legacy-heic after second restart: %+v", row)
	}
	assertNoTempMediaFiles(t, e)
}

// TestLegacyHEICMigrationOnSealedCapsule verifies the startup migration also
// fixes legacy HEIC media on a sealed capsule (internal format fix, not an edit).
func TestLegacyHEICMigrationOnSealedCapsule(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")

	heicData := heicFixture(t, "photo.heic")
	writeLegacyMedia(t, e, "sealed-legacy.bin", heicData)
	insertLegacyPhoto(t, e, "sealed-legacy", reg.Profile.ID, "Sealed legacy", "2027-04-01T10:00:00Z", 3000,
		"2027-04-01T10:05:00Z", "sealed-legacy.bin", "image/heic", int64(len(heicData)))
	if _, err := e.app.db().NewQuery(`UPDATE capsule_settings SET sealed = 1, sealed_at = '2027-05-01T10:00:00Z' WHERE id = 1`).Execute(); err != nil {
		t.Fatalf("marking capsule sealed: %v", err)
	}

	e.restart()

	row := storedPhoto(t, e, "sealed-legacy")
	if row.MediaMime != "image/jpeg" {
		t.Errorf("sealed legacy: media_mime = %q, want image/jpeg", row.MediaMime)
	}
	if row.Body != "Sealed legacy" || row.CreatedAt != "2027-04-01T10:00:00Z" || row.UpdatedAt != "2027-04-01T10:05:00Z" {
		t.Errorf("sealed legacy: content/timestamps changed: %+v", row)
	}
	disk, err := os.ReadFile(filepath.Join(e.dir, "media", "sealed-legacy.bin"))
	if err != nil {
		t.Fatalf("reading sealed legacy media: %v", err)
	}
	assertJPEGBytes(t, disk, "sealed legacy migrated file")
	if int64(len(disk)) != row.MediaSize {
		t.Errorf("sealed legacy: media_size = %d, actual JPEG size = %d", row.MediaSize, len(disk))
	}
	if !e.logs.Contains("Converted legacy HEIC photo sealed-legacy to JPEG (" + strconv.Itoa(len(disk)) + " bytes)") {
		t.Errorf("sealed legacy: conversion log line missing")
	}
	if !e.logs.Contains("Capsule sealed: 2027-05-01T10:00:00Z") {
		t.Errorf("sealed capsule startup log missing after migration")
	}
	ent := timelineEntry(t, e, alice, "sealed-legacy")
	if ent["mediaMime"] != "image/jpeg" {
		t.Errorf("sealed legacy timeline mediaMime = %v, want image/jpeg", ent["mediaMime"])
	}
	served := fetchMedia(t, e, alice, "sealed-legacy")
	if !bytes.Equal(served, disk) {
		t.Errorf("sealed legacy: GET /media differs from migrated JPEG")
	}
	assertNoTempMediaFiles(t, e)
}

// TestLegacyHEICMigrationFailureKeepsEntry verifies that a missing file or an
// undecodable legacy photo only logs a failure and leaves the entry intact,
// without preventing startup.
func TestLegacyHEICMigrationFailureKeepsEntry(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")

	corrupt := corruptHEIC()
	writeLegacyMedia(t, e, "broken.bin", corrupt)
	insertLegacyPhoto(t, e, "legacy-missing", reg.Profile.ID, "Missing", "2027-06-01T10:00:00Z", 4000,
		"2027-06-01T10:05:00Z", "missing.bin", "image/heic", 12345)
	insertLegacyPhoto(t, e, "legacy-broken", reg.Profile.ID, "Broken", "2027-06-02T10:00:00Z", 5000,
		"2027-06-02T10:05:00Z", "broken.bin", "image/heif", int64(len(corrupt)))

	e.restart()

	// Server started and answers despite failed conversions.
	resp, data := e.do(alice, http.MethodGet, "/healthz", nil, "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz after migration failure: status %d, body %s", resp.StatusCode, data)
	}
	for _, tc := range []struct {
		id      string
		mime    string
		file    string
		size    int64
		created string
		updated string
	}{
		{"legacy-missing", "image/heic", "missing.bin", 12345, "2027-06-01T10:00:00Z", "2027-06-01T10:05:00Z"},
		{"legacy-broken", "image/heif", "broken.bin", int64(len(corrupt)), "2027-06-02T10:00:00Z", "2027-06-02T10:05:00Z"},
	} {
		row := storedPhoto(t, e, tc.id)
		if row.MediaMime != tc.mime || row.MediaFile != tc.file || row.MediaSize != tc.size {
			t.Errorf("%s: entry modified by failed migration: %+v", tc.id, row)
		}
		if row.CreatedAt != tc.created || row.UpdatedAt != tc.updated {
			t.Errorf("%s: timestamps changed: %+v", tc.id, row)
		}
		if !e.logs.Contains("Legacy HEIC photo " + tc.id + " conversion failed: ") {
			t.Errorf("%s: failure log line missing", tc.id)
		}
	}
	disk, err := os.ReadFile(filepath.Join(e.dir, "media", "broken.bin"))
	if err != nil {
		t.Fatalf("broken legacy file should remain: %v", err)
	}
	if !bytes.Equal(disk, corrupt) {
		t.Errorf("broken legacy file was modified by failed migration")
	}
	if _, err := os.Stat(filepath.Join(e.dir, "media", "missing.bin")); !os.IsNotExist(err) {
		t.Errorf("missing legacy file should still be absent (err=%v)", err)
	}
	if n := countEntries(t, e); n != 2 {
		t.Errorf("entries after failed migration = %d, want 2", n)
	}
	assertNoTempMediaFiles(t, e)
}

// TestHEICGridPhotoUploadFullFrame is the regression test for tiled HEIC
// (iPhone grids): the full 1024x768 frame must be decoded via libheif heif-dec,
// not the single 512x512 tile that ffmpeg alone produced.
func TestHEICGridPhotoUploadFullFrame(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")

	resp, data := e.createPhoto(alice, "Grid photo", heicFixture(t, "photo-grid.heic"), "image/heic", "photo-grid.heic")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("grid HEIC upload: status %d, body %s", resp.StatusCode, data)
	}
	entry := decodeEntry(t, data)
	if entry.Kind != "photo" || entry.MediaMime != "image/jpeg" {
		t.Errorf("grid HEIC entry: %+v", entry)
	}
	row := storedPhoto(t, e, entry.ID)
	if row.MediaMime != "image/jpeg" {
		t.Errorf("grid HEIC stored media_mime = %q, want image/jpeg", row.MediaMime)
	}
	disk, err := os.ReadFile(filepath.Join(e.dir, "media", row.MediaFile))
	if err != nil {
		t.Fatalf("reading stored grid JPEG: %v", err)
	}
	assertJPEGBytes(t, disk, "grid HEIC stored file")
	if w, h := jpegDimensions(t, disk); w != 1024 || h != 768 {
		t.Errorf("grid HEIC stored JPEG dimensions = %dx%d, want 1024x768 (tiled frame, not 512x512)", w, h)
	}
	if int64(len(disk)) != row.MediaSize {
		t.Errorf("grid HEIC media_size = %d, actual JPEG size = %d", row.MediaSize, len(disk))
	}
	served := fetchMedia(t, e, alice, entry.ID)
	if w, h := jpegDimensions(t, served); w != 1024 || h != 768 {
		t.Errorf("GET /media grid JPEG dimensions = %dx%d, want 1024x768", w, h)
	}
	if !bytes.Equal(served, disk) {
		t.Errorf("GET /media grid JPEG differs from stored file")
	}
	tl := e.timeline(alice)
	ent := timelineEntry(t, e, alice, entry.ID)
	if ent["mediaMime"] != "image/jpeg" {
		t.Errorf("grid HEIC timeline mediaMime = %v, want image/jpeg", ent["mediaMime"])
	}
	if len(tl.Entries) != 1 {
		t.Errorf("grid HEIC timeline entries = %d, want 1", len(tl.Entries))
	}
	assertNoTempMediaFiles(t, e)
}

// TestLegacyHEICGridMigrationFullFrame verifies the startup migration decodes
// a stored tiled HEIC (photo-grid.heic) to the full 1024x768 JPEG frame.
func TestLegacyHEICGridMigrationFullFrame(t *testing.T) {
	requireHEICConversion(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "Europe/Paris")

	gridData := heicFixture(t, "photo-grid.heic")
	writeLegacyMedia(t, e, "legacy-grid.bin", gridData)
	insertLegacyPhoto(t, e, "legacy-grid", reg.Profile.ID, "Legacy grid", "2027-07-01T10:00:00Z", 6000,
		"2027-07-01T10:05:00Z", "legacy-grid.bin", "image/heic", int64(len(gridData)))

	e.restart()

	row := storedPhoto(t, e, "legacy-grid")
	if row.MediaMime != "image/jpeg" {
		t.Errorf("legacy grid: media_mime = %q, want image/jpeg", row.MediaMime)
	}
	if row.MediaFile != "legacy-grid.bin" {
		t.Errorf("legacy grid: media_file = %q, want legacy-grid.bin", row.MediaFile)
	}
	if row.Body != "Legacy grid" || row.CreatedAt != "2027-07-01T10:00:00Z" || row.UpdatedAt != "2027-07-01T10:05:00Z" {
		t.Errorf("legacy grid: content/timestamps changed: %+v", row)
	}
	disk, err := os.ReadFile(filepath.Join(e.dir, "media", "legacy-grid.bin"))
	if err != nil {
		t.Fatalf("reading migrated grid file: %v", err)
	}
	assertJPEGBytes(t, disk, "legacy grid migrated file")
	if w, h := jpegDimensions(t, disk); w != 1024 || h != 768 {
		t.Errorf("legacy grid migrated JPEG dimensions = %dx%d, want 1024x768", w, h)
	}
	if int64(len(disk)) != row.MediaSize {
		t.Errorf("legacy grid: media_size = %d, actual JPEG size = %d", row.MediaSize, len(disk))
	}
	if !e.logs.Contains("Converted legacy HEIC photo legacy-grid to JPEG (" + strconv.Itoa(len(disk)) + " bytes)") {
		t.Errorf("legacy grid: conversion log line missing")
	}
	ent := timelineEntry(t, e, alice, "legacy-grid")
	if ent["mediaMime"] != "image/jpeg" {
		t.Errorf("legacy grid timeline mediaMime = %v, want image/jpeg", ent["mediaMime"])
	}
	served := fetchMedia(t, e, alice, "legacy-grid")
	if w, h := jpegDimensions(t, served); w != 1024 || h != 768 {
		t.Errorf("legacy grid GET /media dimensions = %dx%d, want 1024x768", w, h)
	}
	if !bytes.Equal(served, disk) {
		t.Errorf("legacy grid GET /media differs from migrated JPEG")
	}
	assertNoTempMediaFiles(t, e)
}

// TestHEICUploadWithoutHeifDecFails proves there is no silent fallback to
// ffmpeg when libheif heif-dec is missing: the upload fails with 422
// photo_conversion_failed and leaves no entry or temporary file.
func TestHEICUploadWithoutHeifDecFails(t *testing.T) {
	requireFFmpeg(t)
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "UTC")
	// Simulate a host without heif-dec: ffmpeg is still available.
	e.app.tools.HeifDec = ""

	beforeFiles := e.mediaFiles()
	resp, data := e.createPhoto(alice, "No heif-dec", heicFixture(t, "photo-grid.heic"), "image/heic", "photo-grid.heic")
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("HEIC without heif-dec: status %d, want 422, body %s", resp.StatusCode, data)
	}
	if code := errCode(t, data); code != "photo_conversion_failed" {
		t.Errorf("HEIC without heif-dec: error code %q, want photo_conversion_failed", code)
	}
	if !strings.Contains(string(data), "The HEIC/HEIF photo could not be converted to JPEG.") {
		t.Errorf("HEIC without heif-dec: exact English message missing: %s", data)
	}
	if n := countEntries(t, e); n != 0 {
		t.Errorf("HEIC without heif-dec created %d entries, want 0", n)
	}
	if got := e.mediaFiles(); len(got) != len(beforeFiles) {
		t.Errorf("HEIC without heif-dec left media files: %v (before %v)", got, beforeFiles)
	}
	assertNoTempMediaFiles(t, e)
}
