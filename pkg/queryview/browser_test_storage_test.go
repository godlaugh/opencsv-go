//go:build opencsv_browser_test

package queryview

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"strings"
	"testing"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

func TestBrowserNativePermissionSetupFailureCleanup(t *testing.T) {
	root, gates := t.TempDir(), t.TempDir()
	for _, testCase := range []struct {
		keys   int
		parent string
	}{{1, ""}, {0, gates}} {
		store, err := NewBrowserTestStore(context.Background(), root, testCase.keys, "permission-path", testCase.parent, nil, nil)
		if err == nil || store != nil {
			t.Fatal("invalid permission setup accepted", store, err)
		}
		for _, path := range []string{root, gates} {
			entries, err := os.ReadDir(path)
			if err != nil || len(entries) != 0 {
				t.Fatal("failed setup left files", path, entries, err)
			}
		}
	}
}

func TestBrowserNativePermissionPathFailureAndCleanup(t *testing.T) {
	ctx := context.Background()
	root, gates := t.TempDir(), t.TempDir()
	var observed BrowserTestStoreState
	store, err := NewBrowserTestStore(ctx, root, 1, "permission-path", gates, nil, func(state BrowserTestStoreState) { observed = state })
	if err != nil {
		t.Fatal("permission setup", err, observed)
	}
	t.Cleanup(func() { _ = store.Close() })
	if observed.Permission == nil || !observed.Permission.Denied || observed.Permission.Restored || observed.Permission.DeniedMode != 0600 {
		t.Fatal("missing live OS denial", observed.Permission)
	}
	const count = 300000
	key := make([]byte, 1024)
	for i := 0; i < count; i++ {
		binary.BigEndian.PutUint64(key, uint64(count-i))
		for offset := 8; offset < len(key); offset++ {
			key[offset] = byte((uint64(i+offset) * 0x9e3779b97f4a7c15) >> 32)
		}
		if err = store.Append(ctx, int64(i), key); err != nil {
			break
		}
	}
	if err == nil {
		err = store.Seal(ctx)
	}
	var native *duckdb.Error
	if !errors.As(err, &native) || !strings.Contains(strings.ToLower(err.Error()), "permission") || !strings.Contains(err.Error(), observed.Permission.Alias) {
		t.Fatal("native engine did not encounter the permission gate", err)
	}
	t.Logf("rows=%d native=%v", store.Rows(), err)
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("failed native store published a window")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if !observed.Closed || !observed.NativeClosed || !observed.Permission.Restored || !observed.Permission.Removed || observed.Permission.CleanupError != "" {
		t.Fatal("permission resources retained", observed)
	}
	for _, path := range []string{root, gates} {
		entries, err := os.ReadDir(path)
		if err != nil || len(entries) != 0 {
			t.Fatal("owned files remain", path, entries, err)
		}
	}
	retry, err := New(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer retry.Close()
	if err := retry.Append(ctx, 9, []byte("a")); err != nil {
		t.Fatal(err)
	}
	if err := retry.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	rows, err := retry.Window(0, 1)
	if err != nil || len(rows) != 1 || rows[0] != 9 {
		t.Fatal(rows, err)
	}
}
