package queryview

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

func TestSQLiteWideCommonPrefixSort(t *testing.T) {
	ctx := context.Background()
	store, err := NewSQLite(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	const count = 20000
	prefix := strings.Repeat("x", 8192)
	started := time.Now()
	for row := count; row > 0; row-- {
		if err := store.Append(ctx, int64(row), Key(fmt.Sprintf("%skey-%06d", prefix, row), Text, false)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	t.Logf("complete wide-key sort: %v", time.Since(started))
	for start := int64(0); start < count; start += 160 {
		rows, err := store.Window(start, 160)
		if err != nil {
			t.Fatal(err)
		}
		for offset, row := range rows {
			if row != start+int64(offset)+1 {
				t.Fatal(start, rows)
			}
		}
	}
}

func TestNativeWideCommonPrefixSort(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, err := New(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	const count = 20000
	prefix := strings.Repeat("x", 8192)
	for row := count; row > 0; row-- {
		if err := store.Append(ctx, int64(row), Key(fmt.Sprintf("%skey-%06d", prefix, row), Text, false)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	if store.Info().RecoveryEngine != "sqlite" || store.conn != nil || store.connector != nil {
		t.Fatal("expected completed recovery and released native handles", store.Info())
	}
	if size, err := store.DiskBytes(); err != nil || size != count*8 {
		t.Fatal("only the row map should remain", size, err)
	}
	for start := int64(0); start < count; start += 160 {
		rows, err := store.Window(start, 160)
		if err != nil {
			t.Fatal(err)
		}
		for offset, row := range rows {
			if row != start+int64(offset)+1 {
				t.Fatal(start, rows)
			}
		}
	}
	if err := store.PrepareSearchMap(ctx); err != nil || !store.HasSearchMap() {
		t.Fatal("recovered view search map", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestNativeMemoryRecoveryPreservesStableMultikeyOrdinals(t *testing.T) {
	for _, packed := range []bool{false, true} {
		t.Run(fmt.Sprintf("packed=%t", packed), func(t *testing.T) {
			testMemoryRecoveryStableMultikeyOrdinals(t, packed)
		})
	}
}

func testMemoryRecoveryStableMultikeyOrdinals(t *testing.T, packed bool) {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	physicalKeys := 3
	if packed {
		physicalKeys = 1
	}
	store, err := New(ctx, root, physicalKeys)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	const count = 1200
	keys := func(row int) [][]byte {
		return [][]byte{Key(fmt.Sprintf("prefix\x00%02d", row%13), Text, false),
			Key(fmt.Sprint(row%7), Number, true), Key(fmt.Sprint(row%3), Text, false)}
	}
	for row := 0; row < count; row++ {
		values := keys(row)
		if packed {
			values = [][]byte{bytes.Join(values, nil)}
		}
		if err := store.Append(ctx, int64(row*5+9), values...); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.finishBatch(ctx); err != nil {
		t.Fatal(err)
	}
	// Make physical scan order different from the required stable tie ordinal.
	if _, err := store.conn.ExecContext(ctx, "UPDATE keys SET ordinal = 1199 - ordinal", nil); err != nil {
		t.Fatal(err)
	}
	if err := store.recoverMemorySort(ctx); err != nil {
		t.Fatal(err)
	}
	store.sealed = true
	want := make([]int, count)
	for ordinal := range want {
		want[ordinal] = count - 1 - ordinal
	}
	sort.SliceStable(want, func(i, j int) bool {
		a, b := want[i], want[j]
		if a%13 != b%13 {
			return a%13 < b%13
		}
		if a%7 != b%7 {
			return a%7 > b%7
		}
		return a%3 < b%3
	})
	got, err := store.Window(0, count)
	if err != nil {
		t.Fatal(err)
	}
	for index, row := range want {
		if got[index] != int64(row*5+9) {
			t.Fatal(index, got[index], row)
		}
	}
	if store.Info().RecoveryEngine != "sqlite" {
		t.Fatal(store.Info())
	}
}

type partialSortWriter struct {
	file    *os.File
	after   int
	written int
	failure error
	cancel  context.CancelFunc
}

func (w *partialSortWriter) Write(data []byte) (int, error) {
	if w.cancel != nil {
		w.cancel()
	}
	n, err := w.file.Write(data[:min(len(data), max(0, w.after-w.written))])
	w.written += n
	if err != nil {
		return n, err
	}
	return n, w.failure
}

func TestSortRowMapFailureNeverPublishes(t *testing.T) {
	for _, engine := range []string{"native", "recovery"} {
		for _, count := range []int{200, 40000} {
			for _, failure := range []error{syscall.ENOSPC, syscall.EACCES, context.Canceled} {
				t.Run(fmt.Sprintf("%s/%d/%v", engine, count, failure), func(t *testing.T) {
					ctx, cancel := context.WithCancel(context.Background())
					defer cancel()
					root := t.TempDir()
					store, err := New(ctx, root, 1)
					if err != nil {
						t.Fatal(err)
					}
					defer store.Close()
					var writer *partialSortWriter
					store.wrapView = func(file *os.File) io.Writer {
						writer = &partialSortWriter{file: file, after: 515, failure: failure}
						if errors.Is(failure, context.Canceled) {
							writer.cancel = cancel
						}
						return writer
					}
					key := make([]byte, 8)
					for row := count; row > 0; row-- {
						binary.BigEndian.PutUint64(key, uint64(row))
						if err := store.Append(ctx, int64(row), key); err != nil {
							t.Fatal(err)
						}
					}
					if engine == "native" {
						err = store.Seal(ctx)
					} else {
						if err := store.finishBatch(ctx); err != nil {
							t.Fatal(err)
						}
						err = store.recoverMemorySort(ctx)
					}
					if !errors.Is(err, failure) || writer == nil || writer.written != 515 {
						t.Fatal(err, writer)
					}
					if _, err := store.Window(0, 1); err == nil {
						t.Fatal("partial map published")
					}
					if store.Info().RecoveryEngine != "" {
						t.Fatal("failed recovery claimed success")
					}
					if err := store.Close(); err != nil {
						t.Fatal(err)
					}
					if _, err := writer.file.Stat(); !errors.Is(err, os.ErrClosed) {
						t.Fatal("descriptor retained", err)
					}
					if store.conn != nil || store.connector != nil || store.appender != nil {
						t.Fatal("native handles retained")
					}
					if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
						t.Fatal(entries, err)
					}
				})
			}
		}
	}
}

func TestNativeSortQuotaIsNotMemoryRecovery(t *testing.T) {
	ctx := context.Background()
	store, err := New(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	prefix := strings.Repeat("x", 8192)
	for row := 10000; row > 0; row-- {
		if err := store.Append(ctx, int64(row), Key(fmt.Sprintf("%s%06d", prefix, row), Text, false)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.conn.ExecContext(ctx, "SET max_temp_directory_size='0B'", nil); err != nil {
		t.Fatal(err)
	}
	err = store.Seal(ctx)
	var native *duckdb.Error
	if !errors.As(err, &native) || native.Type != duckdb.ErrorTypeOutOfMemory || !strings.Contains(err.Error(), "max_temp_directory_size") {
		t.Fatal("expected sort quota OOM", err)
	}
	if store.Info().RecoveryEngine != "" {
		t.Fatal("quota must not be bypassed", store.Info())
	}
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("quota failure published")
	}
}

func TestSQLiteRecoveryOrdinalValidation(t *testing.T) {
	for _, ordinals := range [][]int64{{2, 0, 1}, {0, 0}} {
		ctx := context.Background()
		store, err := NewSQLite(ctx, t.TempDir(), 1)
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		for _, ordinal := range ordinals {
			if err := store.appendOrdinal(ctx, ordinal, ordinal+10, []byte("same")); err != nil {
				t.Fatal(err)
			}
		}
		err = store.Seal(ctx)
		if len(ordinals) == 2 {
			if err == nil {
				t.Fatal("duplicate identity accepted")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		got, err := store.Window(0, 3)
		if err != nil || !slices.Equal(got, []int64{10, 11, 12}) {
			t.Fatal(got, err)
		}
	}
}

func TestNativeSpillFailuresPoisonAndReleaseStore(t *testing.T) {
	for _, failure := range []string{"permission", "quota"} {
		t.Run(failure, func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			store, err := New(ctx, root, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })
			if failure == "permission" {
				if err := os.Mkdir(filepath.Join(store.dir, "spill"), 0500); err != nil {
					t.Fatal(err)
				}
			} else {
				if _, err := store.conn.ExecContext(ctx, "SET max_temp_directory_size = '4MiB'", nil); err != nil {
					t.Fatal(err)
				}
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
			if err == nil || !errors.As(err, &native) {
				t.Fatal("native spill did not fail", err)
			}
			t.Logf("failure=%s rows=%d type=%v error=%v", failure, store.Rows(), native.Type, err)
			if failure == "permission" && !strings.Contains(strings.ToLower(err.Error()), "permission") {
				t.Fatal(err)
			}
			if failure == "quota" && !strings.Contains(err.Error(), "max_temp_directory_size") {
				t.Fatal(err)
			}
			size, err := store.DiskBytes()
			if err != nil || (failure == "quota" && size == 0) {
				t.Fatal("no actual native spill before quota", size, err)
			}
			if _, err := store.Window(0, 1); err == nil {
				t.Fatal("failed store was published")
			}
			if err := store.Append(ctx, 1, []byte("x")); err == nil {
				t.Fatal("failed store writable")
			}
			if err := store.Seal(ctx); err == nil {
				t.Fatal("failed store reused")
			}
			if err := store.Close(); err != nil {
				t.Fatal("failed store cleanup", err)
			}
			if store.conn != nil || store.connector != nil || store.appender != nil {
				t.Fatal("native handles retained")
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal("scratch leaked", entries, err)
			}
			retry, err := New(ctx, root, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer retry.Close()
			for i := 0; i < count; i++ {
				binary.BigEndian.PutUint64(key, uint64(count-i))
				for offset := 8; offset < len(key); offset++ {
					key[offset] = byte((uint64(i+offset) * 0x9e3779b97f4a7c15) >> 32)
				}
				if err := retry.Append(ctx, int64(i), key); err != nil {
					t.Fatal(err)
				}
			}
			if size, err := retry.DiskBytes(); err != nil || size == 0 {
				t.Fatal("retry did not spill the same full workload", size, err)
			}
			if err := retry.Seal(ctx); err != nil {
				t.Fatal(err)
			}
			for start := int64(0); start < count; start += 160 {
				rows, err := retry.Window(start, 160)
				if err != nil {
					t.Fatal(err)
				}
				for offset, row := range rows {
					if row != count-1-start-int64(offset) {
						t.Fatal("retry order", start, rows)
					}
				}
			}
			if err := retry.Close(); err != nil {
				t.Fatal(err)
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
		})
	}
}
