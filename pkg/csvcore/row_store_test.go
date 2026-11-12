package csvcore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func TestRowStoreStorageFailureKeepsPublishedPrefix(t *testing.T) {
	for _, target := range []string{"data", "offsets"} {
		for _, failure := range []struct {
			name string
			err  error
		}{{"disk-full", syscall.ENOSPC}, {"permission", syscall.EACCES}} {
			for _, duringAppend := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/%s/append-%t", target, failure.name, duringAppend), func(t *testing.T) {
					store, err := NewRowStore(t.TempDir())
					if err != nil {
						t.Fatal(err)
					}
					defer store.Close()
					ctx := context.Background()
					want := [][]string{{"id", "note"}, {"1", "kept\r\nvalue"}, {}, {"", "tail"}}
					for _, row := range want {
						if err = store.Append(ctx, row); err != nil {
							t.Fatal(err)
						}
					}
					published, err := store.Publish(ctx, false)
					if err != nil {
						t.Fatal(err)
					}
					writer := &offsetFailureWriter{left: 5, err: failure.err}
					if target == "data" {
						writer.writer = store.writer
						store.buffer.Reset(writer)
					} else {
						writer.writer = store.offsets.writer
						store.offsets.buffer.Reset(writer)
					}
					count := 1
					if duringAppend {
						count = indexBlockRows + 1
					}
					for row := 0; row < count; row++ {
						err = store.Append(ctx, []string{fmt.Sprint(row), strings.Repeat("x", 32)})
						if err != nil {
							break
						}
					}
					if duringAppend && err == nil || !duringAppend && err != nil {
						t.Fatal("failure occurred at wrong write boundary", err)
					}
					if !duringAppend {
						_, err = store.Publish(ctx, true)
					}
					if !writer.failed || writer.left != 0 || !errors.Is(err, failure.err) || !errors.Is(err, ErrIndexStorage) {
						t.Fatalf("storage classification lost: writer=%+v err=%v", writer, err)
					}
					index, err := store.Publish(ctx, true)
					if !errors.Is(err, failure.err) || index.Rows != published.Rows || index.IndexedBytes != published.IndexedBytes || index.Complete {
						t.Fatalf("failed publication advanced: %+v err=%v", index, err)
					}
					window, err := store.Window(ctx, index, 0, len(want)+1)
					if err != nil || !reflect.DeepEqual(window.Rows, want) || !window.Pending || window.TotalRowsFinal {
						t.Fatal("published prefix changed", window, err)
					}
					if err = store.CloseWriter(); err != nil {
						t.Fatal(err)
					}
					for _, file := range []*os.File{store.writer, store.offsets.writer} {
						if _, err = file.Stat(); !errors.Is(err, os.ErrClosed) {
							t.Fatal("writer not closed", err)
						}
					}
					if err = store.Close(); err != nil {
						t.Fatal(err)
					}
					if _, err = os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
						t.Fatal("scratch directory remains", err)
					}
				})
			}
		}
	}
}

