//go:build xlsxnativebench

package xlsx

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"syscall"
	"testing"
	"time"
)

type nativeFrozenManifest struct {
	SourceBytes   int64  `json:"sourceBytes"`
	SourceSHA256  string `json:"sourceSHA256"`
	SharedStrings int64  `json:"sharedStrings"`
	Sheets        []struct {
		Name              string `json:"name"`
		Rows, Columns     int
		StoredCells       int64  `json:"storedCells"`
		DecodedValueBytes int64  `json:"decodedValueBytes"`
		DecodedSHA256     string `json:"decodedSHA256"`
	} `json:"sheets"`
}

type nativeProgressWriter struct {
	file      *os.File
	written   int64
	threshold int64
	ready     chan struct{}
	signaled  bool
}

func (writer *nativeProgressWriter) Write(p []byte) (int, error) {
	n, err := writer.file.Write(p)
	writer.written += int64(n)
	if writer.written >= writer.threshold && !writer.signaled {
		writer.signaled = true
		close(writer.ready)
	}
	return n, err
}

func nativeFrozenHash(t *testing.T, file *os.File) string {
	t.Helper()
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	digest := sha256.New()
	if _, err := io.CopyBuffer(digest, file, make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%x", digest.Sum(nil))
}

func nativeFrozenClosed(t *testing.T, files []*os.File, root string) {
	t.Helper()
	if len(files) != 2 {
		t.Fatalf("expected two cache files, got %d", len(files))
	}
	for _, file := range files {
		if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
			t.Fatalf("cache handle remains open: %v", err)
		}
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("private cache remains: %v %v", entries, err)
	}
}

