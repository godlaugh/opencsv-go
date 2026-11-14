//go:build opencsv_browser_test

package bytesource

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestBrowserRangeCreationFailureCleanup(t *testing.T) {
	for _, stage := range []string{"directory", "data-create", "data-size", "available-create", "available-size", "manifest"} {
		for _, failure := range []error{syscall.ENOSPC, syscall.EACCES} {
			t.Run(stage+"/"+failure.Error(), func(t *testing.T) {
				root := t.TempDir()
				var observed BrowserTestRangeCreationState
				var partialManifest []byte
				var manifestErr error
				calls := 0
				source, err := NewBrowserTestRangeCreationFault(root, BlockBytes+1, stage, failure, func(state BrowserTestRangeCreationState) {
					observed = state
					calls++
					if stage == "manifest" {
						partialManifest, manifestErr = os.ReadFile(filepath.Join(state.Dir, "owner.json"))
					}
				})
				if source != nil || !errors.Is(err, ErrStorage) || !errors.Is(err, failure) || calls != 1 {
					t.Fatal(source, err, calls)
				}
				if observed.Stage != stage {
					t.Fatal(observed)
				}
				if stage == "manifest" && (manifestErr != nil || len(partialManifest) != 3) {
					t.Fatal("partial manifest missing", manifestErr)
				}
				wantFiles := map[string]int{"directory": 0, "data-create": 0, "data-size": 1, "available-create": 1, "available-size": 2, "manifest": 2}[stage]
				if len(observed.Files) != wantFiles {
					t.Fatal("wrong failure boundary", len(observed.Files), wantFiles)
				}
				for _, file := range observed.Files {
					if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
						t.Fatal("creation leaked descriptor", err)
					}
				}
				entries, err := os.ReadDir(root)
				if err != nil || len(entries) != 0 {
					t.Fatal("creation leaked owned storage", entries, err)
				}
				retried, err := NewRanges(root, BlockBytes+1)
				if err != nil {
					t.Fatal(err)
				}
				if err := retried.Close(); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
