package capsule

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/media"
)

// HEIC/HEIF uploads are converted to JPEG server-side so the photo is
// displayable in every browser (Chrome/Edge/Firefox cannot decode HEIC).
// On upload conversion failure, POST/PUT /entries returns HTTP 422 with the
// machine code "photo_conversion_failed" and the message
// "The HEIC/HEIF photo could not be converted to JPEG.".

// jpegFileSize checks that path is a non-empty regular JPEG file and returns its size.
func jpegFileSize(path string) (int64, error) {
	info, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return 0, errors.New("empty or non-regular JPEG output")
	}
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	head := make([]byte, 3)
	if _, err := io.ReadFull(f, head); err != nil {
		return 0, err
	}
	if !media.IsJPEG(head) {
		return 0, errors.New("output is not JPEG")
	}
	return info.Size(), nil
}

// convertHEICToJPEG converts srcPath (HEIC/HEIF) to JPEG via libheif heif-dec
// followed by ffmpeg, into a new temporary file in the media directory. On
// success it returns the temporary JPEG path and its real size; the caller must
// remove both srcPath and the returned file. On failure no output temporary
// file is left behind.
func (a *App) convertHEICToJPEG(ctx context.Context, srcPath string) (string, int64, error) {
	out, err := os.CreateTemp(a.mediaDir, ".tmp-heic-*.jpg")
	if err != nil {
		return "", 0, err
	}
	jpegPath := out.Name()
	if err := out.Close(); err != nil {
		_ = os.Remove(jpegPath)
		return "", 0, err
	}
	// ffmpeg creates the output itself.
	_ = os.Remove(jpegPath)
	if err := a.tools.HEICToJPEG(ctx, srcPath, jpegPath); err != nil {
		_ = os.Remove(jpegPath)
		return "", 0, err
	}
	size, err := jpegFileSize(jpegPath)
	if err != nil {
		_ = os.Remove(jpegPath)
		return "", 0, err
	}
	return jpegPath, size, nil
}

type legacyHEICEntry struct {
	ID        string `db:"id"`
	MediaFile string `db:"media_file"`
}

// migrateLegacyHEICPhotos converts photo entries stored as image/heic or
// image/heif before upload conversion existed. It runs at collect-mode startup,
// before the HTTP server listens, and is idempotent (converted entries now have
// media_mime = image/jpeg). It also runs on sealed capsules: this fixes the
// internal media format only and never changes body, created_at or updated_at.
// A missing file or a conversion failure is logged and the entry is left intact;
// it never prevents startup.
func (a *App) migrateLegacyHEICPhotos() {
	var entries []legacyHEICEntry
	err := a.db().NewQuery(`SELECT id, media_file FROM entries
		WHERE kind = 'photo' AND media_mime IN ('image/heic', 'image/heif')
		ORDER BY created_at_ns ASC, id ASC`).All(&entries)
	if err != nil {
		a.logger.Printf("Legacy HEIC photo migration query failed: %v", err)
		return
	}
	for _, e := range entries {
		if err := a.migrateLegacyHEICPhoto(e); err != nil {
			a.logger.Printf("Legacy HEIC photo %s conversion failed: %v", e.ID, err)
		}
	}
}

func (a *App) migrateLegacyHEICPhoto(e legacyHEICEntry) error {
	if e.MediaFile == "" {
		return errors.New("missing media file")
	}
	srcPath := filepath.Join(a.mediaDir, e.MediaFile)
	if _, err := os.Stat(srcPath); err != nil {
		return fmt.Errorf("media file %s: %w", e.MediaFile, err)
	}
	jpegPath, size, err := a.convertHEICToJPEG(context.Background(), srcPath)
	if err != nil {
		return err
	}
	// Atomic replacement of the original file in the same directory (same .bin name).
	if err := os.Rename(jpegPath, srcPath); err != nil {
		_ = os.Remove(jpegPath)
		return err
	}
	if _, err := a.db().NewQuery(`UPDATE entries SET media_mime = 'image/jpeg', media_size = {:sz}
		WHERE id = {:id} AND kind = 'photo' AND media_mime IN ('image/heic', 'image/heif')`).
		Bind(dbx.Params{"sz": size, "id": e.ID}).Execute(); err != nil {
		return fmt.Errorf("updating entry: %w", err)
	}
	a.logger.Printf("Converted legacy HEIC photo %s to JPEG (%d bytes)", e.ID, size)
	return nil
}
