// Single "capsule" binary of Temporal Capsule.
//
//	capsule                          collect mode (PocketBase + API + embedded front)
//	capsule serve-archive <zip>      read-only mode (or ARCHIVE_PATH env variable)
package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata"

	"temporal-capsule/internal/archive"
	"temporal-capsule/internal/capsule"
	"temporal-capsule/internal/config"
)

// The front is built into web/dist by the frontend lot and embedded here.
//
//go:embed all:web/dist
var embeddedDist embed.FS

func main() {
	os.Exit(run(os.Args[1:]))
}

func usage() {
	fmt.Fprintln(os.Stderr, "Usage:")
	fmt.Fprintln(os.Stderr, "  capsule                        starts collect mode (env: PUBLIC_URL, DATA_DIR, PORT, OPEN_AT, BACKUP_PASSWORD...)")
	fmt.Fprintln(os.Stderr, "  capsule serve-archive <zip>    serves a sealed archive read-only (or path via ARCHIVE_PATH)")
}

func run(args []string) int {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Configuration error:", err)
		return 1
	}
	// Logs without prefix: the contractual lines (CONTRACT.md 4.3) are emitted verbatim.
	logger := log.New(os.Stdout, "", 0)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Read-only mode: no PocketBase, no DATA_DIR.
	if len(args) > 0 && args[0] == "serve-archive" {
		zipPath := cfg.ArchivePath
		if len(args) > 1 && args[1] != "" {
			zipPath = args[1]
		}
		if zipPath == "" {
			fmt.Fprintln(os.Stderr, "Error: missing ZIP path (capsule serve-archive <path.zip> or ARCHIVE_PATH).")
			return 2
		}
		arch, err := archive.OpenArchive(zipPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Error opening archive:", err)
			return 1
		}
		defer arch.Close()

		logger.Printf("Archive served: %s/%s/", cfg.PublicURL, arch.Token)
		if err := serveHTTP(ctx, cfg.Port, arch.Handler(), logger, "HTTP listening on :"+cfg.Port+" (read-only archive)"); err != nil {
			fmt.Fprintln(os.Stderr, "Server error:", err)
			return 1
		}
		return 0
	}

	if len(args) > 0 {
		usage()
		return 2
	}

	// Collect mode.
	distFS, err := fs.Sub(embeddedDist, "web/dist")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error: embedded web/dist not found:", err)
		return 1
	}
	app, err := capsule.New(cfg, distFS, logger)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Error initializing capsule:", err)
		return 1
	}
	defer func() {
		if err := app.Close(); err != nil {
			logger.Printf("Error while closing: %v", err)
		}
	}()

	if err := serveHTTP(ctx, cfg.Port, app.Handler(), logger, "HTTP listening on :"+cfg.Port+" (data: "+cfg.DataDir+", opening: "+cfg.OpenAtText()+")"); err != nil {
		fmt.Fprintln(os.Stderr, "Server error:", err)
		return 1
	}
	return 0
}

// serveHTTP listens on :<port> and shuts down cleanly when ctx is cancelled.
func serveHTTP(ctx context.Context, port string, handler http.Handler, logger *log.Logger, listenMsg string) error {
	ln, err := net.Listen("tcp", ":"+port)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	errCh := make(chan error, 1)
	logger.Print(listenMsg)
	go func() {
		errCh <- srv.Serve(ln)
	}()

	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shCtx)
		if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}
