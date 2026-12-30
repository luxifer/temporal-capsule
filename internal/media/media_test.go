package media

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"image/jpeg"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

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

func TestCanonicalMimes(t *testing.T) {
	photos := map[string]string{
		"image/jpeg": "image/jpeg", "image/jpg": "image/jpeg", "IMAGE/PNG": "image/png",
		"image/webp": "image/webp", "image/heic": "image/heic", "image/heif": "image/heif",
	}
	for in, want := range photos {
		if got, ok := CanonicalPhotoMime(in); !ok || got != want {
			t.Errorf("CanonicalPhotoMime(%q) = %q,%v; expected %q", in, got, ok, want)
		}
	}
	audios := map[string]string{
		"audio/webm": "audio/webm", "audio/ogg": "audio/ogg", "audio/mp4": "audio/mp4",
		"audio/mpeg": "audio/mpeg", "audio/mp3": "audio/mpeg", "audio/wav": "audio/wav",
		"audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/x-m4a": "audio/x-m4a",
		"audio/m4a": "audio/x-m4a",
	}
	for in, want := range audios {
		if got, ok := CanonicalAudioMime(in); !ok || got != want {
			t.Errorf("CanonicalAudioMime(%q) = %q,%v; expected %q", in, got, ok, want)
		}
	}
	for _, bad := range []string{"image/gif", "image/svg+xml", "image/bmp", "video/mp4", "audio/flac", "text/plain", ""} {
		if got, ok := CanonicalPhotoMime(bad); ok {
			t.Errorf("CanonicalPhotoMime(%q) should have rejected (got %q)", bad, got)
		}
	}
	for _, bad := range []string{"video/mp4", "video/webm", "audio/flac", "audio/aac", "application/octet-stream", ""} {
		if got, ok := CanonicalAudioMime(bad); ok {
			t.Errorf("CanonicalAudioMime(%q) should have rejected (got %q)", bad, got)
		}
	}
}

func TestSniffAndMagic(t *testing.T) {
	ftyp := func(brand string) []byte {
		b := []byte{0, 0, 0, 0x18}
		b = append(b, "ftyp"...)
		b = append(b, brand...)
		return append(b, make([]byte, 16)...)
	}
	samples := []struct {
		mime string
		head []byte
	}{
		{MimeJPEG, []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0}},
		{MimePNG, []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")},
		{MimeWebP, []byte("RIFF\x10\x00\x00\x00WEBP")},
		{MimeHEIC, ftyp("heic")},
		{MimeHEIC, ftyp("mif1")}, // HEIF/HEIC family: sniffed as image/heic
		{"audio/wav", []byte("RIFF\x10\x00\x00\x00WAVE")},
		{"audio/ogg", []byte("OggS\x00\x02\x00\x00\x00\x00\x00\x00")},
		{"audio/webm", []byte("\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81")},
		{"audio/mpeg", []byte("ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00")},
		{"audio/mpeg", []byte{0xFF, 0xFB, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0}},
		{"audio/mp4", ftyp("M4A ")},
	}
	for _, s := range samples {
		if got := SniffMime(s.head); got != s.mime {
			t.Errorf("SniffMime(%s) = %q, expected %q", s.mime, got, s.mime)
		}
		if !MatchesMagic(s.mime, s.head) {
			t.Errorf("MatchesMagic(%s) = false", s.mime)
		}
	}
	// The HEIF family (mif1) is accepted for both declared types; M4A is too.
	if !MatchesMagic(MimeHEIF, ftyp("mif1")) || !MatchesMagic(MimeHEIC, ftyp("heic")) {
		t.Errorf("MatchesMagic HEIC/HEIF must accept the ftyp family")
	}
	if !MatchesMagic(MimeM4A, ftyp("M4A ")) || !MatchesMagic("audio/mp4", ftyp("M4A ")) {
		t.Errorf("MatchesMagic audio/x-m4a and audio/mp4 must accept M4A ")
	}
	if SniffMime([]byte("ID3short")) != "" {
		t.Errorf("SniffMime must require at least 12 bytes")
	}
	if SniffMime([]byte("hello world!")) != "" {
		t.Errorf("SniffMime must not recognize text")
	}
	if MatchesMagic(MimePNG, []byte{0xFF, 0xD8, 0xFF, 0, 0, 0, 0, 0, 0, 0, 0, 0}) {
		t.Errorf("MatchesMagic PNG accepted a JPEG")
	}
	if MatchesMagic(MimeJPEG, []byte("short")) {
		t.Errorf("MatchesMagic accepted content that is too short")
	}
	if MatchesMagic("audio/mp4", ftyp("heic")) {
		t.Errorf("MatchesMagic audio/mp4 accepted a HEIC brand")
	}
}

