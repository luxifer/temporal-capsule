// Package archive builds the sealed static archive (ZIP) and implements
// the read-only `serve-archive` mode.
package archive

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"temporal-capsule/internal/media"
)

const (
	// ArchiveFilename is the imposed name of the sealed ZIP.
	ArchiveFilename = "capsule-december-2027.zip"
	// RobotsTxt is the content of the archive robots.txt (and of the app).
	RobotsTxt = "User-agent: *\nDisallow: /\n"
	// HeadersFile is the _headers file (Netlify/Cloudflare Pages) at the deployment root.
	HeadersFile = "/*\n  X-Robots-Tag: noindex, nofollow, noarchive\n  X-Content-Type-Options: nosniff\n"
)

// Entry describes a memory to include in the archive (all profiles combined).
type Entry struct {
	ID          string
	Kind        string // text | photo | audio
	Text        string
	Timezone    string
	CreatedAt   string // RFC3339 UTC
	CreatedAtNS int64
	UpdatedAt   string
	AuthorName  string
	MediaPath   string // disk path of the raw file ("" for text)
	MediaMime   string // MIME type of the raw file
	DurationMs  int64  // audio only
}

// BuildInput groups the archive generation parameters.
type BuildInput struct {
	OpeningAt    string // RFC3339 UTC
	SealedAt     string // RFC3339 UTC
	OpeningToken string
	OpeningURL   string // <base>/<token>/ or /<token>/
	DistFS       fs.FS  // content of web/dist (index.html, archive.html, assets, ...)
	Entries      []Entry
	Tools        media.Tools
	Logf         func(format string, args ...any)
}

// BuildStats summarizes the generation.
type BuildStats struct {
	Entries         int
	Media           int
	PhotosConverted int
	AudioConverted  int
	Fallbacks       int
	ContentSHA256   string
}

type archiveAuthor struct {
	Name string `json:"name"`
}

type archiveEntry struct {
	ID         string        `json:"id"`
	Kind       string        `json:"kind"`
	Text       string        `json:"text"`
	Caption    string        `json:"caption,omitempty"`
	CreatedAt  string        `json:"createdAt"`
	Timezone   string        `json:"timezone"`
	Author     archiveAuthor `json:"author"`
	Media      string        `json:"media,omitempty"`
	MediaMime  string        `json:"mediaMime,omitempty"`
	DurationMs *int64        `json:"durationMs,omitempty"`
}

type archiveData struct {
	Version   int            `json:"version"`
	OpeningAt string         `json:"openingAt"`
	SealedAt  string         `json:"sealedAt"`
	Entries   []archiveEntry `json:"entries"`
}

type stagedMedia struct {
	zipName    string
	path       string
	mime       string
	durationMs int64
}

// DataJSPrefix is the exact beginning of the data.js file.
const DataJSPrefix = "window.__CAPSULE_ARCHIVE__ = "

