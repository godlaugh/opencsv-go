package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/queryview"
)

func TestBlobOrderAcrossChunksAndStableTies(t *testing.T) {
	ctx := context.Background()
	values := []string{"", "a", "a\x00", "aa", "-1e40", "0", "-0", "2.00", "2", "9007199254740993", "9007199254740992", "1e-30", "1,234.56", "2026-05-01", "2026-05-01T00:00:00+00:00", "invalid", "\u5168\u89d2", "\uff11\uff10"}
	for _, mode := range []queryview.Mode{queryview.Number, queryview.Auto, queryview.Date, queryview.Text, queryview.Length} {
		for _, descending := range []bool{false, true} {
			store, err := newStore(ctx, t.TempDir(), 1, "64MiB", 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })
			const count = 5000
			keys := make([][]byte, count)
			expected := make([]int64, count)
			for i := range count {
				keys[i] = queryview.Key(values[i%len(values)], mode, descending)
				expected[i] = int64(i)
				if err := store.Append(ctx, int64(i), keys[i]); err != nil {
					t.Fatal(err)
				}
			}
			slices.SortStableFunc(expected, func(a, b int64) int { return bytes.Compare(keys[a], keys[b]) })
			if err := store.Seal(ctx); err != nil {
				t.Fatal(err)
			}
			for start := int64(0); start < count; start += 160 {
				actual, err := store.Window(start, 160)
				if err != nil || !reflect.DeepEqual(actual, expected[start:min(start+160, count)]) {
					t.Fatalf("mode=%s descending=%t start=%d: %v", mode, descending, start, err)
				}
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestActiveNativeQueryCancellation(t *testing.T) {
	store, err := newStore(context.Background(), t.TempDir(), 1, "64MiB", 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	rows, err := store.conn.QueryContext(ctx, "SELECT sum(sin(a.i) * cos(b.i)) FROM range(1000000) a(i), range(1000000) b(i)", nil)
	if rows != nil {
		_ = rows.Close()
	}
	if err == nil || ctx.Err() == nil {
		t.Fatalf("native workload was not interrupted: %v %v", err, ctx.Err())
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("native query did not promptly join after cancellation")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestExactStableOrderAndCleanup(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, err := newStore(ctx, root, 2, "64MiB", 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	values := [][2]string{{"b", "9007199254740992"}, {"a", "2"}, {"b", "9007199254740993"}, {"a", "2.0"}, {"a", "10"}, {"", "0"}}
	for index, row := range values {
		if err := store.Append(ctx, int64(index), queryview.Key(row[0], queryview.Text, false), queryview.Key(row[1], queryview.Number, true)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("unsealed view visible")
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	actual, err := store.Window(0, 160)
	if err != nil || !reflect.DeepEqual(actual, []int64{4, 1, 3, 2, 0, 5}) {
		t.Fatalf("wrong exact stable order: %v (%v)", actual, err)
	}
	if tail, err := store.Window(4, 160); err != nil || !reflect.DeepEqual(tail, []int64{0, 5}) {
		t.Fatalf("wrong tail: %v %v", tail, err)
	}
	if err := store.Append(ctx, 6, []byte("a"), []byte("b")); err == nil {
		t.Fatal("sealed view admitted append")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatalf("scratch was not removed: %v %v", entries, err)
	}
	if store.scratch.Samples < 2 || store.scratch.PeakLogicalBytes <= 0 {
		t.Fatalf("scratch monitor did not join with samples: %+v", store.scratch)
	}
}

func TestCancelledSealDoesNotPublish(t *testing.T) {
	ctx := context.Background()
	store, err := newStore(ctx, t.TempDir(), 1, "64MiB", 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Append(ctx, 0, []byte("key")); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := store.Seal(cancelled); !errors.Is(err, context.Canceled) {
		t.Fatalf("wanted cancelled, got %v", err)
	}
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("cancelled view visible")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}
