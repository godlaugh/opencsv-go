package queryview

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func mappedTestStore(t *testing.T, root string, count int) (*Store, []int) {
	t.Helper()
	ctx := context.Background()
	store, err := New(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	order := rand.New(rand.NewSource(91)).Perm(count)
	positions := make([]int, count)
	for ordinal, source := range order {
		positions[source] = ordinal
	}
	var key [8]byte
	for source, position := range positions {
		binary.BigEndian.PutUint64(key[:], uint64(position))
		if err := store.Append(ctx, int64(source*2+1), key[:]); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	return store, order
}

func TestMappedSearchCompleteFilteredMultiColumnOrderAndCleanup(t *testing.T) {
	const count, columns, prefix = 70001, 17, 7
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "map's # \u4e2d\u6587")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	store, order := mappedTestStore(t, root, count)
	if err := store.PrepareSearchMap(ctx); err != nil || !store.HasSearchMap() {
		t.Fatal("search map not prepared", err)
	}
	before, err := os.ReadFile(store.searchMap)
	if err != nil {
		t.Fatal(err)
	}
	search, err := store.NewMappedSearch(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = search.Close() })
	for _, statement := range []string{"DELETE FROM ordered.positions", "SELECT * FROM read_csv_auto('blocked.csv')", "SET enable_external_access=true"} {
		if _, err := search.connection.conn.ExecContext(ctx, statement, nil); err == nil {
			t.Fatal("mapped query allowed external access or map mutation", statement)
		} else if strings.Contains(statement, "read_csv_auto") && !strings.Contains(err.Error(), "disabled") {
			t.Fatal("external read was not rejected by policy", err)
		}
	}
	log, err := NewRowLog(root, 3)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	for ordinal := 0; ordinal < prefix; ordinal++ {
		for col := 0; col < columns; col++ {
			if err := log.Append(ctx, int64(order[ordinal]*2+1), int64(col), int64(ordinal)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := log.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	// Even source IDs are not in the view; already published prefix cells must
	// also disappear from native output, without losing any later column matches.
	for row := 0; row <= count*2; row++ {
		for column := 0; column < columns; column++ {
			if err := search.Append(ctx, int64(row), int64(column)); err != nil {
				t.Fatal(err)
			}
		}
	}
	previous, publications := int64(prefix), 0
	err = search.Finish(ctx, prefix, log, func(rows int64) error {
		if rows <= previous || rows > count || rows-previous > mappedResultRows/columns {
			t.Fatal("unbounded or regressing result page", rows, previous)
		}
		matches, err := log.Publish(ctx)
		if err != nil || matches != rows*columns {
			t.Fatal("published prefix is incomplete", rows, matches, err)
		}
		previous, publications = rows, publications+1
		return nil
	})
	if err != nil || previous != count || publications < 2 {
		t.Fatal("incomplete mapped publication", previous, publications, err)
	}
	for start := int64(0); start < count*columns; start += MaxWindowRows {
		page, err := log.Window(ctx, count*columns, start, MaxWindowRows)
		if err != nil || int64(len(page)) != min(MaxWindowRows, count*columns-start)*3 {
			t.Fatal("incomplete mapped result", err)
		}
		for i := 0; i < len(page); i += 3 {
			position, column := (start+int64(i/3))/columns, (start+int64(i/3))%columns
			if page[i] != int64(order[position]*2+1) || page[i+1] != column || page[i+2] != position {
				t.Fatal("view/source/cell mapping differs", start, page[i:i+3])
			}
		}
	}
	if err := search.Append(ctx, count*3, 0); err == nil {
		t.Fatal("finished search accepted another match")
	}
	if err := search.Finish(ctx, prefix, log, func(int64) error { return nil }); err == nil {
		t.Fatal("search published twice")
	}
	if err := search.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(search.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("mapped search scratch remained", err)
	}
	after, err := os.ReadFile(store.searchMap)
	if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
		t.Fatal("query mutated its position map", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("sort retained its position map", err)
	}
}

type cancelAfterChecks struct {
	context.Context
	cancel context.CancelFunc
	checks atomic.Int64
}

func (ctx *cancelAfterChecks) Err() error {
	if ctx.checks.Add(1) == 70000 {
		ctx.cancel()
	}
	return ctx.Context.Err()
}

func TestMappedSearchCancellationFailuresAndSpecialPaths(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, order := mappedTestStore(t, root, 131077)
	var firstSourcePosition int64
	for position, source := range order {
		if source == 0 {
			firstSourcePosition = int64(position)
		}
	}
	base, cancel := context.WithCancel(ctx)
	defer cancel()
	cancelled := &cancelAfterChecks{Context: base, cancel: cancel}
	if err := store.PrepareSearchMap(cancelled); !errors.Is(err, context.Canceled) || store.HasSearchMap() {
		t.Fatal("cancelled map was published", err)
	}
	entries, err := os.ReadDir(store.dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "rows.bin" {
		t.Fatal("cancelled native map left files", entries, err)
	}
	if err := store.PrepareSearchMap(ctx); err != nil {
		t.Fatal("map retry failed", err)
	}
	for _, mode := range []string{"duplicate", "negative", "publication", "empty", "wide", "dense-wide"} {
		t.Run(mode, func(t *testing.T) {
			search, err := store.NewMappedSearch(ctx, root)
			if err != nil {
				t.Fatal(err)
			}
			defer search.Close()
			log, err := NewRowLog(root, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			if mode == "duplicate" || mode == "negative" {
				if err := search.Append(ctx, 1, 0); err != nil {
					t.Fatal(err)
				}
				row := int64(1)
				if mode == "negative" {
					row = -1
				}
				if err := search.Append(ctx, row, 0); err == nil {
					t.Fatal("invalid match admitted")
				}
				if err := search.Finish(ctx, 0, log, func(int64) error { return nil }); err == nil {
					t.Fatal("poisoned search published output")
				}
				return
			}
			if mode == "wide" {
				// A sparse high column must not force one query per visible row.
				if err := search.Append(ctx, 1, mappedResultRows+2); err != nil {
					t.Fatal(err)
				}
			} else if mode == "dense-wide" {
				for column := int64(0); column < mappedResultRows+3; column++ {
					if err := search.Append(ctx, 1, column); err != nil {
						t.Fatal(err)
					}
				}
			} else if mode != "empty" {
				for row := int64(1); row < store.rows*2; row += 2 {
					for column := int64(0); column < 8; column++ {
						if err := search.Append(ctx, row, column); err != nil {
							t.Fatal(err)
						}
					}
				}
			}
			queryCtx, stop := context.WithCancel(ctx)
			defer stop()
			var count int64
			var cancelledAt time.Time
			err = search.Finish(queryCtx, 0, log, func(rows int64) error {
				count, err = log.Publish(ctx)
				if mode == "publication" {
					cancelledAt = time.Now()
					stop()
					return queryCtx.Err()
				}
				return err
			})
			if mode == "publication" {
				closeErr := search.Close()
				if !errors.Is(err, context.Canceled) || closeErr != nil || time.Since(cancelledAt) > time.Second || count >= store.rows*8 {
					t.Fatal("publication cancellation did not join", err)
				}
			} else if err != nil || (mode == "empty" && count != 0) || (mode == "wide" && count != 1) || (mode == "dense-wide" && count != mappedResultRows+3) {
				t.Fatal("wrong empty/wide result", count, err)
			}
			if mode == "dense-wide" {
				for start := int64(0); start < count; start += MaxWindowRows {
					page, err := log.Window(ctx, count, start, MaxWindowRows)
					if err != nil || int64(len(page)) != min(MaxWindowRows, count-start)*3 {
						t.Fatal("truncated dense row", err)
					}
					for i := 0; i < len(page); i += 3 {
						if page[i] != 1 || page[i+1] != start+int64(i/3) || page[i+2] != firstSourcePosition {
							t.Fatal("column partitions changed source/cell order", page[i:i+3])
						}
					}
				}
			}
		})
	}
	unsafe := filepath.Join(t.TempDir(), "cache?name")
	if err := os.Mkdir(unsafe, 0700); err != nil {
		t.Fatal(err)
	}
	fallback, order := mappedTestStore(t, unsafe, 8)
	if err := fallback.PrepareSearchMap(ctx); err != nil || fallback.HasSearchMap() {
		t.Fatal("unsafe cache path did not retain ordinary scan fallback", err)
	}
	ids, err := fallback.Window(0, 8)
	if err != nil || len(ids) != 8 || ids[0] != int64(order[0]*2+1) {
		t.Fatal("special cache path lost its sorted view", err)
	}
}
