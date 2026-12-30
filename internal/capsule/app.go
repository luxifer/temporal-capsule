// Package capsule implements the Temporal Capsule collect mode:
// PocketBase storage (SQLite), cookie/recovery-link authentication,
// strict redaction, memories CRUD, dual confirmation and atomic sealing.
package capsule

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/daos"

	"temporal-capsule/internal/backup"
	"temporal-capsule/internal/config"
	"temporal-capsule/internal/httpx"
	"temporal-capsule/internal/media"
)

const (
	cookieName          = "capsule_session"
	sessionMaxAgeSec    = 365 * 24 * 3600
	sessionDuration     = 365 * 24 * time.Hour
	maxProfiles         = 2
	minTokenBytes       = 32
	idBytes             = 12
	backupTimeout       = 10 * time.Minute
	maxSealDuration     = 20 * time.Minute
	internalErrorDetail = "Internal error."
)

var (
	errSealed        = errors.New("capsule sealed")
	errCapsuleFull   = errors.New("capsule full")
	errNotReady      = errors.New("capsule not ready")
	errNotFound      = errors.New("not found")
	errAlreadySealed = errors.New("already sealed")
)

// App is the collect-mode application.
type App struct {
	cfg      config.Config
	logger   *log.Logger
	pb       *core.BaseApp
	distFS   fs.FS
	tools    media.Tools
	backups  *backup.Manager
	handler  http.Handler
	mediaDir string

	capsuleToken   string
	capsuleCreated string

	mu     sync.Mutex // serializes all writes (transactions)
	sealMu sync.Mutex // serializes sealing operations

	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgWG     sync.WaitGroup
}

// New initializes (or reopens) the capsule in cfg.DataDir and prepares the HTTP handler.
// distFS is the content of web/dist (embedded in production).
func New(cfg config.Config, distFS fs.FS, logger *log.Logger) (*App, error) {
	if distFS == nil {
		return nil, errors.New("web/dist unavailable")
	}
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}

	for _, d := range []string{cfg.DataDir, filepath.Join(cfg.DataDir, "media"), filepath.Join(cfg.DataDir, "archive"), filepath.Join(cfg.DataDir, "backups")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return nil, fmt.Errorf("creating directory %s: %w", d, err)
		}
	}

	pb := core.NewBaseApp(core.BaseAppConfig{
		DataDir:          cfg.DataDir,
		DataMaxOpenConns: 10,
		DataMaxIdleConns: 10,
		LogsMaxOpenConns: 2,
		LogsMaxIdleConns: 2,
	})
	if err := pb.Bootstrap(); err != nil {
		return nil, fmt.Errorf("PocketBase initialization: %w", err)
	}

	a := &App{
		cfg:      cfg,
		logger:   logger,
		pb:       pb,
		distFS:   distFS,
		tools:    media.Detect(),
		mediaDir: filepath.Join(cfg.DataDir, "media"),
	}

	s, err := a.ensureInitialized()
	if err != nil {
		_ = pb.ResetBootstrapState()
		return nil, fmt.Errorf("capsule initialization: %w", err)
	}
	a.capsuleToken = s.CapsuleToken
	a.capsuleCreated = s.CreatedAt

	// Normalize legacy HEIC/HEIF photos before the HTTP handler is built (and
	// therefore before the server listens). Failures are logged, never fatal.
	a.migrateLegacyHEICPhotos()

	a.backups = backup.New(cfg.DataDir, cfg.BackupPassword, a.snapshotDB, logger)
	a.handler = a.buildHandler()

	// Contractual startup logs.
	logger.Printf("Capsule ready: %s/c/%s/", cfg.PublicURL, a.capsuleToken)
	if s.Sealed == 1 {
		a.logSealed(s)
	}

	if a.backups.Enabled() {
		a.bgCtx, a.bgCancel = context.WithCancel(context.Background())
		a.bgWG.Add(1)
		go func() {
			defer a.bgWG.Done()
			a.backups.Run(a.bgCtx)
		}()
	}

	return a, nil
}

// Close stops background tasks and closes the database.
func (a *App) Close() error {
	if a == nil {
		return nil
	}
	if a.bgCancel != nil {
		a.bgCancel()
		a.bgWG.Wait()
		a.bgCancel = nil
	}
	if a.pb != nil {
		err := a.pb.ResetBootstrapState()
		a.pb = nil
		return err
	}
	return nil
}

// Handler returns the complete HTTP handler (with security headers).
func (a *App) Handler() http.Handler {
	return a.handler
}

// CapsuleToken exposes the capsule token (for tests and tools).
func (a *App) CapsuleToken() string {
	return a.capsuleToken
}

func (a *App) db() *dbx.DB {
	return a.pb.DB()
}

// withTx runs fn in a SQLite transaction while serializing writes.
func (a *App) withTx(fn func(tx dbx.Builder) error) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.txLocked(fn)
}

// txLocked runs fn in a transaction; the caller MUST hold a.mu.
func (a *App) txLocked(fn func(tx dbx.Builder) error) error {
	return a.pb.Dao().RunInTransaction(func(txDao *daos.Dao) error {
		return fn(txDao.DB())
	})
}

// --- Tokens and identifiers ---