// BuildZip generates the complete archive into w.
//
// Structure (CONTRACT.md 4.1):
//
//	robots.txt
//	_headers
//	README.txt
//	<openingToken>/index.html      (copy of web/dist/archive.html)
//	<openingToken>/assets/...      (all of web/dist except index.html/archive.html)
//	<openingToken>/data.js
//	<openingToken>/media/<id>.<ext>
//
// Photos are normalized to JPEG via ffmpeg when possible, audio to MP3;
// on failure (or when ffmpeg is missing), the original is copied with its MIME type.
// An error is returned if a referenced media file is missing from disk.
func BuildZip(ctx context.Context, in BuildInput, w io.Writer) (BuildStats, error) {
	var stats BuildStats

	if in.OpeningToken == "" || strings.ContainsAny(in.OpeningToken, `/\`) || in.OpeningToken == "." || in.OpeningToken == ".." {
		return stats, errors.New("invalid opening token")
	}
	if in.DistFS == nil {
		return stats, errors.New("web/dist missing")
	}

	entries := slices.Clone(in.Entries)
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].CreatedAtNS != entries[j].CreatedAtNS {
			return entries[i].CreatedAtNS < entries[j].CreatedAtNS
		}
		return entries[i].ID < entries[j].ID
	})
	stats.Entries = len(entries)

	stageDir, err := os.MkdirTemp("", "capsule-archive-stage-*")
	if err != nil {
		return stats, fmt.Errorf("normalization temp directory: %w", err)
	}
	defer os.RemoveAll(stageDir)

	medias := make([]*stagedMedia, len(entries))
	warned := false
	warnOnce := func(format string, args ...any) {
		if !warned && in.Logf != nil {
			in.Logf(format, args...)
			warned = true
		}
	}

	for i := range entries {
		e := &entries[i]
		if e.Kind == "text" {
			continue
		}
		if e.Kind != "photo" && e.Kind != "audio" {
			return stats, fmt.Errorf("unknown entry type: %q", e.Kind)
		}
		if e.MediaPath == "" {
			return stats, fmt.Errorf("missing media for entry %s", e.ID)
		}
		info, err := os.Stat(e.MediaPath)
		if err != nil {
			return stats, fmt.Errorf("media not found for entry %s: %w", e.ID, err)
		}
		if info.IsDir() {
			return stats, fmt.Errorf("invalid media for entry %s", e.ID)
		}

		switch e.Kind {
		case "photo":
			if e.MediaMime == media.MimeJPEG {
				// Already JPEG: direct copy (no generation loss).
				medias[i] = &stagedMedia{zipName: e.ID + ".jpg", path: e.MediaPath, mime: media.MimeJPEG}
				break
			}
			dst := filepath.Join(stageDir, e.ID+".jpg")
			var convErr error
			if media.IsHEICLike(e.MediaMime) {
				// Tiled HEIC/HEIF photos need libheif heif-dec; ffmpeg alone corrupts them.
				convErr = in.Tools.HEICToJPEG(ctx, e.MediaPath, dst)
			} else {
				convErr = in.Tools.PhotoToJPEG(ctx, e.MediaPath, dst)
			}
			if convErr == nil {
				medias[i] = &stagedMedia{zipName: e.ID + ".jpg", path: dst, mime: media.MimeJPEG}
				stats.PhotosConverted++
			} else {
				err = convErr
				_ = os.Remove(dst)
				warnOnce("Photo normalization failed (%s): copying original.", err)
				ext := media.ExtForMime(e.MediaMime)
				if ext == "bin" {
					ext = "img"
				}
				medias[i] = &stagedMedia{zipName: e.ID + "." + ext, path: e.MediaPath, mime: e.MediaMime}
				stats.Fallbacks++
			}
		case "audio":
			dst := filepath.Join(stageDir, e.ID+".mp3")
			if err := in.Tools.AudioToMP3(ctx, e.MediaPath, dst); err == nil {
				medias[i] = &stagedMedia{zipName: e.ID + ".mp3", path: dst, mime: "audio/mpeg"}
				stats.AudioConverted++
				if e.DurationMs <= 0 {
					if d, err := in.Tools.ProbeDurationMS(ctx, dst); err == nil && d > 0 {
						e.DurationMs = d
					}
				}
			} else {
				_ = os.Remove(dst)
				warnOnce("Audio conversion failed (%s): copying original.", err)
				ext := media.ExtForMime(e.MediaMime)
				if ext == "bin" {
					ext = "audio"
				}
				medias[i] = &stagedMedia{zipName: e.ID + "." + ext, path: e.MediaPath, mime: e.MediaMime}
				stats.Fallbacks++
				if e.DurationMs <= 0 {
					if d, err := in.Tools.ProbeDurationMS(ctx, e.MediaPath); err == nil && d > 0 {
						e.DurationMs = d
					}
				}
			}
		}
		medias[i].durationMs = e.DurationMs
		stats.Media++
	}

	// data.js
	data := archiveData{
		Version:   1,
		OpeningAt: in.OpeningAt,
		SealedAt:  in.SealedAt,
		Entries:   make([]archiveEntry, 0, len(entries)),
	}
	for i, e := range entries {
		ae := archiveEntry{
			ID:        e.ID,
			Kind:      e.Kind,
			Text:      e.Text,
			CreatedAt: e.CreatedAt,
			Timezone:  e.Timezone,
			Author:    archiveAuthor{Name: e.AuthorName},
		}
		if sm := medias[i]; sm != nil {
			ae.Caption = e.Text
			ae.Media = "media/" + sm.zipName
			ae.MediaMime = sm.mime
			if e.Kind == "audio" {
				d := sm.durationMs
				ae.DurationMs = &d
			}
		}
		data.Entries = append(data.Entries, ae)
	}
	var jsonBuf bytes.Buffer
	enc := json.NewEncoder(&jsonBuf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(data); err != nil {
		return stats, fmt.Errorf("data.js serialization: %w", err)
	}
	var dataJS bytes.Buffer
	dataJS.WriteString(DataJSPrefix)
	dataJS.Write(jsonBuf.Bytes())
	dataJS.WriteString(";\n")

	// SHA-256 digest of the content (data.js + normalized media), inserted in README.txt.
	// The SHA-256 of the ZIP file itself cannot be contained in the ZIP (self-reference):
	// it is computed afterwards by the caller and published in the logs and the API.
	contentHash := sha256.New()
	contentHash.Write(dataJS.Bytes())
	for _, sm := range medias {
		if sm == nil {
			continue
		}
		_, _ = fmt.Fprintf(contentHash, "\x00media/%s\x00", sm.zipName)
		f, err := os.Open(sm.path)
		if err != nil {
			return stats, fmt.Errorf("reading media %s: %w", sm.zipName, err)
		}
		_, copyErr := io.Copy(contentHash, f)
		_ = f.Close()
		if copyErr != nil {
			return stats, fmt.Errorf("reading media %s: %w", sm.zipName, copyErr)
		}
	}
	stats.ContentSHA256 = hex.EncodeToString(contentHash.Sum(nil))

	readme := fmt.Sprintf(`TEMPORAL CAPSULE — SEALED ARCHIVE
=================================

Opening URL: %s
Opening token (folder): %s
Opening date (UTC): %s
Sealed at (UTC): %s
Contents: %d memories, %d media files

SHA-256 digest of the archive content (data.js and media):
%s

Note: the SHA-256 of the ZIP file itself cannot appear in this file
(self-reference). It is computed right after the ZIP is created and shown
on the sealed capsule page as well as in the logs.

How to use
----------
1. Deploy the contents of this ZIP as-is: the %s/ folder, plus robots.txt
   and _headers at the root of the site, on any static hosting provider.
   You can also serve the ZIP with: capsule serve-archive %s
2. Open %s in a browser.
3. Before the opening date, the page only shows redacted memories. From
   the opening date onwards (device clock), the full content is revealed.
   All paths are relative: the archive also works under /%s/ on any static
   hosting provider.
4. Keep this ZIP and its SHA-256 in a safe place. The archive contains all
   memories in clear text: never publish it without protection.
`, in.OpeningURL, in.OpeningToken, in.OpeningAt, in.SealedAt, len(entries), stats.Media, stats.ContentSHA256, in.OpeningToken, ArchiveFilename, in.OpeningURL, in.OpeningToken)

	// Write the ZIP.
	zw := zip.NewWriter(w)
	modTime := time.Now().UTC()
	if t, err := time.Parse(time.RFC3339, in.SealedAt); err == nil {
		modTime = t.UTC()
	}

	addBytes := func(name string, data []byte) error {
		hdr := &zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modTime}
		hdr.SetMode(0o644)
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		_, err = fw.Write(data)
		return err
	}
	addFile := func(name string, fsys fs.FS, p string) error {
		src, err := fsys.Open(p)
		if err != nil {
			return fmt.Errorf("opening %s: %w", p, err)
		}
		defer src.Close()
		hdr := &zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modTime}
		hdr.SetMode(0o644)
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		if _, err := io.Copy(fw, src); err != nil {
			return fmt.Errorf("copying %s: %w", p, err)
		}
		return nil
	}
	addDiskFile := func(name, diskPath string) error {
		src, err := os.Open(diskPath)
		if err != nil {
			return fmt.Errorf("opening media %s: %w", name, err)
		}
		defer src.Close()
		hdr := &zip.FileHeader{Name: name, Method: zip.Deflate, Modified: modTime}
		hdr.SetMode(0o644)
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		if _, err := io.Copy(fw, src); err != nil {
			return fmt.Errorf("copying media %s: %w", name, err)
		}
		return nil
	}

	if err := addBytes("robots.txt", []byte(RobotsTxt)); err != nil {
		return stats, err
	}
	if err := addBytes("_headers", []byte(HeadersFile)); err != nil {
		return stats, err
	}
	if err := addBytes("README.txt", []byte(readme)); err != nil {
		return stats, err
	}

	// Copy of web/dist: archive.html becomes <token>/index.html; the collect
	// index.html, robots.txt, _headers, data.js and root media/ are reserved/ignored.
	foundArchive := false
	walkErr := fs.WalkDir(in.DistFS, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == "." {
			return nil
		}
		if d.IsDir() {
			if p == "media" || p == "__MACOSX" {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			// Ignore symlinks and special files from a possible dist.
			return nil
		}
		clean := path.Clean(p)
		switch clean {
		case "index.html":
			return nil
		case "robots.txt", "_headers", "data.js":
			return nil
		case "archive.html":
			foundArchive = true
			return addFile(in.OpeningToken+"/index.html", in.DistFS, p)
		}
		if clean == "media" || strings.HasPrefix(clean, "media/") {
			return nil
		}
		return addFile(in.OpeningToken+"/"+clean, in.DistFS, p)
	})
	if walkErr != nil {
		return stats, fmt.Errorf("copying web/dist: %w", walkErr)
	}
	if !foundArchive {
		return stats, errors.New("web/dist/archive.html not found")
	}

	if err := addBytes(in.OpeningToken+"/data.js", dataJS.Bytes()); err != nil {
		return stats, err
	}
	for _, sm := range medias {
		if sm == nil {
			continue
		}
		if err := addDiskFile(in.OpeningToken+"/media/"+sm.zipName, sm.path); err != nil {
			return stats, err
		}
	}

	if err := zw.Close(); err != nil {
		return stats, fmt.Errorf("finalizing ZIP: %w", err)
	}
	return stats, nil
}