// Explicit opt-in: reads existing frozen fixtures and creates only owned test caches.
func TestNativeExperimentFrozenLifecycle(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("native lifecycle RSS diagnostics require macOS byte units")
	}
	root := os.Getenv("OPENCSV_NATIVE_FIXTURE_ROOT")
	if root == "" {
		t.Skip("set OPENCSV_NATIVE_FIXTURE_ROOT to the frozen fixture directory")
	}
	data, err := os.ReadFile("../../tests/large-workflows/workbook-manifests.json")
	if err != nil {
		t.Fatal(err)
	}
	var frozen map[string]struct {
		Manifest nativeFrozenManifest `json:"manifest"`
	}
	if err := json.Unmarshal(data, &frozen); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"XS", "X1"} {
		t.Run(name, func(t *testing.T) {
			manifest := frozen[name].Manifest
			if len(manifest.Sheets) != 1 || manifest.SharedStrings < 1000000 {
				t.Fatal("not the frozen large dictionary fixture")
			}
			file, err := os.Open(filepath.Join(root, name+".xlsx"))
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			before, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			if before.Size() != manifest.SourceBytes || nativeFrozenHash(t, file) != manifest.SourceSHA256 {
				t.Fatal("source differs from frozen contract")
			}
			for cycle := 1; cycle <= 3; cycle++ {
				cacheRoot := t.TempDir()
				ctx, cancel := context.WithCancel(context.Background())
				ready := make(chan struct{})
				type openResult struct {
					book *NativeExperimentWorkbook
					err  error
				}
				done := make(chan openResult, 1)
				var failedFiles []*os.File
				var progress *nativeProgressWriter
				go func() {
					book, err := openNativeExperiment(ctx, file, before.Size(), cacheRoot, func(kind string, file *os.File) io.Writer {
						failedFiles = append(failedFiles, file)
						if kind == "shared-data" {
							progress = &nativeProgressWriter{file: file, threshold: 8 << 20, ready: ready}
							return progress
						}
						return file
					})
					done <- openResult{book, err}
				}()
				select {
				case <-ready:
				case result := <-done:
					cancel()
					if result.book != nil {
						_ = result.book.Close()
					}
					t.Fatalf("dictionary completed before cancellation phase: %v", result.err)
				}
				started := time.Now()
				cancel()
				result := <-done
				dictionaryCancelMs := float64(time.Since(started)) / float64(time.Millisecond)
				if result.book != nil {
					_ = result.book.Close()
					t.Fatal("canceled open returned a book")
				}
				if !errors.Is(result.err, context.Canceled) || dictionaryCancelMs >= 1000 {
					t.Fatalf("dictionary cancellation: %f ms, %v", dictionaryCancelMs, result.err)
				}
				if progress == nil || progress.written < 8<<20 {
					t.Fatal("actual dictionary writes not observed")
				}
				nativeFrozenClosed(t, failedFiles, cacheRoot)
				var files []*os.File
				book, err := openNativeExperiment(context.Background(), file, before.Size(), cacheRoot, func(_ string, file *os.File) io.Writer { files = append(files, file); return file })
				if err != nil {
					t.Fatal(err)
				}
				// Ensure cleanup even if an assertion fails after the successful retry.
				t.Cleanup(func() { _ = book.Close() })
				if book.SharedStrings().Count != manifest.SharedStrings {
					t.Fatal("retry dictionary incomplete")
				}
				options := DecodeOptions{SheetName: manifest.Sheets[0].Name}
				var preview []StreamRow
				err = book.WalkSheet(context.Background(), options, func(row StreamRow) error {
					preview = append(preview, row)
					if len(preview) == 32 {
						return ErrStopRows
					}
					return nil
				})
				if err != nil || len(preview) != 32 {
					t.Fatalf("preview: %d %v", len(preview), err)
				}
				ctx, cancel = context.WithCancel(context.Background())
				ready = make(chan struct{})
				sheetDone := make(chan error, 1)
				visited := 0
				go func() {
					sheetDone <- book.WalkSheet(ctx, options, func(StreamRow) error {
						visited++
						if visited == 4096 {
							close(ready)
						}
						return nil
					})
				}()
				select {
				case <-ready:
				case err := <-sheetDone:
					cancel()
					t.Fatalf("sheet completed before cancellation phase: %v", err)
				}
				started = time.Now()
				cancel()
				err = <-sheetDone
				sheetCancelMs := float64(time.Since(started)) / float64(time.Millisecond)
				if !errors.Is(err, context.Canceled) || sheetCancelMs >= 1000 || visited < 4096 || visited >= manifest.Sheets[0].Rows {
					t.Fatalf("sheet cancellation: %f ms, %d rows, %v", sheetCancelMs, visited, err)
				}
				var rows int
				var cells, valueBytes int64
				digest := sha256.New()
				var length [8]byte
				err = book.WalkSheet(context.Background(), options, func(row StreamRow) error {
					if row.Index != rows || len(row.Values) != manifest.Sheets[0].Columns || len(row.MissingFormulaCache) != 0 {
						return errors.New("retry row coordinates/width/formula cache differ")
					}
					if rows < len(preview) && !reflect.DeepEqual(row.Values, preview[rows].Values) {
						return errors.New("retained preview mutated after cancellation")
					}
					for _, value := range row.Values {
						binary.LittleEndian.PutUint64(length[:], uint64(len(value)))
						_, _ = digest.Write(length[:])
						_, _ = io.WriteString(digest, value)
						cells++
						valueBytes += int64(len(value))
					}
					rows++
					return nil
				})
				want := manifest.Sheets[0]
				gotHash := fmt.Sprintf("%x", digest.Sum(nil))
				if err != nil || rows != want.Rows+1 || cells != want.StoredCells || valueBytes != want.DecodedValueBytes || gotHash != want.DecodedSHA256 {
					t.Fatalf("full retry oracle: rows=%d cells=%d bytes=%d hash=%s err=%v", rows, cells, valueBytes, gotHash, err)
				}
				if book.SharedStrings().CachedBytes > sharedStringCacheBytes {
					t.Fatal("dictionary cache unbounded")
				}
				peakBridge := book.PeakBridgeBytes
				if err := book.Close(); err != nil {
					t.Fatal(err)
				}
				if err := book.Close(); err != nil {
					t.Fatal(err)
				}
				nativeFrozenClosed(t, files, cacheRoot)
				if _, err := file.Stat(); err != nil {
					t.Fatal("borrowed source was closed", err)
				}
				var usage syscall.Rusage
				if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
					t.Fatal(err)
				}
				if usage.Maxrss <= 0 || usage.Maxrss > 1<<30 {
					t.Fatalf("standalone process exceeded 1 GiB: %d", usage.Maxrss)
				}
				report := map[string]any{"fixture": name, "cycle": cycle, "dictionaryCancelMs": dictionaryCancelMs, "dictionaryBytesBeforeCancel": progress.written,
					"sheetCancelMs": sheetCancelMs, "rowsBeforeCancel": visited, "verifiedRows": rows, "verifiedCells": cells, "decodedSHA256": gotHash, "exactEOF": true,
					"cachedFilesClosed": 4, "cacheRoot": cacheRoot, "cacheEmpty": true, "borrowedSourceOpen": true, "peakBridgeBytes": peakBridge, "processMaxRSSBytes": usage.Maxrss,
					"acceptance": false, "scope": "standalone native decoder lifecycle; no UI cancellation or continuous incremental memory acceptance"}
				encoded, err := json.Marshal(report)
				if err != nil {
					t.Fatal(err)
				}
				t.Log("native-frozen-lifecycle " + string(encoded))
			}
			after, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			if before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) || nativeFrozenHash(t, file) != manifest.SourceSHA256 {
				t.Fatal("source changed")
			}
			t.Logf("native-frozen-source %s %s size=%d mtimeUnchanged=true", name, manifest.SourceSHA256, after.Size())
		})
	}
}
