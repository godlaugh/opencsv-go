package csvcore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
)

type offsetFailureWriter struct {
	writer io.Writer
	left   int64
	err    error
	failed bool
}

func (writer *offsetFailureWriter) Write(p []byte) (int, error) {
	n, err := writer.writer.Write(p[:min(int64(len(p)), writer.left)])
	writer.left -= int64(n)
	if err != nil || n == len(p) {
		return n, err
	}
	writer.failed = true
	return n, writer.err
}

func TestPagedProgressivePartialStorageWriteKeepsPublishedPrefix(t *testing.T) {
	for _, failure := range []struct {
		name string
		err  error
	}{{"disk-full", syscall.ENOSPC}, {"permission", syscall.EACCES}} {
		for _, publishBytes := range []int64{8192, 3 * offsetPageBytes} {
			t.Run(fmt.Sprintf("%s/publish-%d", failure.name, publishBytes), func(t *testing.T) {
				store, err := NewPagedOffsets(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				defer store.Close()
				writer := &offsetFailureWriter{writer: store.writer, left: offsetPageBytes + 5, err: failure.err}
				store.buffer.Reset(writer)
				data := strings.Repeat("a\n", 3*indexBlockRows)
				var published ProgressiveIndex
				index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), progressiveMetadata(data, ','),
					ProgressiveIndexOptions{OffsetStore: store, PublishBytes: publishBytes}, func(index ProgressiveIndex) error {
						published = index
						return nil
					})
				if !writer.failed || writer.left != 0 || !errors.Is(err, ErrIndexStorage) || !errors.Is(err, failure.err) || index.Complete {
					t.Fatalf("writer=%+v index=%+v err=%v", writer, index, err)
				}
				if index.Rows != published.Rows || index.IndexedBytes != published.IndexedBytes || index.OffsetBytes != int64(index.Rows)*8 {
					t.Fatalf("published partial offset: index=%+v published=%+v", index, published)
				}
				if publishBytes == 8192 && index.Rows != indexBlockRows || publishBytes != 8192 && index.Rows != 0 {
					t.Fatalf("unexpected prefix rows=%d", index.Rows)
				}
				for row := 0; row < index.Rows; row++ {
					if offset, err := store.offset(int64(row), int64(index.Rows)); err != nil || offset != int64(row*2) {
						t.Fatalf("row=%d offset=%d err=%v", row, offset, err)
					}
				}
				if _, err := store.offset(int64(index.Rows), int64(index.Rows+1)); !errors.Is(err, ErrIndexStorage) {
					t.Fatal("unpublished tail readable", err)
				}
				if _, err := store.writer.Stat(); !errors.Is(err, os.ErrClosed) {
					t.Fatal("writer not joined", err)
				}
				if err := store.Close(); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("owned directory remains", err)
				}
			})
		}
	}
}