func TestExtForMime(t *testing.T) {
	cases := map[string]string{
		MimeJPEG: "jpg", MimePNG: "png", MimeWebP: "webp", MimeHEIC: "heic", MimeHEIF: "heif",
		"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", MimeM4A: "m4a",
		"audio/mpeg": "mp3", "audio/wav": "wav", "unknown": "bin",
	}
	for in, want := range cases {
		if got := ExtForMime(in); got != want {
			t.Errorf("ExtForMime(%q) = %q, expected %q", in, got, want)
		}
	}
}

func TestProbeAndConversionsWithFFmpeg(t *testing.T) {
	tools := Detect()
	if tools.FFprobe == "" {
		t.Log("ffprobe missing: duration test skipped")
	} else {
		dir := t.TempDir()
		wav := filepath.Join(dir, "a.wav")
		if err := os.WriteFile(wav, makeWAV(1200), 0o644); err != nil {
			t.Fatal(err)
		}
		d, err := tools.ProbeDurationMS(context.Background(), wav)
		if err != nil {
			t.Fatalf("ProbeDurationMS: %v", err)
		}
		if d < 1190 || d > 1210 {
			t.Errorf("WAV duration 1200 ms measured: %d ms", d)
		}
	}
	if tools.FFmpeg == "" {
		t.Log("ffmpeg missing: conversions skipped")
		return
	}
	dir := t.TempDir()
	pngBytes, _ := base64.StdEncoding.DecodeString(pngB64)
	pngPath := filepath.Join(dir, "p.png")
	if err := os.WriteFile(pngPath, pngBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	jpgPath := filepath.Join(dir, "p.jpg")
	if err := tools.PhotoToJPEG(context.Background(), pngPath, jpgPath); err != nil {
		t.Fatalf("PhotoToJPEG: %v", err)
	}
	jpgBytes, _ := os.ReadFile(jpgPath)
	if !IsJPEG(jpgBytes) || len(jpgBytes) == 0 {
		t.Errorf("invalid JPEG output (%d bytes)", len(jpgBytes))
	}

	wavPath := filepath.Join(dir, "a.wav")
	if err := os.WriteFile(wavPath, makeWAV(1500), 0o644); err != nil {
		t.Fatal(err)
	}
	mp3Path := filepath.Join(dir, "a.mp3")
	if err := tools.AudioToMP3(context.Background(), wavPath, mp3Path); err != nil {
		t.Fatalf("AudioToMP3: %v", err)
	}
	mp3Bytes, _ := os.ReadFile(mp3Path)
	if !IsMP3(mp3Bytes) || len(mp3Bytes) == 0 {
		t.Errorf("invalid MP3 output (%d bytes)", len(mp3Bytes))
	}

	// Invalid inputs -> error (and no false positive).
	bad := filepath.Join(dir, "bad.bin")
	_ = os.WriteFile(bad, []byte("this is not media at all"), 0o644)
	badOut := filepath.Join(dir, "bad.out")
	if err := tools.PhotoToJPEG(context.Background(), bad, badOut); err == nil {
		t.Errorf("PhotoToJPEG should have failed on an invalid file")
	}
	if err := tools.AudioToMP3(context.Background(), bad, badOut); err == nil {
		t.Errorf("AudioToMP3 should have failed on an invalid file")
	}
	// Empty tools -> immediate error (fallback handled by the caller).
	var empty Tools
	if err := empty.PhotoToJPEG(context.Background(), pngPath, jpgPath+".2"); err == nil {
		t.Errorf("PhotoToJPEG without ffmpeg should have failed")
	}
	if err := empty.AudioToMP3(context.Background(), wavPath, mp3Path+".2"); err == nil {
		t.Errorf("AudioToMP3 without ffmpeg should have failed")
	}
	if _, err := empty.ProbeDurationMS(context.Background(), wavPath); err == nil {
		t.Errorf("ProbeDurationMS without ffprobe should have failed")
	}
}

func TestIsJPEGIsMP3(t *testing.T) {
	if !IsJPEG([]byte{0xFF, 0xD8, 0xFF, 0xE0}) || IsJPEG([]byte{0xFF, 0xD8}) || IsJPEG([]byte("abc")) {
		t.Errorf("IsJPEG incorrect")
	}
	if !IsMP3([]byte("ID3...")) || !IsMP3([]byte{0xFF, 0xFB}) || IsMP3([]byte{0xFF, 0x00}) || IsMP3(nil) {
		t.Errorf("IsMP3 incorrect")
	}
	_ = bytes.MinRead
}

func TestHEICToJPEGWithLibheif(t *testing.T) {
	tools := Detect()
	if tools.FFmpeg == "" || tools.HeifDec == "" {
		t.Skip("ffmpeg or libheif heif-dec missing: HEIC conversion test skipped")
	}
	src := filepath.Join("testdata", "photo-grid.heic")

	dst := filepath.Join(t.TempDir(), "grid.jpg")
	if err := tools.HEICToJPEG(context.Background(), src, dst); err != nil {
		t.Fatalf("HEICToJPEG: %v", err)
	}
	out, err := os.ReadFile(dst)
	if err != nil {
		t.Fatalf("reading HEICToJPEG output: %v", err)
	}
	if !IsJPEG(out) || len(out) == 0 {
		t.Errorf("HEICToJPEG output is not JPEG (%d bytes)", len(out))
	}
	img, err := jpeg.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decoding HEICToJPEG output: %v", err)
	}
	if b := img.Bounds(); b.Dx() != 1024 || b.Dy() != 768 {
		t.Errorf("HEICToJPEG grid dimensions = %dx%d, want 1024x768 (not a single 512x512 tile)", b.Dx(), b.Dy())
	}

	// No heif-dec: explicit error, no fallback to ffmpeg (which corrupts tiled HEIC).
	noHeif := Tools{FFmpeg: tools.FFmpeg}
	dst2 := filepath.Join(t.TempDir(), "nope.jpg")
	err = noHeif.HEICToJPEG(context.Background(), src, dst2)
	if err == nil || !strings.Contains(err.Error(), "libheif heif-dec unavailable") {
		t.Errorf("HEICToJPEG without heif-dec: err = %v, want libheif heif-dec unavailable", err)
	}
	if _, statErr := os.Stat(dst2); !os.IsNotExist(statErr) {
		t.Errorf("HEICToJPEG without heif-dec created an output file")
	}

	// No ffmpeg: explicit error as well.
	noFFmpeg := Tools{HeifDec: tools.HeifDec}
	dst3 := filepath.Join(t.TempDir(), "nope2.jpg")
	err = noFFmpeg.HEICToJPEG(context.Background(), src, dst3)
	if err == nil || !strings.Contains(err.Error(), "ffmpeg unavailable") {
		t.Errorf("HEICToJPEG without ffmpeg: err = %v, want ffmpeg unavailable", err)
	}
}
