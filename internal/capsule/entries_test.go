package capsule

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

func expectErr(t *testing.T, resp *http.Response, data []byte, wantStatus int, wantCode string) {
	t.Helper()
	if resp.StatusCode != wantStatus {
		t.Errorf("status %d (want %d), body %s", resp.StatusCode, wantStatus, data)
		return
	}
	if wantCode != "" {
		if got := errCode(t, data); got != wantCode {
			t.Errorf("error code %q (want %q), body %s", got, wantCode, data)
		}
	}
	xRobotsOK(t, resp)
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("API error Cache-Control = %q, want no-store", cc)
	}
}

func (e *testEnv) mediaFiles() []string {
	e.t.Helper()
	entries, err := os.ReadDir(filepath.Join(e.dir, "media"))
	if err != nil {
		e.t.Fatalf("read media: %v", err)
	}
	var out []string
	for _, en := range entries {
		if !en.IsDir() && !strings.HasPrefix(en.Name(), ".") {
			out = append(out, en.Name())
		}
	}
	sort.Strings(out)
	return out
}

// TestTimelineRedactionStrict verifies strict server-side redaction:
// for the other profile, only id, kind, createdAt, timezone, author and redacted are returned.
func TestTimelineRedactionStrict(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	bob := e.client()
	regA := e.register(alice, "Alice", "Europe/Paris")
	regB := e.register(bob, "Bob", "America/Mexico_City")

	// Alice: text, photo, audio.
	resp, data := e.createText(alice, map[string]string{
		"text":      "Alice's secret - confidential text",
		"createdAt": "2027-03-01T12:00:00Z",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice text: %d %s", resp.StatusCode, data)
	}
	textEntry := decodeEntry(t, data)

	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind":      "photo",
		"text":      "Alice's very secret photo caption",
		"createdAt": "2027-03-02T08:00:00-06:00",
	}, []uploadFile{{field: "media", filename: "photo.png", contentType: "image/png", data: tinyPNG()}})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice photo: %d %s", resp.StatusCode, data)
	}
	photoEntry := decodeEntry(t, data)

	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind":       "audio",
		"text":       "Alice's very secret audio caption",
		"createdAt":  "2027-03-01T12:00:00Z",
		"durationMs": "1000",
	}, []uploadFile{{field: "media", filename: "note.wav", contentType: "audio/wav", data: makeWAV(1000)}})
	if resp.StatusCode != 201 {
		t.Fatalf("Alice audio: %d %s", resp.StatusCode, data)
	}
	audioEntry := decodeEntry(t, data)

	// Bob: text.
	resp, data = e.createText(bob, map[string]string{
		"text":      "Bob's secret not to be shown to Alice",
		"createdAt": "2027-02-01T00:00:00Z",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("Bob text: %d %s", resp.StatusCode, data)
	}
	bobEntry := decodeEntry(t, data)

	// --- Bob's view: Alice's 3 entries are strictly redacted. ---
	resp, rawBob := e.doJSON(bob, http.MethodGet, e.api("/timeline"), nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("Bob timeline: %d %s", resp.StatusCode, rawBob)
	}
	xRobotsOK(t, resp)
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("timeline Cache-Control = %q", cc)
	}
	var tlB timelineRaw
	if err := json.Unmarshal(rawBob, &tlB); err != nil {
		t.Fatalf("Bob timeline JSON: %v", err)
	}
	if len(tlB.Entries) != 4 {
		t.Fatalf("Bob timeline: %d entries, want 4", len(tlB.Entries))
	}
	if tlB.Profile["id"] != regB.Profile.ID || tlB.Profile["name"] != "Bob" || tlB.Profile["timezone"] != "America/Mexico_City" {
		t.Errorf("Bob timeline profile: %v", tlB.Profile)
	}

	// No Alice content in the raw response.
	for _, forbidden := range []string{
		"Alice's secret", "very secret photo caption", "very secret audio caption", "confidential text",
		"mediaUrl", "mediaMime", "durationMs", "/media/", "image/png", "audio/wav",
	} {
		if strings.Contains(string(rawBob), forbidden) {
			t.Errorf("leak in Bob's timeline: %q present in %s", forbidden, rawBob)
		}
	}
	// updatedAt only appears for Bob's own entry (1 occurrence), never for Alice's.
	if n := strings.Count(string(rawBob), `"updatedAt"`); n != 1 {
		t.Errorf("updatedAt present %d times in Bob's timeline (exactly 1 occurrence expected, for his own entry): %s", n, rawBob)
	}

	redactedCount := 0
	for _, ent := range tlB.Entries {
		id := ent["id"].(string)
		if id == bobEntry.ID {
			// Full personal entry.
			if !sameKeySet(ent, "id", "kind", "text", "createdAt", "updatedAt", "timezone", "author", "redacted") {
				t.Errorf("Bob's personal entry: unexpected fields %v", keysOf(ent))
			}
			if ent["text"] != "Bob's secret not to be shown to Alice" || ent["redacted"] != false || ent["kind"] != "text" {
				t.Errorf("incorrect Bob personal entry: %v", ent)
			}
			if _, has := ent["mediaUrl"]; has {
				t.Errorf("mediaUrl present on a text entry: %v", ent)
			}
			continue
		}
		redactedCount++
		if !sameKeySet(ent, "id", "kind", "createdAt", "timezone", "author", "redacted") {
			t.Errorf("redacted entry %s: fields %v (exactly id, kind, createdAt, timezone, author, redacted expected)", id, keysOf(ent))
		}
		if ent["redacted"] != true {
			t.Errorf("redacted entry %s: redacted != true", id)
		}
		author, ok := ent["author"].(map[string]any)
		if !ok || !sameKeySet(author, "id", "name") || author["id"] != regA.Profile.ID || author["name"] != "Alice" {
			t.Errorf("unexpected redacted author %s: %v", id, ent["author"])
		}
		if ent["timezone"] != "Europe/Paris" {
			t.Errorf("redacted timezone %s: %v", id, ent["timezone"])
		}
	}
	if redactedCount != 3 {
		t.Errorf("Alice's 3 entries should have been redacted, got %d", redactedCount)
	}

	// UTC chronological order (tie: ascending id).
	var expectedOrder []string
	expectedOrder = append(expectedOrder, bobEntry.ID) // 2027-02-01
	if textEntry.ID < audioEntry.ID {
		expectedOrder = append(expectedOrder, textEntry.ID, audioEntry.ID)
	} else {
		expectedOrder = append(expectedOrder, audioEntry.ID, textEntry.ID)
	}
	expectedOrder = append(expectedOrder, photoEntry.ID) // 2027-03-02T14:00:00Z
	gotOrder := make([]string, len(tlB.Entries))
	for i, ent := range tlB.Entries {
		gotOrder[i] = ent["id"].(string)
	}
	for i := range expectedOrder {
		if gotOrder[i] != expectedOrder[i] {
			t.Errorf("Bob chronological order: %v, want %v", gotOrder, expectedOrder)
			break
		}
	}
	if photoEntry.CreatedAt != "2027-03-02T14:00:00Z" {
		t.Errorf("photo createdAt with offset must be normalized to UTC: %q", photoEntry.CreatedAt)
	}

	// --- Alice's view: her entries complete, Bob's redacted. ---
	resp, rawAlice := e.doJSON(alice, http.MethodGet, e.api("/timeline"), nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("Alice timeline: %d %s", resp.StatusCode, rawAlice)
	}
	if strings.Contains(string(rawAlice), "Bob's secret") {
		t.Errorf("Bob's text leaked in Alice's timeline: %s", rawAlice)
	}
	var tlA timelineRaw
	if err := json.Unmarshal(rawAlice, &tlA); err != nil {
		t.Fatalf("Alice timeline JSON: %v", err)
	}
	if len(tlA.Entries) != 4 {
		t.Fatalf("Alice timeline: %d entries", len(tlA.Entries))
	}
	for _, ent := range tlA.Entries {
		id := ent["id"].(string)
		switch id {
		case bobEntry.ID:
			if !sameKeySet(ent, "id", "kind", "createdAt", "timezone", "author", "redacted") {
				t.Errorf("Bob's entry not redacted for Alice: %v", keysOf(ent))
			}
			if ent["redacted"] != true || ent["kind"] != "text" || ent["timezone"] != "America/Mexico_City" {
				t.Errorf("incorrect redacted Bob entry: %v", ent)
			}
			author := ent["author"].(map[string]any)
			if author["name"] != "Bob" || author["id"] != regB.Profile.ID {
				t.Errorf("Bob author: %v", author)
			}
		case textEntry.ID:
			if !sameKeySet(ent, "id", "kind", "text", "createdAt", "updatedAt", "timezone", "author", "redacted") {
				t.Errorf("personal text entry: fields %v", keysOf(ent))
			}
			if ent["text"] != "Alice's secret - confidential text" || ent["redacted"] != false ||
				ent["createdAt"] != "2027-03-01T12:00:00Z" || ent["timezone"] != "Europe/Paris" {
				t.Errorf("incorrect personal text entry: %v", ent)
			}
			author := ent["author"].(map[string]any)
			if author["id"] != regA.Profile.ID || author["name"] != "Alice" {
				t.Errorf("personal entry author: %v", author)
			}
		case photoEntry.ID:
			if !sameKeySet(ent, "id", "kind", "text", "createdAt", "updatedAt", "timezone", "author", "redacted", "mediaUrl", "mediaMime") {
				t.Errorf("personal photo entry: fields %v", keysOf(ent))
			}
			if ent["mediaUrl"] != "/api/capsule/"+e.token()+"/media/"+photoEntry.ID {
				t.Errorf("photo mediaUrl = %v", ent["mediaUrl"])
			}
			if ent["mediaMime"] != "image/png" || ent["text"] != "Alice's very secret photo caption" || ent["redacted"] != false {
				t.Errorf("incorrect personal photo entry: %v", ent)
			}
		case audioEntry.ID:
			if !sameKeySet(ent, "id", "kind", "text", "createdAt", "updatedAt", "timezone", "author", "redacted", "mediaUrl", "mediaMime", "durationMs") {
				t.Errorf("personal audio entry: fields %v", keysOf(ent))
			}
			if ent["mediaUrl"] != "/api/capsule/"+e.token()+"/media/"+audioEntry.ID {
				t.Errorf("audio mediaUrl = %v", ent["mediaUrl"])
			}
			if ent["mediaMime"] != "audio/wav" || ent["durationMs"] != float64(1000) || ent["text"] != "Alice's very secret audio caption" {
				t.Errorf("incorrect personal audio entry: %v", ent)
			}
		default:
			t.Errorf("unexpected entry %s", id)
		}
	}

	// --- Media: each can only read their own. ---
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+photoEntry.ID), nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(data, tinyPNG()) {
		t.Errorf("Alice photo media: status %d, %d bytes", resp.StatusCode, len(data))
	}
	if got := resp.Header.Get("Content-Type"); got != "image/png" {
		t.Errorf("media Content-Type = %q", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("media Cache-Control = %q", got)
	}
	xRobotsOK(t, resp)

	// Bob can never get Alice's media -> 404.
	for _, id := range []string{photoEntry.ID, audioEntry.ID} {
		resp, data = e.do(bob, http.MethodGet, e.api("/media/"+id), nil, "", nil)
		expectErr(t, resp, data, 404, "not_found")
		if bytes.Contains(data, []byte("\x89PNG")) || bytes.Contains(data, []byte("RIFF")) {
			t.Errorf("Alice's media leaked to Bob")
		}
	}
	// Media of a text entry or nonexistent -> 404.
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+textEntry.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(alice, http.MethodGet, e.api("/media/unknown"), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	// Without auth -> 401.
	resp, data = e.do(e.client(), http.MethodGet, e.api("/media/"+photoEntry.ID), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")
	resp, data = e.do(e.client(), http.MethodGet, e.api("/timeline"), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")
	// Wrong capsule token -> 404.
	resp, data = e.do(alice, http.MethodGet, "/api/capsule/wrong/timeline", nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(alice, http.MethodGet, "/api/capsule/wrong/media/"+photoEntry.ID, nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
}

// TestEntriesValidation covers the contract limits and validations (section 3.4).
func TestEntriesValidation(t *testing.T) {
	e := newTestEnv(t, func(m map[string]string) { m["BACKUP_PASSWORD"] = "" })
	alice := e.client()
	e.register(alice, "Alice", "Europe/Paris")
	bob := e.client()
	e.register(bob, "Bob", "UTC")

	// missing / invalid kind.
	resp, data := e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"text": "x"}, nil)
	expectErr(t, resp, data, 422, "invalid_kind")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "video", "text": "x"}, nil)
	expectErr(t, resp, data, 422, "invalid_kind")

	// Text: empty, whitespace, 5001 characters rejected; 5000 accepted.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text"}, nil)
	expectErr(t, resp, data, 422, "text_required")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": "   \n\t "}, nil)
	expectErr(t, resp, data, 422, "text_required")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": strings.Repeat("é", 5001)}, nil)
	expectErr(t, resp, data, 422, "text_too_long")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": strings.Repeat("é", 5000)}, nil)
	if resp.StatusCode != 201 {
		t.Errorf("5000-character text rejected: %d %s", resp.StatusCode, data)
	}
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": "ok", "extra": "ignored"}, nil)
	if resp.StatusCode != 201 {
		t.Errorf("harmless extra field rejected: %d %s", resp.StatusCode, data)
	}

	// Media forbidden for text.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": "with media"},
		[]uploadFile{{field: "media", filename: "p.png", contentType: "image/png", data: tinyPNG()}})
	expectErr(t, resp, data, 422, "unexpected_media")

	// Photo / audio without media.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo", "text": "without photo"}, nil)
	expectErr(t, resp, data, 422, "media_required")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "audio", "text": "without audio"}, nil)
	expectErr(t, resp, data, 422, "media_required")

	// Caption > 1000 characters.
	resp, data = e.createPhoto(alice, strings.Repeat("a", 1001), tinyPNG(), "image/png", "p.png")
	expectErr(t, resp, data, 422, "caption_too_long")

	// Unauthorized MIME type (even with real PNG bytes).
	resp, data = e.createPhoto(alice, "wrong type", tinyPNG(), "text/plain", "p.png")
	expectErr(t, resp, data, 422, "invalid_media_type")
	// Allowed type but inconsistent content.
	resp, data = e.createPhoto(alice, "misleading content", []byte("this is not an image at all"), "image/png", "p.png")
	expectErr(t, resp, data, 422, "invalid_media_content")
	resp, data = e.createAudio(alice, "misleading content", []byte("not a wav at all, really not"), "audio/wav", "a.wav", "")
	expectErr(t, resp, data, 422, "invalid_media_content")
	// Empty media (filename provided, zero size).
	resp, data = e.createPhoto(alice, "empty", []byte{}, "image/png", "empty.png")
	expectErr(t, resp, data, 422, "invalid_media")
	// Generic application/octet-stream type: sniffs content.
	resp, data = e.createPhoto(alice, "sniff", tinyPNG(), "application/octet-stream", "p.bin")
	if resp.StatusCode != 201 {
		t.Errorf("application/octet-stream photo with PNG content: %d %s", resp.StatusCode, data)
	}
	// audio/webm;codecs=opus: parameters accepted.
	wav := makeWAV(500)
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "audio", "durationMs": "500"},
		[]uploadFile{{field: "media", filename: "a.wav", contentType: "audio/x-wav", data: wav}})
	if resp.StatusCode != 201 {
		t.Errorf("audio/x-wav rejected: %d %s", resp.StatusCode, data)
	}

	// Multiple media / wrong file field.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo"},
		[]uploadFile{
			{field: "media", filename: "a.png", contentType: "image/png", data: tinyPNG()},
			{field: "media", filename: "b.png", contentType: "image/png", data: tinyPNG()},
		})
	expectErr(t, resp, data, 422, "too_many_media")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo"},
		[]uploadFile{{field: "image", filename: "a.png", contentType: "image/png", data: tinyPNG()}})
	expectErr(t, resp, data, 422, "invalid_field")

	// Photo > 25 MB -> 413 (within HTTP body limit).
	big := bytes.Repeat([]byte{0xAB}, maxPhotoBytes+1)
	resp, data = e.createPhoto(alice, "too large", big, "image/jpeg", "big.jpg")
	expectErr(t, resp, data, 413, "too_large")
	// Body > overall multipart limit (32 MB) -> 413.
	huge := bytes.Repeat([]byte{0xAB}, maxBodyBytes+1024)
	resp, data = e.createPhoto(alice, "huge", huge, "image/jpeg", "huge.jpg")
	expectErr(t, resp, data, 413, "too_large")
	big = nil
	huge = nil

	// Audio: declared duration > 300,000 ms -> 422.
	resp, data = e.createAudio(alice, "too long", makeWAV(1000), "audio/wav", "long.wav", "300001")
	expectErr(t, resp, data, 422, "audio_too_long")
	// invalid durationMs.
	resp, data = e.createAudio(alice, "absurd duration", makeWAV(1000), "audio/wav", "a.wav", "-5")
	expectErr(t, resp, data, 422, "invalid_duration")
	// Actual duration > 5 min measured by ffprobe (without client durationMs).
	if e.app.tools.FFprobe != "" {
		resp, data = e.createAudio(alice, "really too long", makeWAV(301000), "audio/wav", "long.wav", "")
		expectErr(t, resp, data, 422, "audio_too_long")
		// Duration exactly 300,000 ms accepted.
		resp, data = e.createAudio(alice, "exactly 5 min", makeWAV(300000), "audio/wav", "exact.wav", "300000")
		if resp.StatusCode != 201 {
			t.Errorf("300,000 ms audio rejected: %d %s", resp.StatusCode, data)
		} else {
			ent := decodeEntry(t, data)
			if ent.DurationMs == nil || *ent.DurationMs != 300000 {
				t.Errorf("5 min durationMs = %v", ent.DurationMs)
			}
		}
	}

	// invalid createdAt / timezone.
	resp, data = e.createText(alice, map[string]string{"text": "x", "createdAt": "yesterday"})
	expectErr(t, resp, data, 422, "invalid_created_at")
	resp, data = e.createText(alice, map[string]string{"text": "x", "createdAt": "2027-13-45T99:00:00Z"})
	expectErr(t, resp, data, 422, "invalid_created_at")
	resp, data = e.createText(alice, map[string]string{"text": "x", "createdAt": "1899-01-01T00:00:00Z"})
	expectErr(t, resp, data, 422, "invalid_created_at")
	resp, data = e.createText(alice, map[string]string{"text": "x", "timezone": "Not/AZone"})
	expectErr(t, resp, data, 422, "invalid_timezone")

	// Non-multipart request -> 400.
	resp, data = e.doJSON(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": "json"}, nil)
	expectErr(t, resp, data, 400, "bad_request")

	// Without auth -> 401.
	resp, data = e.createText(e.client(), map[string]string{"text": "anonymous"})
	expectErr(t, resp, data, 401, "unauthorized")

	// No temp file or stray media left by rejections.
	for _, f := range e.mediaFiles() {
		if strings.HasPrefix(f, ".") {
			t.Errorf("leftover temporary file: %s", f)
		}
	}
}

