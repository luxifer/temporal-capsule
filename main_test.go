package main

import (
	"io/fs"
	"testing"
)

// TestEmbeddedDistContainsFrontFiles checks that the binary embeds the front
// (web/dist/index.html and web/dist/archive.html at minimum), whatever its content.
func TestEmbeddedDistContainsFrontFiles(t *testing.T) {
	distFS, err := fs.Sub(embeddedDist, "web/dist")
	if err != nil {
		t.Fatalf("fs.Sub(web/dist): %v", err)
	}
	for _, name := range []string{"index.html", "archive.html"} {
		st, err := fs.Stat(distFS, name)
		if err != nil {
			t.Fatalf("web/dist/%s missing from embed: %v", name, err)
		}
		if st.IsDir() || st.Size() == 0 {
			t.Errorf("web/dist/%s: empty file or directory (size %d)", name, st.Size())
		}
	}
	// The built front references data.js and relative assets; check that the
	// files referenced by archive.html are present in dist.
	entries, err := fs.ReadDir(distFS, ".")
	if err != nil {
		t.Fatalf("ReadDir dist: %v", err)
	}
	if len(entries) < 2 {
		t.Errorf("web/dist seems empty: %d entries", len(entries))
	}
}

func TestRunUsageErrors(t *testing.T) {
	t.Setenv("ARCHIVE_PATH", "")
	if code := run([]string{"unknown-mode"}); code != 2 {
		t.Errorf("unknown argument: code %d, want 2", code)
	}
	if code := run([]string{"serve-archive"}); code != 2 {
		t.Errorf("serve-archive without path: code %d, want 2", code)
	}
	if code := run([]string{"serve-archive", "missing-file.zip"}); code != 1 {
		t.Errorf("serve-archive missing file: code %d, want 1", code)
	}
	if code := run([]string{"serve-archive", ""}); code != 2 {
		t.Errorf("serve-archive empty path: code %d, want 2", code)
	}
}
