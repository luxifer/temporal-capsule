package capsule

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/pocketbase/dbx"

	"temporal-capsule/internal/config"
)

// SQL schema managed by the application in the PocketBase SQLite database.
// All statements are idempotent (CREATE ... IF NOT EXISTS).
var schemaStatements = []string{
	`CREATE TABLE IF NOT EXISTS capsule_settings (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		capsule_token TEXT NOT NULL UNIQUE,
		created_at TEXT NOT NULL,
		sealed INTEGER NOT NULL DEFAULT 0,
		sealed_at TEXT NOT NULL DEFAULT '',
		download_token TEXT NOT NULL DEFAULT '',
		opening_token TEXT NOT NULL DEFAULT '',
		sha256 TEXT NOT NULL DEFAULT '',
		size_bytes INTEGER NOT NULL DEFAULT 0,
		archive_filename TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE TABLE IF NOT EXISTS profiles (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		timezone TEXT NOT NULL,
		ready INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS sessions (
		token_hash TEXT PRIMARY KEY,
		profile_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		expires_at_ns INTEGER NOT NULL,
		FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
	)`,
	`CREATE INDEX IF NOT EXISTS idx_sessions_profile ON sessions (profile_id)`,
	`CREATE TABLE IF NOT EXISTS recovery_tokens (
		token_hash TEXT PRIMARY KEY,
		profile_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
	)`,
	`CREATE INDEX IF NOT EXISTS idx_recovery_profile ON recovery_tokens (profile_id)`,
	`CREATE TABLE IF NOT EXISTS entries (
		id TEXT PRIMARY KEY,
		profile_id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('text','photo','audio')),
		body TEXT NOT NULL DEFAULT '',
		timezone TEXT NOT NULL,
		created_at TEXT NOT NULL,
		created_at_ns INTEGER NOT NULL,
		updated_at TEXT NOT NULL,
		media_file TEXT NOT NULL DEFAULT '',
		media_mime TEXT NOT NULL DEFAULT '',
		media_size INTEGER NOT NULL DEFAULT 0,
		duration_ms INTEGER NOT NULL DEFAULT 0,
		FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
	)`,
	`CREATE INDEX IF NOT EXISTS idx_entries_created ON entries (created_at_ns, id)`,
	`CREATE INDEX IF NOT EXISTS idx_entries_profile ON entries (profile_id)`,
	// Defense in depth: never more than 2 profiles, even with an application bug.
	`CREATE TRIGGER IF NOT EXISTS profiles_max_two BEFORE INSERT ON profiles
		WHEN (SELECT COUNT(*) FROM profiles) >= 2
		BEGIN
			SELECT RAISE(ABORT, 'capsule_full');
		END`,
}

type capsuleSettings struct {
	CapsuleToken    string `db:"capsule_token"`
	CreatedAt       string `db:"created_at"`
	Sealed          int    `db:"sealed"`
	SealedAt        string `db:"sealed_at"`
	DownloadToken   string `db:"download_token"`
	OpeningToken    string `db:"opening_token"`
	SHA256          string `db:"sha256"`
	SizeBytes       int64  `db:"size_bytes"`
	ArchiveFilename string `db:"archive_filename"`
}

// Profile is a capsule profile (2 maximum).
type Profile struct {
	ID        string `db:"id"`
	Name      string `db:"name"`
	Timezone  string `db:"timezone"`
	Ready     int    `db:"ready"`
	CreatedAt string `db:"created_at"`
}

// Entry is a memory stored in the database (optional media referenced by MediaFile).
type Entry struct {
	ID          string `db:"id"`
	ProfileID   string `db:"profile_id"`
	Kind        string `db:"kind"`
	Body        string `db:"body"`
	Timezone    string `db:"timezone"`
	CreatedAt   string `db:"created_at"`
	CreatedAtNS int64  `db:"created_at_ns"`
	UpdatedAt   string `db:"updated_at"`
	MediaFile   string `db:"media_file"`
	MediaMime   string `db:"media_mime"`
	MediaSize   int64  `db:"media_size"`
	DurationMs  int64  `db:"duration_ms"`
	AuthorName  string `db:"author_name"`
}

func initSchema(q dbx.Builder) error {
	for _, stmt := range schemaStatements {
		if _, err := q.NewQuery(stmt).Execute(); err != nil {
			return fmt.Errorf("schema initialization: %w", err)
		}
	}
	return nil
}

const settingsSelect = `SELECT capsule_token, created_at, sealed, sealed_at, download_token, opening_token, sha256, size_bytes, archive_filename FROM capsule_settings WHERE id = 1`

func loadSettings(q dbx.Builder) (capsuleSettings, error) {
	var s capsuleSettings
	err := q.NewQuery(settingsSelect).One(&s)
	return s, err
}

func (a *App) settings() (capsuleSettings, error) {
	return loadSettings(a.db())
}

func countProfiles(q dbx.Builder) (int, error) {
	var n int
	err := q.NewQuery(`SELECT COUNT(*) FROM profiles`).Row(&n)
	return n, err
}

const profileSelect = `SELECT id, name, timezone, ready, created_at FROM profiles`

func listProfiles(q dbx.Builder) ([]Profile, error) {
	var ps []Profile
	err := q.NewQuery(profileSelect + ` ORDER BY created_at ASC, id ASC`).All(&ps)
	return ps, err
}

func profileByID(q dbx.Builder, id string) (Profile, error) {
	var p Profile
	err := q.NewQuery(profileSelect + ` WHERE id = {:id}`).Bind(dbx.Params{"id": id}).One(&p)
	return p, err
}

const entrySelect = `SELECT e.id, e.profile_id, e.kind, e.body, e.timezone, e.created_at, e.created_at_ns, e.updated_at,
	e.media_file, e.media_mime, e.media_size, e.duration_ms, p.name AS author_name
	FROM entries e JOIN profiles p ON p.id = e.profile_id`

func listEntries(q dbx.Builder) ([]Entry, error) {
	var es []Entry
	err := q.NewQuery(entrySelect + ` ORDER BY e.created_at_ns ASC, e.id ASC`).All(&es)
	return es, err
}

func entryByID(q dbx.Builder, id string) (Entry, error) {
	var e Entry
	err := q.NewQuery(entrySelect + ` WHERE e.id = {:id}`).Bind(dbx.Params{"id": id}).One(&e)
	return e, err
}

// ensureInitialized creates the schema if needed and the capsule (random token ≥ 32 bytes)
// on first startup. Idempotent: subsequent startups reload the same token.
func (a *App) ensureInitialized() (capsuleSettings, error) {
	var out capsuleSettings
	err := a.withTx(func(tx dbx.Builder) error {
		if err := initSchema(tx); err != nil {
			return err
		}
		s, err := loadSettings(tx)
		if err == nil {
			out = s
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		tok := newTokenMust(32)
		now := config.FormatTime(time.Now().UTC().Truncate(time.Second))
		if _, err := tx.NewQuery(`INSERT INTO capsule_settings (id, capsule_token, created_at) VALUES (1, {:t}, {:c})`).
			Bind(dbx.Params{"t": tok, "c": now}).Execute(); err != nil {
			return err
		}
		s, err = loadSettings(tx)
		if err != nil {
			return err
		}
		out = s
		return nil
	})
	return out, err
}

// snapshotDB writes a consistent snapshot of the SQLite database to dst (VACUUM INTO).
func (a *App) snapshotDB(ctx context.Context, dst string) error {
	_, err := a.db().NewQuery(`VACUUM INTO {:p}`).Bind(dbx.Params{"p": dst}).WithContext(ctx).Execute()
	return err
}