func TestPagedOffsetsPrefixGrowthCacheAndCleanup(t *testing.T) {
	root := t.TempDir()
	sibling := filepath.Join(root, "keep.csv")
	if err := os.WriteFile(sibling, []byte("source"), 0600); err != nil {
		t.Fatal(err)
	}
	store, err := newPagedOffsets(root, 2*offsetPageBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	for row := int64(0); row < 5*indexBlockRows+17; row++ {
		if err := store.append(row * 31); err != nil {
			t.Fatal(err)
		}
		if row%101 == 0 {
			if err := store.flush(); err != nil {
				t.Fatal(err)
			}
			for _, at := range []int64{0, row / 2, row} {
				value, err := store.offset(at, row+1)
				if err != nil || value != at*31 {
					t.Fatalf("row=%d value=%d err=%v", at, value, err)
				}
			}
			if store.CachedBytes() > 2*offsetPageBytes {
				t.Fatal("cache exceeded budget")
			}
		}
	}
	if _, err := store.offset(store.rows-1, store.rows); !errors.Is(err, ErrIndexStorage) {
		t.Fatal("read unpublished tail", err)
	}
	if err := store.flush(); err != nil {
		t.Fatal(err)
	}
	if err := store.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	for row := store.rows - 1; row >= 0; row-- {
		value, err := store.offset(row, row+1)
		if err != nil || value != row*31 {
			t.Fatalf("row=%d value=%d err=%v", row, value, err)
		}
	}
	if store.append(0) == nil || store.flush() == nil {
		t.Fatal("writer reopened after close")
	}
	for i := 0; i < 2; i++ {
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(store.dir); !os.IsNotExist(err) {
		t.Fatal("owned directory remains", err)
	}
	if data, err := os.ReadFile(sibling); err != nil || string(data) != "source" {
		t.Fatal("changed sibling", err)
	}
	if _, err := store.offset(0, 1); !errors.Is(err, ErrIndexStorage) {
		t.Fatal("closed store remained readable", err)
	}
}

func TestPagedOffsetsConcurrentPublishedReaders(t *testing.T) {
	store, err := newPagedOffsets(t.TempDir(), 2*offsetPageBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	var readers sync.WaitGroup
	for n := 0; n < 4; n++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for range 1000 {
				prefix := store.published.Load()
				if prefix > 0 {
					for _, row := range []int64{0, prefix / 2, prefix - 1} {
						value, err := store.offset(row, prefix)
						if err != nil || value != row*7 {
							t.Errorf("row=%d value=%d err=%v", row, value, err)
							return
						}
					}
				}
			}
		}()
	}
	for row := int64(0); row < 10*indexBlockRows; row++ {
		if err := store.append(row * 7); err != nil {
			t.Fatal(err)
		}
		if row%133 == 0 {
			if err := store.flush(); err != nil {
				t.Fatal(err)
			}
		}
	}
	readers.Wait()
}

func TestPagedOffsetsReportsReadFailure(t *testing.T) {
	store, err := NewPagedOffsets(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.append(5); err != nil {
		t.Fatal(err)
	}
	if err := store.flush(); err != nil {
		t.Fatal(err)
	}
	if err := store.writer.Truncate(0); err != nil {
		t.Fatal(err)
	}
	if _, err := store.offset(0, 1); !errors.Is(err, ErrIndexStorage) || !errors.Is(err, io.EOF) {
		t.Fatalf("lost storage error: %v", err)
	}
}

func TestPagedProgressiveIndexSnapshotsAndFailure(t *testing.T) {
	data := "id,note\n" + strings.Repeat("1,\"line\nbreak\"\n", 3*indexBlockRows+5)
	metadata := progressiveMetadata(data, ',')
	store, err := newPagedOffsets(t.TempDir(), offsetPageBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	var snapshots []ProgressiveIndex
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata,
		ProgressiveIndexOptions{OffsetStore: store, PublishBytes: 8193}, func(index ProgressiveIndex) error {
			snapshots = append(snapshots, index)
			return nil
		})
	if err != nil || !index.Complete || index.Rows != 3*indexBlockRows+6 || index.OffsetBytes != int64(index.Rows)*8 || len(index.blocks) != 0 {
		t.Fatalf("index=%+v err=%v", index, err)
	}
	for _, snapshot := range snapshots {
		for _, row := range []int{0, snapshot.Rows / 2, max(0, snapshot.Rows-1)} {
			window, err := ReadProgressiveWindow(context.Background(), strings.NewReader(data), metadata, snapshot, row, 1)
			if err != nil {
				t.Fatal(err)
			}
			if snapshot.Rows > row {
				want := "line\nbreak"
				if row == 0 {
					want = "note"
				}
				if len(window.Rows) != 1 || window.Rows[0][1] != want {
					t.Fatalf("window=%+v", window)
				}
			}
		}
	}
	if store.CachedBytes() > offsetPageBytes {
		t.Fatal("cache exceeded budget")
	}
}

func TestPagedProgressiveFailureKeepsOnlyFlushedPrefix(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		t.Run(map[bool]string{false: "write-failure", true: "cancellation"}[cancel], func(t *testing.T) {
			store, err := NewPagedOffsets(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			data := "a\nb\nc\n"
			index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(data)), progressiveMetadata(data, ','),
				ProgressiveIndexOptions{OffsetStore: store, PublishBytes: 2}, func(index ProgressiveIndex) error {
					if index.Rows == 1 {
						if cancel {
							stop()
						} else {
							_ = store.CloseWriter()
						}
					}
					return nil
				})
			want := ErrIndexStorage
			if cancel {
				want = context.Canceled
			}
			if !errors.Is(err, want) || index.Complete || index.Rows != 1 || index.IndexedBytes != 2 {
				t.Fatalf("index=%+v err=%v", index, err)
			}
			window, err := ReadProgressiveWindow(context.Background(), strings.NewReader(data), progressiveMetadata(data, ','), index, 0, 2)
			if err != nil || len(window.Rows) != 1 || window.Rows[0][0] != "a" {
				t.Fatalf("window=%+v err=%v", window, err)
			}
		})
	}
}

func TestPagedProgressiveFlushFailureDoesNotPublishBufferedTail(t *testing.T) {
	store, err := NewPagedOffsets(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	// Keep the first successful page, then replace the writer with a read-only
	// descriptor so append buffers data but the next flush fails.
	data := "a\nb\nc\n"
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), progressiveMetadata(data, ','),
		ProgressiveIndexOptions{OffsetStore: store, PublishBytes: 2}, func(index ProgressiveIndex) error {
			if index.Rows == 1 {
				_ = store.writer.Close()
				store.writer, err = os.Open(store.reader.Name())
				if err != nil {
					return err
				}
				store.buffer.Reset(store.writer)
			}
			return nil
		})
	if !errors.Is(err, ErrIndexStorage) || index.Rows != 1 || index.IndexedBytes != 2 || index.Complete {
		t.Fatalf("published unflushed prefix: %+v err=%v", index, err)
	}
	if value, err := store.offset(0, 1); err != nil || value != 0 {
		t.Fatalf("value=%d err=%v", value, err)
	}
}
