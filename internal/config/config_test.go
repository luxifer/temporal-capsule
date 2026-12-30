package config

import (
	"testing"
	"time"
)

func envFrom(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(envFrom(map[string]string{}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PublicURL != "http://localhost:8090" || cfg.PublicURLSet {
		t.Errorf("default PUBLIC_URL: %q (set=%v)", cfg.PublicURL, cfg.PublicURLSet)
	}
	if cfg.OpeningPublicURL != "" {
		t.Errorf("default OPENING_PUBLIC_URL: %q", cfg.OpeningPublicURL)
	}
	if cfg.OpenAtText() != "2027-12-25T18:00:00Z" || cfg.OpenAt.Location() != time.UTC {
		t.Errorf("default OPEN_AT: %q", cfg.OpenAtText())
	}
	if cfg.DataDir != "./data" {
		t.Errorf("default DATA_DIR: %q", cfg.DataDir)
	}
	if cfg.Port != "8090" {
		t.Errorf("default PORT: %q", cfg.Port)
	}
	if cfg.BackupPassword != "" || cfg.BackupEnabled() {
		t.Errorf("default BACKUP_PASSWORD not empty")
	}
	if cfg.ArchivePath != "" {
		t.Errorf("default ARCHIVE_PATH: %q", cfg.ArchivePath)
	}
}

func TestLoadCustomAndNormalization(t *testing.T) {
	cfg, err := Load(envFrom(map[string]string{
		"PUBLIC_URL":         "  https://temporal-capsule.luxifer.fr/// ",
		"OPENING_PUBLIC_URL": "https://opening.temporal-capsule.luxifer.fr/",
		"OPEN_AT":            "2027-12-25T20:00:00+02:00",
		"DATA_DIR":           "/data",
		"PORT":               "9000",
		"BACKUP_PASSWORD":    "  password with spaces & symbols  ",
		"ARCHIVE_PATH":       " /archives/capsule.zip ",
	}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PublicURL != "https://temporal-capsule.luxifer.fr" || !cfg.PublicURLSet {
		t.Errorf("PUBLIC_URL: %q (set=%v)", cfg.PublicURL, cfg.PublicURLSet)
	}
	if cfg.OpeningPublicURL != "https://opening.temporal-capsule.luxifer.fr" {
		t.Errorf("OPENING_PUBLIC_URL: %q", cfg.OpeningPublicURL)
	}
	if cfg.OpenAtText() != "2027-12-25T18:00:00Z" || cfg.OpenAt.Location() != time.UTC {
		t.Errorf("expected OPEN_AT converted to UTC: %q", cfg.OpenAtText())
	}
	if cfg.DataDir != "/data" || cfg.Port != "9000" {
		t.Errorf("DATA_DIR/PORT: %q / %q", cfg.DataDir, cfg.Port)
	}
	if cfg.BackupPassword != "  password with spaces & symbols  " {
		t.Errorf("BACKUP_PASSWORD must not be trimmed: %q", cfg.BackupPassword)
	}
	if cfg.ArchivePath != "/archives/capsule.zip" {
		t.Errorf("ARCHIVE_PATH: %q", cfg.ArchivePath)
	}

	// PUBLIC_URL absent with custom PORT -> default on that port.
	cfg, err = Load(envFrom(map[string]string{"PORT": "7777"}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.PublicURL != "http://localhost:7777" || cfg.PublicURLSet {
		t.Errorf("default PUBLIC_URL with PORT=7777: %q", cfg.PublicURL)
	}
}

func TestLoadErrors(t *testing.T) {
	bad := []map[string]string{
		{"PORT": "abc"},
		{"PORT": "0"},
		{"PORT": "70000"},
		{"PUBLIC_URL": "ftp://example.org"},
		{"PUBLIC_URL": "capsule.example.test"},
		{"PUBLIC_URL": "http://"},
		{"PUBLIC_URL": "https://example.org/?x=1"},
		{"OPENING_PUBLIC_URL": "not-a-url"},
		{"OPENING_PUBLIC_URL": "https://example.org/#frag"},
		{"OPEN_AT": "tomorrow"},
		{"OPEN_AT": "2027-12-25"},
		{"OPEN_AT": "2027-12-25T18:00:00"},
	}
	for _, env := range bad {
		if _, err := Load(envFrom(env)); err == nil {
			t.Errorf("Load(%v) should have failed", env)
		}
	}
}

func TestFormatTime(t *testing.T) {
	paris, err := time.LoadLocation("Europe/Paris")
	if err != nil {
		t.Fatalf("LoadLocation: %v", err)
	}
	cases := []struct {
		in   time.Time
		want string
	}{
		{time.Date(2027, 12, 25, 18, 0, 0, 0, time.UTC), "2027-12-25T18:00:00Z"},
		{time.Date(2027, 12, 25, 19, 0, 0, 0, paris), "2027-12-25T18:00:00Z"},
		{time.Date(2027, 3, 1, 12, 0, 0, 123000000, time.UTC), "2027-03-01T12:00:00.123Z"},
		{time.Date(2027, 3, 1, 12, 0, 0, 123456000, paris), "2027-03-01T11:00:00.123456Z"},
	}
	for _, tc := range cases {
		if got := FormatTime(tc.in); got != tc.want {
			t.Errorf("FormatTime(%v) = %q, expected %q", tc.in, got, tc.want)
		}
	}
}