// TestEntriesCRUDUpdateDelete covers creation (client createdAt), editing, media replacement and deletion.
func TestEntriesCRUDUpdateDelete(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	bob := e.client()
	regA := e.register(alice, "Alice", "Europe/Paris")
	e.register(bob, "Bob", "UTC")

	// --- Text with client createdAt and explicit timezone ---
	resp, data := e.createText(alice, map[string]string{
		"text":      "Offline draft",
		"createdAt": "2027-03-01T13:00:00+01:00",
		"timezone":  "America/Mexico_City",
	})
	if resp.StatusCode != 201 {
		t.Fatalf("text creation: %d %s", resp.StatusCode, data)
	}
	text := decodeEntry(t, data)
	if text.CreatedAt != "2027-03-01T12:00:00Z" || text.Timezone != "America/Mexico_City" || text.Text != "Offline draft" {
		t.Errorf("unexpected created text: %+v", text)
	}
	if text.Author.ID != regA.Profile.ID || text.Author.Name != "Alice" || text.Redacted {
		t.Errorf("unexpected author/redacted: %+v", text)
	}
	if text.UpdatedAt == "" {
		t.Errorf("empty updatedAt")
	}
	if _, err := time.Parse(time.RFC3339Nano, text.UpdatedAt); err != nil {
		t.Errorf("updatedAt not RFC3339: %q", text.UpdatedAt)
	}

	// default createdAt ~ now (UTC).
	before := time.Now().UTC().Add(-2 * time.Second)
	resp, data = e.createText(alice, map[string]string{"text": "Now"})
	if resp.StatusCode != 201 {
		t.Fatalf("text creation now: %d %s", resp.StatusCode, data)
	}
	nowEntry := decodeEntry(t, data)
	createdNow, err := time.Parse(time.RFC3339Nano, nowEntry.CreatedAt)
	if err != nil || createdNow.Before(before) || createdNow.After(time.Now().UTC().Add(2*time.Second)) {
		t.Errorf("unexpected default createdAt: %q (err=%v)", nowEntry.CreatedAt, err)
	}
	if !strings.HasSuffix(nowEntry.CreatedAt, "Z") {
		t.Errorf("createdAt must be UTC (Z suffix): %q", nowEntry.CreatedAt)
	}

	// --- PUT text: updates text/timezone, preserves createdAt, updates updatedAt ---
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+text.ID), map[string]string{
		"text":      "Corrected draft",
		"timezone":  "UTC",
		"kind":      "audio",                // ignored
		"createdAt": "2020-01-01T00:00:00Z", // ignored
	}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT text: %d %s", resp.StatusCode, data)
	}
	upText := decodeEntry(t, data)
	if upText.Text != "Corrected draft" || upText.Timezone != "UTC" || upText.Kind != "text" {
		t.Errorf("PUT text: %+v", upText)
	}
	if upText.CreatedAt != "2027-03-01T12:00:00Z" {
		t.Errorf("createdAt changed by PUT: %q", upText.CreatedAt)
	}
	if upText.UpdatedAt == text.UpdatedAt {
		t.Errorf("updatedAt not changed: %q", upText.UpdatedAt)
	}
	oldU, _ := time.Parse(time.RFC3339Nano, text.UpdatedAt)
	newU, _ := time.Parse(time.RFC3339Nano, upText.UpdatedAt)
	if !newU.After(oldU) {
		t.Errorf("updatedAt must advance: %q -> %q", text.UpdatedAt, upText.UpdatedAt)
	}
	// PUT without a text field preserves existing text.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+text.ID), map[string]string{"timezone": "Europe/Paris"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("partial text PUT: %d %s", resp.StatusCode, data)
	}
	part := decodeEntry(t, data)
	if part.Text != "Corrected draft" || part.Timezone != "Europe/Paris" || part.CreatedAt != "2027-03-01T12:00:00Z" {
		t.Errorf("partial PUT: %+v", part)
	}
	// Empty text PUT rejected.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+text.ID), map[string]string{"text": "  "}, nil)
	expectErr(t, resp, data, 422, "text_required")

	// --- Photo: creation, media replacement, createdAt preservation ---
	pngData := tinyPNG()
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind": "photo", "text": "Initial caption", "createdAt": "2027-03-02T10:00:00Z",
	}, []uploadFile{{field: "media", filename: "photo.png", contentType: "image/png", data: pngData}})
	if resp.StatusCode != 201 {
		t.Fatalf("photo creation: %d %s", resp.StatusCode, data)
	}
	photo := decodeEntry(t, data)
	if photo.MediaMime != "image/png" || photo.MediaURL != "/api/capsule/"+e.token()+"/media/"+photo.ID || photo.DurationMs != nil {
		t.Errorf("unexpected created photo: %+v", photo)
	}
	if files := e.mediaFiles(); len(files) != 1 {
		t.Errorf("media files after photo creation: %v", files)
	}
	// Other's media -> 404; deleting/modifying other's entry -> 404.
	resp, data = e.doMultipart(bob, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": "hijacked"}, nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(bob, http.MethodDelete, e.api("/entries/"+photo.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(bob, http.MethodGet, e.api("/media/"+photo.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.doMultipart(bob, http.MethodPut, e.api("/entries/unknown"), map[string]string{"text": "x"}, nil)
	expectErr(t, resp, data, 404, "not_found")

	// Replacement with a JPEG + new caption.
	jpegData := tinyJPEG()
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{
		"text": "Replaced caption", "createdAt": "2020-01-01T00:00:00Z", "kind": "text",
	}, []uploadFile{{field: "media", filename: "new.jpg", contentType: "image/jpeg", data: jpegData}})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT photo: %d %s", resp.StatusCode, data)
	}
	upPhoto := decodeEntry(t, data)
	if upPhoto.Text != "Replaced caption" || upPhoto.MediaMime != "image/jpeg" || upPhoto.CreatedAt != "2027-03-02T10:00:00Z" || upPhoto.UpdatedAt == photo.UpdatedAt {
		t.Errorf("unexpected updated photo: %+v", upPhoto)
	}
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+photo.ID), nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(data, jpegData) || resp.Header.Get("Content-Type") != "image/jpeg" {
		t.Errorf("replaced media not served: %d, %d bytes, type %q", resp.StatusCode, len(data), resp.Header.Get("Content-Type"))
	}
	if files := e.mediaFiles(); len(files) != 1 {
		t.Errorf("old media should have been deleted: %v", files)
	}
	// Replacement with invalid content -> 422, old media stays intact.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": "must not change"},
		[]uploadFile{{field: "media", filename: "x.png", contentType: "image/png", data: []byte("fake png")}})
	expectErr(t, resp, data, 422, "invalid_media_content")
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+photo.ID), nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(data, jpegData) {
		t.Errorf("valid media was altered after a rejected PUT")
	}
	// Partial PUT without media keeps the media.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": "Caption only"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("partial photo PUT: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "Caption only" || up.MediaMime != "image/jpeg" || up.MediaURL == "" {
		t.Errorf("partial photo PUT: %+v", up)
	}
	// PUT media on a text entry -> 422.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+text.ID), map[string]string{"text": "x"},
		[]uploadFile{{field: "media", filename: "p.png", contentType: "image/png", data: tinyPNG()}})
	expectErr(t, resp, data, 422, "unexpected_media")

	// --- Audio: creation with measured duration, replacement, duration ---
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{
		"kind": "audio", "text": "", "createdAt": "2027-03-03T10:00:00Z",
	}, []uploadFile{{field: "media", filename: "a.wav", contentType: "audio/wav", data: makeWAV(1200)}})
	if resp.StatusCode != 201 {
		t.Fatalf("audio creation: %d %s", resp.StatusCode, data)
	}
	audio := decodeEntry(t, data)
	if audio.DurationMs == nil || *audio.DurationMs != 1200 {
		t.Errorf("audio durationMs without client field: %v (ffprobe=%q)", audio.DurationMs, e.app.tools.FFprobe)
	}
	if audio.Text != "" || audio.MediaMime != "audio/wav" || audio.MediaURL == "" {
		t.Errorf("unexpected created audio: %+v", audio)
	}
	// Replacement with a 2 s WAV without durationMs -> 2000.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"text": "audio caption"},
		[]uploadFile{{field: "media", filename: "b.wav", contentType: "audio/wav", data: makeWAV(2000)}})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT audio: %d %s", resp.StatusCode, data)
	}
	upAudio := decodeEntry(t, data)
	if upAudio.DurationMs == nil || *upAudio.DurationMs != 2000 || upAudio.Text != "audio caption" || upAudio.CreatedAt != "2027-03-03T10:00:00Z" {
		t.Errorf("unexpected updated audio: %+v", upAudio)
	}
	// PUT audio: durationMs only > limit -> 422; valid durationMs -> updated.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"durationMs": "300001"}, nil)
	expectErr(t, resp, data, 422, "audio_too_long")
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"durationMs": "2000"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT audio duration: %d %s", resp.StatusCode, data)
	}

	// --- DELETE: only own entries, 204, media deleted ---
	resp, data = e.do(bob, http.MethodDelete, e.api("/entries/"+audio.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(alice, http.MethodDelete, e.api("/entries/"+audio.ID), nil, "", nil)
	if resp.StatusCode != 204 || len(data) != 0 {
		t.Errorf("DELETE audio: status %d, body %q", resp.StatusCode, data)
	}
	xRobotsOK(t, resp)
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+audio.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	resp, data = e.do(alice, http.MethodDelete, e.api("/entries/"+audio.ID), nil, "", nil)
	expectErr(t, resp, data, 404, "not_found")
	// Only the photo media remains.
	if files := e.mediaFiles(); len(files) != 1 {
		t.Errorf("media files after deleting audio: %v", files)
	}

	// DELETE photo -> media deleted from disk.
	resp, _ = e.do(alice, http.MethodDelete, e.api("/entries/"+photo.ID), nil, "", nil)
	if resp.StatusCode != 204 {
		t.Errorf("DELETE photo: %d", resp.StatusCode)
	}
	if files := e.mediaFiles(); len(files) != 0 {
		t.Errorf("media files after deleting photo: %v", files)
	}
	// Timeline only contains the 2 text entries now.
	tl := e.timeline(alice)
	if len(tl.Entries) != 2 {
		t.Errorf("timeline after deletions: %d entries, want 2", len(tl.Entries))
	}

	// Delete without auth -> 401.
	resp, data = e.do(e.client(), http.MethodDelete, e.api("/entries/"+text.ID), nil, "", nil)
	expectErr(t, resp, data, 401, "unauthorized")
}

// TestTimelineSortingTieBreak verifies ascending createdAt then ascending id order.
func TestTimelineSortingTieBreak(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	reg := e.register(alice, "Alice", "UTC")
	ts := "2027-05-01T10:00:00Z"
	var ids []string
	for i := 0; i < 6; i++ {
		resp, data := e.createText(alice, map[string]string{"text": fmt.Sprintf("same instant %d", i), "createdAt": ts})
		if resp.StatusCode != 201 {
			t.Fatalf("creation %d: %d %s", i, resp.StatusCode, data)
		}
		ids = append(ids, decodeEntry(t, data).ID)
	}
	// One older and one newer.
	resp, data := e.createText(alice, map[string]string{"text": "older", "createdAt": "2027-04-30T23:59:59Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("older: %d %s", resp.StatusCode, data)
	}
	oldID := decodeEntry(t, data).ID
	resp, data = e.createText(alice, map[string]string{"text": "newer", "createdAt": "2027-05-01T10:00:01Z"})
	if resp.StatusCode != 201 {
		t.Fatalf("newer: %d %s", resp.StatusCode, data)
	}
	newID := decodeEntry(t, data).ID

	sort.Strings(ids)
	want := append([]string{oldID}, ids...)
	want = append(want, newID)
	tl := e.timeline(alice)
	var got []string
	for _, ent := range tl.Entries {
		got = append(got, ent["id"].(string))
		author := ent["author"].(map[string]any)
		if author["id"] != reg.Profile.ID {
			t.Errorf("incorrect author: %v", author)
		}
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("timeline order: %v\nwant: %v", got, want)
	}
}

// TestPhotoCaptionOptional verifies the product rule: the caption is optional for
// a photo as well as for audio (empty string or whitespace accepted, <= 1000 runes,
// POST and PUT); only the text of a kind=text memory remains required and non-empty
// after trim.
func TestPhotoCaptionOptional(t *testing.T) {
	e := newTestEnv(t, nil)
	alice := e.client()
	e.register(alice, "Alice", "Europe/Paris")
	pngData := tinyPNG()

	// --- POST photo without text field -> 201, text="", media stored. ---
	resp, data := e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo"},
		[]uploadFile{{field: "media", filename: "p0.png", contentType: "image/png", data: pngData}})
	if resp.StatusCode != 201 {
		t.Fatalf("photo without caption rejected: %d %s", resp.StatusCode, data)
	}
	photo := decodeEntry(t, data)
	if photo.Kind != "photo" || photo.Text != "" || photo.MediaMime != "image/png" || photo.MediaURL == "" || photo.Redacted {
		t.Errorf("unexpected photo without caption: %+v", photo)
	}
	if files := e.mediaFiles(); len(files) != 1 {
		t.Errorf("media files after photo without caption: %v", files)
	}
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+photo.ID), nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(data, pngData) {
		t.Errorf("media of photo without caption not served: status %d, %d bytes", resp.StatusCode, len(data))
	}

	// --- POST photo with text explicitly empty or whitespace-only -> 201, text="". ---
	for i, caption := range []string{"", " ", "   \n\t  ", "\u00a0\u2003"} {
		resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "photo", "text": caption},
			[]uploadFile{{field: "media", filename: fmt.Sprintf("empty-%d.png", i), contentType: "image/png", data: pngData}})
		if resp.StatusCode != 201 {
			t.Fatalf("photo with empty caption %q rejected: %d %s", caption, resp.StatusCode, data)
		}
		if got := decodeEntry(t, data); got.Text != "" || got.Kind != "photo" || got.MediaMime != "image/png" {
			t.Errorf("caption %q: text=%q expected empty (entry %+v)", caption, got.Text, got)
		}
	}

	// --- POST photo with valid caption -> 201. ---
	resp, data = e.createPhoto(alice, "Valid photo caption", pngData, "image/png", "p.png")
	if resp.StatusCode != 201 {
		t.Fatalf("photo creation with caption: %d %s", resp.StatusCode, data)
	}
	photo = decodeEntry(t, data)
	if photo.Kind != "photo" || photo.Text != "Valid photo caption" || photo.MediaMime != "image/png" || photo.Redacted {
		t.Errorf("unexpected created photo: %+v", photo)
	}
	// A non-empty caption is kept as-is (including surrounding spaces).
	resp, data = e.createPhoto(alice, "  Spaced caption  ", pngData, "image/png", "p3.png")
	if resp.StatusCode != 201 {
		t.Errorf("photo with spaced caption rejected: %d %s", resp.StatusCode, data)
	} else if p3 := decodeEntry(t, data); p3.Text != "  Spaced caption  " {
		t.Errorf("stored caption altered: %q", p3.Text)
	}
	// 1000 runes (limit) accepted.
	resp, data = e.createPhoto(alice, strings.Repeat("é", 1000), pngData, "image/png", "p2.png")
	if resp.StatusCode != 201 {
		t.Errorf("photo with 1000-rune caption rejected: %d %s", resp.StatusCode, data)
	} else if p2 := decodeEntry(t, data); p2.Text != strings.Repeat("é", 1000) {
		t.Errorf("1000-rune caption altered")
	}
	// 1001 runes rejected (caption_too_long), with no leftover media file.
	filesBefore := len(e.mediaFiles())
	resp, data = e.createPhoto(alice, strings.Repeat("a", 1001), pngData, "image/png", "too-long.png")
	expectErr(t, resp, data, 422, "caption_too_long")
	if files := e.mediaFiles(); len(files) != filesBefore {
		t.Errorf("leftover media file after caption_too_long: %v", files)
	}

	// --- PUT photo with empty text -> 200, caption cleared, createdAt and media preserved. ---
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": ""}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT photo with empty caption: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "" || up.Kind != "photo" || up.CreatedAt != photo.CreatedAt || up.MediaMime != "image/png" || up.MediaURL != photo.MediaURL {
		t.Errorf("unexpected PUT photo with cleared caption: %+v", up)
	}
	resp, data = e.do(alice, http.MethodGet, e.api("/media/"+photo.ID), nil, "", nil)
	if resp.StatusCode != 200 || !bytes.Equal(data, pngData) || resp.Header.Get("Content-Type") != "image/png" {
		t.Errorf("photo media altered after PUT with cleared caption: status %d, %d bytes, type %q", resp.StatusCode, len(data), resp.Header.Get("Content-Type"))
	}
	for _, ent := range e.timeline(alice).Entries {
		if ent["id"] == photo.ID && (ent["text"] != "" || ent["kind"] != "photo" || ent["mediaMime"] != "image/png") {
			t.Errorf("timeline after cleared caption: %v", ent)
		}
	}
	// PUT photo with a whitespace caption -> 200, text="".
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": " \t\n\u00a0"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT photo with whitespace caption: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "" {
		t.Errorf("PUT photo with whitespace caption: text=%q expected empty", up.Text)
	}
	// PUT photo with valid caption -> 200, caption replaced, createdAt preserved.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": "Replaced caption"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("valid photo PUT: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "Replaced caption" || up.CreatedAt != photo.CreatedAt {
		t.Errorf("unexpected valid photo PUT: %+v", up)
	}
	// PUT photo with caption > 1000 runes -> 422 caption_too_long, original caption preserved.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": strings.Repeat("b", 1001)}, nil)
	expectErr(t, resp, data, 422, "caption_too_long")
	for _, ent := range e.timeline(alice).Entries {
		if ent["id"] == photo.ID && ent["text"] != "Replaced caption" {
			t.Errorf("caption changed after rejected PUT: %v", ent)
		}
	}
	// PUT photo without text field keeps the caption and can replace the media.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"timezone": "UTC"},
		[]uploadFile{{field: "media", filename: "new.jpg", contentType: "image/jpeg", data: tinyJPEG()}})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT photo without text field: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "Replaced caption" || up.MediaMime != "image/jpeg" || up.Timezone != "UTC" {
		t.Errorf("PUT photo without text field: %+v", up)
	}
	// PUT photo with cleared caption AND new media -> 200, media replaced, text="", createdAt preserved.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+photo.ID), map[string]string{"text": "   "},
		[]uploadFile{{field: "media", filename: "empty.jpg", contentType: "image/jpeg", data: tinyJPEG()}})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT photo with cleared caption + media: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "" || up.MediaMime != "image/jpeg" || up.CreatedAt != photo.CreatedAt {
		t.Errorf("PUT photo with cleared caption + media: %+v", up)
	}

	// --- Audio: optional caption in POST as in PUT, <= 1000 runes. ---
	// POST without text field.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "audio"},
		[]uploadFile{{field: "media", filename: "a.wav", contentType: "audio/wav", data: makeWAV(800)}})
	if resp.StatusCode != 201 {
		t.Fatalf("audio without caption rejected: %d %s", resp.StatusCode, data)
	}
	audio := decodeEntry(t, data)
	if audio.Kind != "audio" || audio.Text != "" || audio.DurationMs == nil || *audio.DurationMs != 800 || audio.MediaMime != "audio/wav" {
		t.Errorf("unexpected audio without caption: %+v", audio)
	}
	// POST with text explicitly empty.
	resp, data = e.createAudio(alice, "", makeWAV(400), "audio/wav", "b.wav", "400")
	if resp.StatusCode != 201 {
		t.Errorf("audio with empty caption rejected: %d %s", resp.StatusCode, data)
	}
	// PUT audio with empty text -> 200, empty text kept, createdAt unchanged.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"text": ""}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT audio with empty caption: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "" || up.Kind != "audio" || up.CreatedAt != audio.CreatedAt {
		t.Errorf("unexpected PUT audio with empty caption: %+v", up)
	}
	// PUT audio without text field and with media replacement -> 200, still no caption.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"timezone": "America/Mexico_City"},
		[]uploadFile{{field: "media", filename: "c.wav", contentType: "audio/wav", data: makeWAV(600)}})
	if resp.StatusCode != 200 {
		t.Fatalf("PUT audio without text field: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "" || up.Timezone != "America/Mexico_City" || up.DurationMs == nil || *up.DurationMs != 600 {
		t.Errorf("unexpected PUT audio without text field: %+v", up)
	}
	// PUT audio: caption optional, but if provided the 1000-rune limit applies.
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"text": strings.Repeat("z", 1001)}, nil)
	expectErr(t, resp, data, 422, "caption_too_long")
	resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+audio.ID), map[string]string{"text": "New audio caption"}, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("PUT audio with caption: %d %s", resp.StatusCode, data)
	}
	if up := decodeEntry(t, data); up.Text != "New audio caption" {
		t.Errorf("PUT audio with caption: %+v", up)
	}

	// --- kind=text: only the text remains required and non-empty after trim, <= 5000 runes. ---
	for _, body := range []string{"", "   \n\t ", "\u00a0"} {
		resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": body}, nil)
		expectErr(t, resp, data, 422, "text_required")
	}
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text"}, nil)
	expectErr(t, resp, data, 422, "text_required")
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": "Required text"}, nil)
	if resp.StatusCode != 201 {
		t.Fatalf("text creation: %d %s", resp.StatusCode, data)
	}
	txt := decodeEntry(t, data)
	// PUT text with empty text or whitespace -> 422 text_required, original text preserved.
	for _, body := range []string{"", "  ", " \t\n "} {
		resp, data = e.doMultipart(alice, http.MethodPut, e.api("/entries/"+txt.ID), map[string]string{"text": body}, nil)
		expectErr(t, resp, data, 422, "text_required")
	}
	for _, ent := range e.timeline(alice).Entries {
		if ent["id"] == txt.ID && ent["text"] != "Required text" {
			t.Errorf("text changed after rejected PUT: %v", ent)
		}
	}
	// 5000 runes accepted, 5001 rejected.
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": strings.Repeat("t", 5000)}, nil)
	if resp.StatusCode != 201 {
		t.Errorf("5000-rune text rejected: %d %s", resp.StatusCode, data)
	}
	resp, data = e.doMultipart(alice, http.MethodPost, e.api("/entries"), map[string]string{"kind": "text", "text": strings.Repeat("t", 5001)}, nil)
	expectErr(t, resp, data, 422, "text_too_long")

	// All personal entries remain unredacted.
	for _, ent := range e.timeline(alice).Entries {
		if ent["redacted"] != false {
			t.Errorf("personal entry redacted: %v", ent)
		}
	}
}
