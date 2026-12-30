// Package config loads and validates the Temporal Capsule configuration
// from environment variables (see CONTRACT.md section 2).
package config

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
	// Embed the IANA timezone database: required in a minimal Docker image
	// (alpine/scratch) to validate and use the contract timezones.
	_ "time/tzdata"
)

const (
	// DefaultPort is the default internal HTTP port.
	DefaultPort = "8090"
	// DefaultOpenAt is the default opening instant (19:00 Paris, 12:00 Mexico City).
	DefaultOpenAt = "2027-12-25T18:00:00Z"
	// DefaultDataDir is the local data directory.
	DefaultDataDir = "./data"
)

// Config groups the whole resolved configuration.
type Config struct {
	// PublicURL is the public base URL without trailing slash.
	PublicURL string
	// PublicURLSet indicates whether PUBLIC_URL was explicitly provided.
	PublicURLSet bool
	// OpeningPublicURL is the public base URL of the static copy (without trailing slash), empty if unset.
	OpeningPublicURL string
	// OpenAt is the opening instant, always in UTC.
	OpenAt time.Time
	// DataDir contains the database, media, archive/ and backups/.
	DataDir string
	// Port is the internal HTTP port (validated string).
	Port string
	// BackupPassword enables AES-256 encrypted backups when non-empty.
	BackupPassword string
	// ArchivePath is the ZIP path for serve-archive mode (optional).
	ArchivePath string
}

// Load reads the configuration through getenv (os.Getenv in production, injectable in tests).
func Load(getenv func(string) string) (Config, error) {
	var cfg Config
	if getenv == nil {
		return cfg, errors.New("getenv nil")
	}

	// PORT
	port := strings.TrimSpace(getenv("PORT"))
	if port == "" {
		port = DefaultPort
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > 65535 {
		return cfg, fmt.Errorf("invalid PORT: %q", port)
	}
	cfg.Port = strconv.Itoa(p)

	// PUBLIC_URL
	cfg.PublicURLSet = false
	publicURL := strings.TrimRight(strings.TrimSpace(getenv("PUBLIC_URL")), "/")
	if publicURL == "" {
		publicURL = "http://localhost:" + cfg.Port
	} else {
		cfg.PublicURLSet = true
	}
	if err := validateBaseURL("PUBLIC_URL", publicURL); err != nil {
		return cfg, err
	}
	cfg.PublicURL = publicURL

	// OPENING_PUBLIC_URL
	openingURL := strings.TrimRight(strings.TrimSpace(getenv("OPENING_PUBLIC_URL")), "/")
	if openingURL != "" {
		if err := validateBaseURL("OPENING_PUBLIC_URL", openingURL); err != nil {
			return cfg, err
		}
	}
	cfg.OpeningPublicURL = openingURL

	// OPEN_AT
	openAtRaw := strings.TrimSpace(getenv("OPEN_AT"))
	if openAtRaw == "" {
		openAtRaw = DefaultOpenAt
	}
	openAt, err := time.Parse(time.RFC3339, openAtRaw)
	if err != nil {
		return cfg, fmt.Errorf("invalid OPEN_AT (RFC3339 expected): %q", openAtRaw)
	}
	cfg.OpenAt = openAt.UTC()

	// DATA_DIR
	dataDir := strings.TrimSpace(getenv("DATA_DIR"))
	if dataDir == "" {
		dataDir = DefaultDataDir
	}
	cfg.DataDir = dataDir

	// BACKUP_PASSWORD: password used as-is (not trimmed).
	cfg.BackupPassword = getenv("BACKUP_PASSWORD")

	// ARCHIVE_PATH: used by serve-archive when the argument is absent.
	cfg.ArchivePath = strings.TrimSpace(getenv("ARCHIVE_PATH"))

	return cfg, nil
}

func validateBaseURL(name, raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("%s invalid: %q", name, raw)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("%s must start with http:// or https://", name)
	}
	if u.Host == "" {
		return fmt.Errorf("%s must contain a host", name)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("%s must not contain a query or fragment", name)
	}
	return nil
}

// OpenAtText returns OPEN_AT in RFC3339 UTC format.
func (c Config) OpenAtText() string {
	return FormatTime(c.OpenAt)
}

// BackupEnabled indicates whether encrypted backups are configured.
func (c Config) BackupEnabled() bool {
	return c.BackupPassword != ""
}

// FormatTime formats an instant in RFC3339 UTC (without unnecessary fraction).
func FormatTime(t time.Time) string {
	t = t.UTC()
	if t.Nanosecond() == 0 {
		return t.Format(time.RFC3339)
	}
	return t.Format(time.RFC3339Nano)
}
