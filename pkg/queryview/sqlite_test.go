package queryview

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

func TestDiskSortStableMultiKeyWindows(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, err := NewSQLite(ctx, root, 2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	values := [][2]string{{"b", "9007199254740992"}, {"a", "2"}, {"b", "9007199254740993"}, {"a", "2.0"}, {"a", "10"}, {"", "0"}}
	keys := make([][][]byte, len(values))
	expected := make([]int64, len(values))
	for index, row := range values {
		keys[index] = [][]byte{Key(row[0], Text, false), Key(row[1], Number, true)}
		expected[index] = int64(index)
		if err := store.Append(ctx, int64(index), keys[index]...); err != nil {
			t.Fatal(err)
		}
	}
	slices.SortStableFunc(expected, func(a, b int64) int {
		for index := range keys[a] {
			if cmp := bytes.Compare(keys[a][index], keys[b][index]); cmp != 0 {
				return cmp
			}
		}
		return 0
	})
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("unfinished view became visible")
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	actual, err := store.Window(0, 160)
	if err != nil || !reflect.DeepEqual(actual, expected) || !reflect.DeepEqual(actual, []int64{4, 1, 3, 2, 0, 5}) {
		t.Fatalf("wrong global stable order: %v want %v (%v)", actual, expected, err)
	}
	if tail, err := store.Window(4, 160); err != nil || !reflect.DeepEqual(tail, expected[4:]) {
		t.Fatalf("wrong tail %v: %v", tail, err)
	}
	for _, window := range [][2]int{{-1, 1}, {0, MaxWindowRows + 1}} {
		if _, err := store.Window(int64(window[0]), window[1]); err == nil {
			t.Fatal("unbounded window admitted")
		}
	}
	if err := store.Append(ctx, 9, []byte("x"), []byte("y")); err == nil {
		t.Fatal("sealed view became writable")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatalf("owned files retained: %v %v", entries, err)
	}
}

func TestDiskSortSpillsPastCacheAndDoesNotOwnSource(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	source := filepath.Join(root, "original.csv")
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := NewSQLite(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	for row := 0; row < 12000; row++ {
		key := fmt.Sprintf("%08d%s", 11999-row, bytes.Repeat([]byte{'x'}, 768))
		if err := store.Append(ctx, int64(row), []byte(key)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	size, err := store.DiskBytes()
	if err != nil || size <= CacheKiB*1024 {
		t.Fatalf("disk view did not exceed configured cache: %d %v", size, err)
	}
	for start := int64(0); start < store.Rows(); start += MaxWindowRows {
		window, err := store.Window(start, MaxWindowRows)
		if err != nil {
			t.Fatal(err)
		}
		for offset, row := range window {
			if row != 11999-start-int64(offset) {
				t.Fatalf("wrong complete order at %d", start+int64(offset))
			}
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(source); err != nil || string(data) != "original" {
		t.Fatalf("source was changed: %s %v", data, err)
	}
}

func TestDiskSortCancellationDoesNotPublishPartialView(t *testing.T) {
	ctx := context.Background()
	store, err := NewSQLite(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Append(ctx, 0, []byte("x")); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := store.Seal(cancelled); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("cancelled view was published")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}
