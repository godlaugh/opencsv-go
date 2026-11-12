package xlsx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

type sharedFaultWriter struct {
	file           *os.File
	left           int
	err            error
	written, calls int
}

func (writer *sharedFaultWriter) Write(data []byte) (int, error) {
	writer.calls++
	n, err := writer.file.Write(data[:min(writer.left, len(data))])
	writer.left -= n
	writer.written += n
	if err == nil && n != len(data) {
		err = &os.PathError{Op: "write", Path: writer.file.Name(), Err: writer.err}
	}
	return n, err
}

func TestStreamSharedStorageFailureCleanupAndRetry(t *testing.T) {
	for _, boundary := range []string{"flush", "append"} {
		count, limit := 8, 5
		if boundary == "append" {
			count, limit = 40000, (256<<10)+5
		}
		parts := streamTestParts()
		var shared strings.Builder
		shared.WriteString("<sst>")
		for i := 0; i < count; i++ {
			fmt.Fprintf(&shared, "<si><t>value-%d-%s</t></si>", i, strings.Repeat("x", 80))
		}
		shared.WriteString("</sst>")
		parts["xl/sharedStrings.xml"] = shared.String()
		data := zippedWorkbook(t, parts)
		for _, kind := range []string{"shared-data", "shared-offsets"} {
			for _, cause := range []error{syscall.ENOSPC, syscall.EACCES} {
				t.Run(boundary+"/"+kind+"/"+cause.Error(), func(t *testing.T) {
					root := t.TempDir()
					var files []*os.File
					var fault *sharedFaultWriter
					book, err := openStream(context.Background(), bytes.NewReader(data), int64(len(data)), root, func(target string, file *os.File) io.Writer {
						files = append(files, file)
						if target != kind {
							return file
						}
						fault = &sharedFaultWriter{file: file, left: limit, err: cause}
						return fault
					})
					if book != nil || !errors.Is(err, ErrCacheStorage) || !errors.Is(err, cause) {
						t.Fatalf("book=%v error=%v", book, err)
					}
					if fault == nil || fault.written != limit || (boundary == "append" && fault.calls < 2) || len(files) != 2 {
						t.Fatalf("partial write not exercised: %+v files=%d", fault, len(files))
					}
					for _, file := range files {
						if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
							t.Fatal("cache file still open", err)
						}
					}
					if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
						t.Fatal("failed cache leaked", entries, err)
					}
					book, err = OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), root)
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { _ = book.Close() })
					for i := count - 1; i >= 0; i-- {
						value, err := book.shared.get(int64(i))
						if err != nil || value != fmt.Sprintf("value-%d-%s", i, strings.Repeat("x", 80)) {
							t.Fatal(i, value, err)
						}
					}
					if err := book.Close(); err != nil {
						t.Fatal(err)
					}
					if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
						t.Fatal("retry cache leaked", entries, err)
					}
				})
			}
		}
	}
}

func TestStreamSharedStorageCreationAndNonStorageErrors(t *testing.T) {
	parts := streamTestParts()
	data := zippedWorkbook(t, parts)
	path := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), path); !errors.Is(err, ErrCacheStorage) || !errors.Is(err, syscall.ENOTDIR) {
		t.Fatal("creation failure lost classification", err)
	}
	if body, err := os.ReadFile(path); err != nil || string(body) != "keep" {
		t.Fatal("caller file changed", err)
	}
	for _, cancelled := range []bool{false, true} {
		parts["xl/sharedStrings.xml"] = "<sst><si><t>broken"
		data = zippedWorkbook(t, parts)
		ctx, cancel := context.WithCancel(context.Background())
		root := t.TempDir()
		var files []*os.File
		book, err := openStream(ctx, bytes.NewReader(data), int64(len(data)), root, func(_ string, file *os.File) io.Writer {
			files = append(files, file)
			if cancelled {
				cancel()
			}
			return file
		})
		cancel()
		if book != nil || err == nil || errors.Is(err, ErrCacheStorage) || errors.Is(err, context.Canceled) != cancelled {
			t.Fatal(book, err)
		}
		if len(files) != 2 {
			t.Fatal("did not reach cache creation")
		}
		for _, file := range files {
			if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal(err)
			}
		}
		if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
			t.Fatal(entries, err)
		}
	}
}
