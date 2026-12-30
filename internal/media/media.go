// Package media centralizes the accepted MIME types, content detection
// and media conversions (libheif heif-dec for HEIC/HEIF, ffmpeg/ffprobe for normalization).
package media

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// MIME types accepted by the contract (section 3.4).
const (
	MimeJPEG = "image/jpeg"
	MimePNG  = "image/png"
	MimeWebP = "image/webp"
	MimeHEIC = "image/heic"
	MimeHEIF = "image/heif"

	MimeM4A = "audio/x-m4a"
)

// Tools holds the resolved paths to ffmpeg, ffprobe and libheif heif-dec ("" if unavailable).
type Tools struct {
	FFmpeg  string
	FFprobe string
	HeifDec string
}

// Detect locates ffmpeg, ffprobe and heif-dec in PATH. A missing binary leaves its field empty.
func Detect() Tools {
	var t Tools
	if p, err := exec.LookPath("ffmpeg"); err == nil {
		t.FFmpeg = p
	}
	if p, err := exec.LookPath("ffprobe"); err == nil {
		t.FFprobe = p
	}
	if p, err := exec.LookPath("heif-dec"); err == nil {
		t.HeifDec = p
	}
	return t
}

// CanonicalPhotoMime normalizes a declared photo MIME type; ok=false if not allowed.
func CanonicalPhotoMime(declared string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(declared)) {
	case "image/jpeg", "image/jpg", "image/pjpeg":
		return MimeJPEG, true
	case "image/png":
		return MimePNG, true
	case "image/webp":
		return MimeWebP, true
	case "image/heic", "image/heic-sequence":
		return MimeHEIC, true
	case "image/heif", "image/heif-sequence":
		return MimeHEIF, true
	}
	return "", false
}

// CanonicalAudioMime normalizes a declared audio MIME type; ok=false if not allowed.
func CanonicalAudioMime(declared string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(declared)) {
	case "audio/webm":
		return "audio/webm", true
	case "audio/ogg":
		return "audio/ogg", true
	case "audio/mp4":
		return "audio/mp4", true
	case "audio/mpeg", "audio/mp3":
		return "audio/mpeg", true
	case "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave":
		return "audio/wav", true
	case "audio/x-m4a", "audio/m4a":
		return MimeM4A, true
	}
	return "", false
}

// SniffMime guesses a MIME type from the first bytes (fallback when the client
// sends application/octet-stream). Returns "" if the type is not recognized.
func SniffMime(head []byte) string {
	if len(head) < 12 {
		return ""
	}
	// ISO BMFF containers: ftyp at offset 4.
	if string(head[4:8]) == "ftyp" {
		brand := string(head[8:12])
		switch brand {
		case "heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1":
			return MimeHEIC
		case "M4A ", "M4B ", "mp42", "mp41", "isom", "iso2", "dash":
			return "audio/mp4"
		}
	}
	switch {
	case len(head) >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF:
		return MimeJPEG
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return MimePNG
	case bytes.HasPrefix(head, []byte("RIFF")) && string(head[8:12]) == "WEBP":
		return MimeWebP
	case bytes.HasPrefix(head, []byte("RIFF")) && string(head[8:12]) == "WAVE":
		return "audio/wav"
	case bytes.HasPrefix(head, []byte("OggS")):
		return "audio/ogg"
	case bytes.HasPrefix(head, []byte("\x1a\x45\xdf\xa3")):
		return "audio/webm"
	case bytes.HasPrefix(head, []byte("ID3")):
		return "audio/mpeg"
	case len(head) >= 2 && head[0] == 0xFF && head[1]&0xE0 == 0xE0:
		return "audio/mpeg"
	}
	return ""
}

// MatchesMagic checks that the first bytes are consistent with the canonical MIME type.
func MatchesMagic(mimeType string, head []byte) bool {
	if len(head) < 12 {
		return false
	}
	switch mimeType {
	case MimeJPEG:
		return head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF
	case MimePNG:
		return bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n"))
	case MimeWebP:
		return bytes.HasPrefix(head, []byte("RIFF")) && string(head[8:12]) == "WEBP"
	case MimeHEIC, MimeHEIF:
		if string(head[4:8]) != "ftyp" {
			return false
		}
		switch string(head[8:12]) {
		case "heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1":
			return true
		}
		return false
	case "audio/wav":
		return bytes.HasPrefix(head, []byte("RIFF")) && string(head[8:12]) == "WAVE"
	case "audio/ogg":
		return bytes.HasPrefix(head, []byte("OggS"))
	case "audio/webm":
		return bytes.HasPrefix(head, []byte("\x1a\x45\xdf\xa3"))
	case "audio/mpeg":
		return bytes.HasPrefix(head, []byte("ID3")) || (head[0] == 0xFF && head[1]&0xE0 == 0xE0)
	case "audio/mp4", MimeM4A:
		if string(head[4:8]) != "ftyp" {
			return false
		}
		brand := string(head[8:12])
		switch brand {
		case "M4A ", "M4B ", "mp42", "mp41", "isom", "iso2", "dash", "qt  ":
			return true
		}
		return false
	}
	return false
}

// IsHEICLike indicates whether the type is HEIC/HEIF.
func IsHEICLike(mimeType string) bool {
	return mimeType == MimeHEIC || mimeType == MimeHEIF
}