func TestRowStoreCreationFailureIsStorageError(t *testing.T) {
	root := t.TempDir() + "/not-a-directory"
	if err := os.WriteFile(root, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewRowStore(root); !errors.Is(err, ErrIndexStorage) || !errors.Is(err, syscall.ENOTDIR) {
		t.Fatal("creation failure misclassified", err)
	}
	if data, err := os.ReadFile(root); err != nil || string(data) != "keep" {
		t.Fatal("caller file changed", err)
	}
}

func TestRowStorePreviewBoundsDisplayWithoutChangingStoredValues(t *testing.T) {
	for _, value := range []string{strings.Repeat("x", 2400), strings.Repeat("<&>\x00\u2028", 800), strings.Repeat("y", 64<<10)} {
		store, err := NewRowStore(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		ctx := context.Background()
		if err := store.Append(ctx, []string{"id", "value"}); err != nil {
			t.Fatal(err)
		}
		for row := 1; row <= 200; row++ {
			if err := store.Append(ctx, []string{fmt.Sprint(row), value}); err != nil {
				t.Fatal(err)
			}
		}
		index, err := store.Publish(ctx, true)
		if err != nil {
			t.Fatal(err)
		}
		for _, header := range []bool{true, false} {
			doc, err := store.Preview(ctx, "wide.xlsx", OpenOptions{HasHeader: &header})
			if err != nil || len(doc.Preview) < 2 || len(doc.Preview) >= 160 || doc.RowsScanned != len(doc.Preview) || doc.RowIndex.Rows != 201 || !doc.RowIndex.Complete {
				t.Fatal("invalid adaptive preview", len(doc.Preview), doc.RowIndex, err)
			}
			encoded, err := json.Marshal(doc)
			if err != nil || len(encoded) > MaxProgressivePreviewJSONBytes {
				t.Fatal(len(encoded), err)
			}
			for row := 1; row < len(doc.Preview); row++ {
				shown := doc.Preview[row][1]
				if doc.Preview[row][0] != fmt.Sprint(row) || !(shown == value || (strings.HasSuffix(shown, "...") && strings.HasPrefix(value, strings.TrimSuffix(shown, "...")) && len(doc.PreviewTruncated) > 0)) {
					t.Fatal("invalid display fragment", row)
				}
			}
			last, err := store.Window(ctx, index, 200, 1)
			if err != nil || !reflect.DeepEqual(last.Rows, [][]string{{"200", value}}) || store.Rows() != 201 {
				t.Fatal("preview changed stored rows", err)
			}
		}
		ctx, cancel := context.WithCancel(ctx)
		cancel()
		if _, err := store.Preview(ctx, "wide.xlsx", OpenOptions{}); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	}
}

func TestRowStorePreviewDoesNotHideOversizedFirstDataRow(t *testing.T) {
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx := context.Background()
	for _, row := range [][]string{{"id", "value"}, {"1", strings.Repeat("x", MaxProgressivePreviewJSONBytes)}, {"2", "tail"}} {
		if err := store.Append(ctx, row); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.Publish(ctx, true); err != nil {
		t.Fatal(err)
	}
	header := true
	doc, err := store.Preview(ctx, "oversized.xlsx", OpenOptions{HasHeader: &header})
	if err != nil || len(doc.Preview) != 3 || doc.Preview[1][1] != strings.Repeat("x", 4096)+"..." || len(doc.PreviewTruncated) != 1 {
		t.Fatal("oversized data row was not shown as a fragment", err)
	}
}

func TestRowStoreBufferedFramingBoundaries(t *testing.T) {
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	want := [][]string{{strings.Repeat("x", store.buffer.Size()-10)}, {"", "a\r\nb"}, {strings.Repeat("y", store.buffer.Size()+7)}, nil, {"tail"}}
	var bytes int64
	for _, record := range want {
		bytes += 4
		for _, value := range record {
			bytes += 4 + int64(len(value))
		}
		if err := store.Append(context.Background(), record); err != nil {
			t.Fatal(err)
		}
	}
	if store.Snapshot().Rows != 0 {
		t.Fatal("automatic flush published offsets")
	}
	index, err := store.Publish(context.Background(), true)
	if err != nil || index.IndexedBytes != bytes {
		t.Fatal(index, bytes, err)
	}
	window, err := store.Window(context.Background(), index, 0, len(want))
	if err != nil {
		t.Fatal(err)
	}
	for row, expected := range want {
		if len(window.Rows[row]) != len(expected) {
			t.Fatal("column count differs", row)
		}
		for column, value := range expected {
			if window.Rows[row][column] != value {
				t.Fatal("framing differs", row, column)
			}
		}
	}
	info, err := store.reader.Stat()
	if err != nil || info.Size() != bytes {
		t.Fatal(info, bytes, err)
	}
}

func TestRowStorePublishedPrefixesAndExactValues(t *testing.T) {
	root := t.TempDir()
	store, err := NewRowStore(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx := context.Background()
	want := [][]string{{"id", "value"}, {}, {"", ""}, {"3", "quotes\"\tcomma,\r\nline\r\u5c3e"}}
	for _, record := range want {
		if err := store.Append(ctx, record); err != nil {
			t.Fatal(err)
		}
	}
	if store.Snapshot().Rows != 0 {
		t.Fatal("unpublished rows visible")
	}
	first, err := store.Publish(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	var readers sync.WaitGroup
	for i := 0; i < 4; i++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for i := 0; i < 100; i++ {
				window, err := store.Window(ctx, first, 0, 5)
				if err != nil || !reflect.DeepEqual(window.Rows, want) || !window.Pending || window.TotalRowsFinal {
					t.Errorf("prefix changed: %+v %v", window, err)
					return
				}
			}
		}()
	}
	for row := 4; row < 2000; row++ {
		if err := store.Append(ctx, []string{fmt.Sprint(row), "next"}); err != nil {
			t.Fatal(err)
		}
		if row%100 == 0 {
			if _, err = store.Publish(ctx, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	final, err := store.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	readers.Wait()
	if err := store.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	window, err := store.Window(ctx, final, 1999, 1)
	if err != nil || window.Rows[0][0] != "1999" || !window.TotalRowsFinal {
		t.Fatal(window, err)
	}
	preview, err := store.Preview(ctx, "test.xlsx", OpenOptions{PreviewRows: 4})
	if err != nil || !reflect.DeepEqual(preview.Preview, want) {
		t.Fatal(preview, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("cache leak", entries, err)
	}
}

func TestRowStoreCancellationRetainsPublishedPrefix(t *testing.T) {
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx := context.Background()
	if err = store.Append(ctx, []string{"kept"}); err != nil {
		t.Fatal(err)
	}
	index, err := store.Publish(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if err = store.Append(ctx, []string{"not published"}); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = store.Publish(cancelled, true); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err = store.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	if _, err = store.Publish(ctx, true); err == nil {
		t.Fatal("closed writer published")
	}
	window, err := store.Window(ctx, index, 0, 2)
	if err != nil || len(window.Rows) != 1 || window.Rows[0][0] != "kept" || !window.Pending {
		t.Fatal(window, err)
	}
	if err = store.Append(ctx, []string{"after close"}); err == nil {
		t.Fatal("closed writer appended")
	}
}
