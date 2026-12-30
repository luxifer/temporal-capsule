// Package backup generates the AES-256 encrypted intermediate backups
// (WinZip AE-2 ZIP, readable by 7-Zip): SQLite database (consistent snapshot) + media.
// Already sealed archives and the backups themselves are excluded.
package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	yzip "github.com/yeka/zip"

	"temporal-capsule/internal/config"
)

const (
	// Keep is the number of backups retained.
	Keep = 7
	// Interval is the periodicity of automatic backups.
	Interval = 24 * time.Hour
	// FormatName documents the encrypted ZIP format.
	FormatName = "temporal-capsule-backup-v1"
)

var (
	// ErrNotConfigured is returned when BACKUP_PASSWORD is empty.
	ErrNotConfigured = errors.New("backups not configured")
	// ErrNoBackup is returned when no backup exists.
	ErrNoBackup = errors.New("no backup available")
)

// Info describes a backup.
type Info struct {
	Filename  string `json:"filename"`
	SizeBytes int64  `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
}

// Manager handles creation, rotation and reading of backups.
type Manager struct {
	dataDir  string
	password string
	keep     int
	logger   *log.Logger
	snapshot func(ctx context.Context, dst string) error
	now      func() time.Time

	mu sync.Mutex
}

// New creates a Manager. snapshot must write a consistent snapshot of the database to dst
// (dst does not exist yet). logger may be nil.
func New(dataDir, password string, snapshot func(ctx context.Context, dst string) error, logger *log.Logger) *Manager {
	return &Manager{
		dataDir:  dataDir,
		password: password,
		keep:     Keep,
		logger:   logger,
		snapshot: snapshot,
		now:      time.Now,
	}
}

// Enabled indicates whether a backup password is configured.
func (m *Manager) Enabled() bool {
	return m != nil && m.password != ""
}

// Dir returns the backups directory.
func (m *Manager) Dir() string {
	return filepath.Join(m.dataDir, "backups")
}

func (m *Manager) mediaDir() string {
	return filepath.Join(m.dataDir, "media")
}

// Create immediately generates an encrypted backup, applies rotation (latest 7)
// and returns its metadata. The password is never logged.
func (m *Manager) Create(ctx context.Context) (Info, error) {
	var info Info
	if !m.Enabled() {
		return info, ErrNotConfigured
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if err := os.MkdirAll(m.Dir(), 0o755); err != nil {
		return info, fmt.Errorf("backups directory: %w", err)
	}

	ts := m.now().UTC().Truncate(time.Second)
	filename := "backup-" + ts.Format("20060102-150405") + ".zip"
	finalPath := filepath.Join(m.Dir(), filename)

	// 1) Consistent snapshot of the database.
	snapFile, err := os.CreateTemp(m.Dir(), ".snapshot-*.db")
	if err != nil {
		return info, fmt.Errorf("snapshot temp file: %w", err)
	}
	snapPath := snapFile.Name()
	_ = snapFile.Close()
	_ = os.Remove(snapPath) // VACUUM INTO requires a non-existent target
	defer os.Remove(snapPath)
	if err := m.snapshot(ctx, snapPath); err != nil {
		return info, fmt.Errorf("database snapshot: %w", err)
	}

	// 2) Encrypted ZIP into a temporary file then atomic rename.
	tmpFile, err := os.CreateTemp(m.Dir(), ".tmp-backup-*.zip")
	if err != nil {
		return info, fmt.Errorf("backup temp file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if err := m.writeEncryptedZip(ctx, tmpFile, snapPath, ts); err != nil {
		return info, err
	}
	if err := tmpFile.Sync(); err != nil {
		return info, fmt.Errorf("backup sync: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return info, fmt.Errorf("backup close: %w", err)
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, finalPath); err != nil {
		return info, fmt.Errorf("backup publish: %w", err)
	}
	cleanupTmp = false

	st, err := os.Stat(finalPath)
	if err != nil {
		return info, fmt.Errorf("backup stat: %w", err)
	}
	info = Info{Filename: filename, SizeBytes: st.Size(), CreatedAt: config.FormatTime(ts)}

	if err := m.rotate(); err != nil && m.logger != nil {
		m.logger.Printf("Backup rotation: %v", err)
	}
	return info, nil
}

func (m *Manager) writeEncryptedZip(ctx context.Context, out io.Writer, snapPath string, ts time.Time) error {
	zw := yzip.NewWriter(out)

	manifest := struct {
		Format     string   `json:"format"`
		CreatedAt  string   `json:"createdAt"`
		Encryption string   `json:"encryption"`
		Contents   []string `json:"contents"`
		Excludes   []string `json:"excludes"`
		Note       string   `json:"note"`
	}{
		Format:     FormatName,
		CreatedAt:  config.FormatTime(ts),
		Encryption: "AES-256 (WinZip AE-2, 7-Zip compatible)",
		Contents:   []string{"manifest.json", "data.db", "media/*"},
		Excludes:   []string{"archive/ (sealed archives)", "backups/ (backups)"},
		Note:       "The database is a consistent snapshot (VACUUM INTO). Media files are the raw uploaded files.",
	}
	mb, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		_ = zw.Close()
		return err
	}

	addFile := func(name, diskPath string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		src, err := os.Open(diskPath)
		if err != nil {
			return fmt.Errorf("reading %s: %w", name, err)
		}
		defer src.Close()
		fw, err := zw.Encrypt(name, m.password, yzip.AES256Encryption)
		if err != nil {
			return fmt.Errorf("encrypting %s: %w", name, err)
		}
		if _, err := io.Copy(fw, src); err != nil {
			return fmt.Errorf("copying %s: %w", name, err)
		}
		return nil
	}
	addBytes := func(name string, data []byte) error {
		fw, err := zw.Encrypt(name, m.password, yzip.AES256Encryption)
		if err != nil {
			return fmt.Errorf("encrypting %s: %w", name, err)
		}
		_, err = fw.Write(data)
		return err
	}

	if err := addBytes("manifest.json", mb); err != nil {
		_ = zw.Close()
		return err
	}
	if err := addFile("data.db", snapPath); err != nil {
		_ = zw.Close()
		return err
	}

	entries, err := os.ReadDir(m.mediaDir())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		_ = zw.Close()
		return fmt.Errorf("reading media: %w", err)
	}
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue // ignore temporary files
		}
		if err := addFile("media/"+e.Name(), filepath.Join(m.mediaDir(), e.Name())); err != nil {
			_ = zw.Close()
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return fmt.Errorf("finalizing backup: %w", err)
	}
	return nil
}

// rotate keeps only the m.keep most recent backups (name order = chronological order).
func (m *Manager) rotate() error {
	entries, err := os.ReadDir(m.Dir())
	if err != nil {
		return err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		n := e.Name()
		if strings.HasPrefix(n, "backup-") && strings.HasSuffix(n, ".zip") {
			names = append(names, n)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	var firstErr error
	for i := m.keep; i < len(names); i++ {
		if err := os.Remove(filepath.Join(m.Dir(), names[i])); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Latest returns the metadata of the most recent backup.
func (m *Manager) Latest() (Info, string, error) {
	var info Info
	if !m.Enabled() {
		return info, "", ErrNotConfigured
	}
	entries, err := os.ReadDir(m.Dir())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return info, "", ErrNoBackup
		}
		return info, "", err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		n := e.Name()
		if strings.HasPrefix(n, "backup-") && strings.HasSuffix(n, ".zip") {
			names = append(names, n)
		}
	}
	if len(names) == 0 {
		return info, "", ErrNoBackup
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	path := filepath.Join(m.Dir(), names[0])
	st, err := os.Stat(path)
	if err != nil {
		return info, "", err
	}
	info = Info{Filename: names[0], SizeBytes: st.Size(), CreatedAt: config.FormatTime(st.ModTime().UTC().Truncate(time.Second))}
	return info, path, nil
}

// Run performs a backup at startup then every 24 h until the context is cancelled.
// Errors are logged without ever revealing the password.
func (m *Manager) Run(ctx context.Context) {
	if !m.Enabled() {
		return
	}
	m.runOnce(ctx)
	ticker := time.NewTicker(Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.runOnce(ctx)
		}
	}
}

func (m *Manager) runOnce(ctx context.Context) {
	info, err := m.Create(ctx)
	if err != nil {
		if ctx.Err() == nil && m.logger != nil {
			m.logger.Printf("Encrypted backup failed: %v", err)
		}
		return
	}
	if m.logger != nil {
		m.logger.Printf("Encrypted backup created: backups/%s (%d bytes)", info.Filename, info.SizeBytes)
	}
}