// ExtForMime returns the file extension (without dot) associated with an accepted MIME type.
func ExtForMime(mimeType string) string {
	switch mimeType {
	case MimeJPEG:
		return "jpg"
	case MimePNG:
		return "png"
	case MimeWebP:
		return "webp"
	case MimeHEIC:
		return "heic"
	case MimeHEIF:
		return "heif"
	case "audio/webm":
		return "webm"
	case "audio/ogg":
		return "ogg"
	case "audio/mp4":
		return "m4a"
	case MimeM4A:
		return "m4a"
	case "audio/mpeg":
		return "mp3"
	case "audio/wav":
		return "wav"
	}
	return "bin"
}

// IsJPEG indicates whether the bytes start with the JPEG signature.
func IsJPEG(b []byte) bool {
	return len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF
}

// IsMP3 indicates whether the bytes look like an MP3 file (ID3 or frame sync).
func IsMP3(b []byte) bool {
	if len(b) >= 3 && b[0] == 'I' && b[1] == 'D' && b[2] == '3' {
		return true
	}
	return len(b) >= 2 && b[0] == 0xFF && b[1]&0xE0 == 0xE0
}

// ProbeDurationMS measures the duration of an audio file with ffprobe.
// Returns an error if ffprobe is missing, fails, or does not know the duration
// (some WebM files produced by MediaRecorder have no duration in their header).
func (t Tools) ProbeDurationMS(ctx context.Context, path string) (int64, error) {
	if t.FFprobe == "" {
		return 0, errors.New("ffprobe unavailable")
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, t.FFprobe,
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		path,
	)
	out, err := cmd.Output()
	if err != nil {
		return 0, fmt.Errorf("ffprobe: %w", err)
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line == "N/A" {
			continue
		}
		sec, err := strconv.ParseFloat(line, 64)
		if err != nil || math.IsNaN(sec) || math.IsInf(sec, 0) || sec < 0 {
			return 0, fmt.Errorf("ffprobe: unreadable duration (%q)", line)
		}
		return int64(math.Round(sec * 1000)), nil
	}
	return 0, errors.New("ffprobe: unknown duration")
}

// PhotoToJPEG converts a non-HEIC photo (PNG, WebP, JPEG...) to a reasonable JPEG
// (max side 2048 px, high quality) via ffmpeg. HEIC/HEIF must go through
// HEICToJPEG: ffmpeg alone corrupts tiled HEIC photos (iPhone grids).
// On failure, dst is removed and the caller must copy the original (documented fallback).
func (t Tools) PhotoToJPEG(ctx context.Context, src, dst string) error {
	if t.FFmpeg == "" {
		return errors.New("ffmpeg unavailable")
	}
	cctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	filter := "scale=w='min(2048,iw)':h='min(2048,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuvj420p"
	cmd := exec.CommandContext(cctx, t.FFmpeg,
		"-hide_banner", "-loglevel", "error", "-nostdin", "-y",
		"-i", src,
		"-frames:v", "1",
		"-vf", filter,
		"-q:v", "2",
		"-map_metadata", "-1",
		"-f", "image2",
		dst,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg photo: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	info, err := statFile(dst)
	if err != nil || info == 0 {
		return errors.New("ffmpeg photo: empty output")
	}
	head, err := readHead(dst, 3)
	if err != nil || !IsJPEG(head) {
		return errors.New("ffmpeg photo: output is not JPEG")
	}
	return nil
}

// HEICToJPEG decodes a HEIC/HEIF file with libheif heif-dec (which handles
// tiled images produced by iPhones) and then re-encodes the decoded PNG to
// JPEG via PhotoToJPEG (max side 2048 px, quality q2, metadata stripped).
// There is deliberately no fallback to ffmpeg's native HEIC decoder: it
// corrupts tiled HEIC photos. On failure dst is removed.
func (t Tools) HEICToJPEG(ctx context.Context, src, dst string) error {
	if t.HeifDec == "" {
		return errors.New("libheif heif-dec unavailable")
	}
	if t.FFmpeg == "" {
		return errors.New("ffmpeg unavailable")
	}

	tmpDir, err := os.MkdirTemp("", "capsule-heic-*")
	if err != nil {
		return fmt.Errorf("heif-dec temp directory: %w", err)
	}
	defer os.RemoveAll(tmpDir)
	tmpPNG := filepath.Join(tmpDir, "decoded.png")

	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, t.HeifDec, src, tmpPNG)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("heif-dec: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	info, err := statFile(tmpPNG)
	if err != nil || info == 0 {
		return errors.New("heif-dec: empty output")
	}
	head, err := readHead(tmpPNG, 8)
	if err != nil || !bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")) {
		return errors.New("heif-dec: output is not PNG")
	}

	if err := t.PhotoToJPEG(ctx, tmpPNG, dst); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// AudioToMP3 converts audio to MP3 (128 kbit/s) via ffmpeg.
// On failure, dst is removed and the caller must copy the original.
func (t Tools) AudioToMP3(ctx context.Context, src, dst string) error {
	if t.FFmpeg == "" {
		return errors.New("ffmpeg unavailable")
	}
	cctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, t.FFmpeg,
		"-hide_banner", "-loglevel", "error", "-nostdin", "-y",
		"-i", src,
		"-vn",
		"-map_metadata", "-1",
		"-c:a", "libmp3lame",
		"-b:a", "128k",
		"-f", "mp3",
		dst,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg audio: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	info, err := statFile(dst)
	if err != nil || info == 0 {
		return errors.New("ffmpeg audio: empty output")
	}
	head, err := readHead(dst, 4)
	if err != nil || !IsMP3(head) {
		return errors.New("ffmpeg audio: output is not MP3")
	}
	return nil
}