func newToken(nBytes int) (string, error) {
	if nBytes < 1 {
		nBytes = minTokenBytes
	}
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// newTokenMust generates a random token (32 bytes by default, base64url without padding).
func newTokenMust(nBytes int) string {
	tok, err := newToken(nBytes)
	if err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	return tok
}

func newID() string {
	return newTokenMust(idBytes)
}

func hashToken(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

// tokensEqual compares two tokens in constant time.
func tokensEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (a *App) validCapsuleToken(tok string) bool {
	return tok != "" && tokensEqual(tok, a.capsuleToken)
}

// --- URLs ---

func (a *App) openingURL(openingToken string) string {
	if a.cfg.OpeningPublicURL != "" {
		return a.cfg.OpeningPublicURL + "/" + openingToken + "/"
	}
	return "/" + openingToken + "/"
}

func (a *App) downloadURL(s capsuleSettings) string {
	return a.cfg.PublicURL + "/d/" + s.DownloadToken + "/" + s.ArchiveFilename
}

// publicBase returns the public base URL to use for absolute redirects.
// An explicit PUBLIC_URL takes precedence; otherwise X-Forwarded-Proto/Host is honored.
func (a *App) publicBase(r *http.Request) string {
	if a.cfg.PublicURLSet {
		return a.cfg.PublicURL
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if xf := firstForwarded(r.Header.Get("X-Forwarded-Proto")); xf != "" {
		scheme = strings.ToLower(xf)
	}
	host := r.Host
	if xh := firstForwarded(r.Header.Get("X-Forwarded-Host")); xh != "" {
		host = xh
	}
	return scheme + "://" + host
}

func firstForwarded(v string) string {
	if v == "" {
		return ""
	}
	first, _, _ := strings.Cut(v, ",")
	return strings.TrimSpace(first)
}

// isSecureRequest determines the cookie Secure attribute: PUBLIC_URL https or X-Forwarded-Proto https.
func (a *App) isSecureRequest(r *http.Request) bool {
	if strings.HasPrefix(strings.ToLower(a.cfg.PublicURL), "https://") {
		return true
	}
	if firstForwarded(r.Header.Get("X-Forwarded-Proto")) == "https" {
		return true
	}
	return r.TLS != nil
}

// --- Routes ---

func (a *App) buildHandler() http.Handler {
	mux := http.NewServeMux()

	// Health, robots, root.
	mux.HandleFunc("GET /healthz", a.handleHealthz)
	mux.HandleFunc("GET /robots.txt", a.handleRobots)

	// Embedded front (web/dist) under /c/<token>/.
	mux.HandleFunc("GET /c/{token}", a.handleFrontRoot)
	mux.HandleFunc("GET /c/{token}/{path...}", a.handleFrontFile)

	// Capsule API.
	mux.HandleFunc("GET /api/capsule/{token}/state", a.handleState)
	mux.HandleFunc("POST /api/capsule/{token}/register", a.handleRegister)
	mux.HandleFunc("GET /api/capsule/{token}/timeline", a.handleTimeline)
	mux.HandleFunc("POST /api/capsule/{token}/entries", a.handleCreateEntry)
	mux.HandleFunc("PUT /api/capsule/{token}/entries/{id}", a.handleUpdateEntry)
	mux.HandleFunc("DELETE /api/capsule/{token}/entries/{id}", a.handleDeleteEntry)
	mux.HandleFunc("GET /api/capsule/{token}/media/{id}", a.handleMedia)
	mux.HandleFunc("POST /api/capsule/{token}/ready", a.handleReady)
	mux.HandleFunc("POST /api/capsule/{token}/seal", a.handleSeal)
	mux.HandleFunc("POST /api/capsule/{token}/backups", a.handleCreateBackup)
	mux.HandleFunc("GET /api/capsule/{token}/backups/latest", a.handleLatestBackup)

	// Recovery link.
	mux.HandleFunc("GET /recover/{recoveryToken}", a.handleRecover)

	// Public secret download of the sealed ZIP.
	mux.HandleFunc("GET /d/{downloadToken}/{filename}", a.handleDownload)

	// No default PocketBase route is mounted: any unknown /api/ stays a neutral JSON 404.
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		httpx.WriteError(w, http.StatusNotFound, "not_found", "Resource not found.")
	})

	// Any other route (including "/") → neutral 404, without listing.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		httpx.Neutral404(w)
	})

	return httpx.SecurityHeaders(mux)
}

// --- Error helpers ---

func (a *App) internalError(w http.ResponseWriter, err error) {
	if err != nil {
		a.logger.Printf("Internal error: %v", err)
	}
	httpx.WriteError(w, http.StatusInternalServerError, "internal_error", internalErrorDetail)
}

func writeUnauthorized(w http.ResponseWriter) {
	httpx.WriteError(w, http.StatusUnauthorized, "unauthorized", "Authentication required.")
}

func writeAPINotFound(w http.ResponseWriter) {
	httpx.WriteError(w, http.StatusNotFound, "not_found", "Resource not found.")
}

func writeSealed(w http.ResponseWriter) {
	httpx.WriteError(w, http.StatusConflict, "sealed", "The capsule is already sealed.")
}

// --- Cookie authentication ---

func (a *App) setSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   sessionMaxAgeSec,
		Expires:  time.Now().Add(sessionDuration),
		HttpOnly: true,
		Secure:   a.isSecureRequest(r),
		SameSite: http.SameSiteLaxMode,
	})
}

// authenticate returns the profile associated with the valid session cookie, or nil.
func (a *App) authenticate(r *http.Request) *Profile {
	c, err := r.Cookie(cookieName)
	if err != nil || c.Value == "" || len(c.Value) > 512 {
		return nil
	}
	var p Profile
	err = a.db().NewQuery(`SELECT p.id, p.name, p.timezone, p.ready, p.created_at
		FROM sessions s JOIN profiles p ON p.id = s.profile_id
		WHERE s.token_hash = {:h} AND s.expires_at_ns > {:now}`).
		Bind(dbx.Params{"h": hashToken(c.Value), "now": time.Now().UTC().UnixNano()}).
		One(&p)
	if err != nil {
		return nil
	}
	return &p
}
