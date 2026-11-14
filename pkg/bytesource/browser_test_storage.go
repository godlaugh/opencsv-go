//go:build opencsv_browser_test

package bytesource

import (
	"io"
	"os"
	"path/filepath"
)

// NewBrowserTestRanges preserves real file ownership while wrapping cache writes.
// It is unavailable in production builds and wraps before admitting readers.
func NewBrowserTestRanges(root string, size int64, wrap func(string, *os.File) io.WriterAt) (*Ranges, error) {
	source, err := NewRanges(root, size)
	if err != nil {
		return nil, err
	}
	source.dataWriter = wrap("source-data", source.data)
	source.bitmapWriter = wrap("source-bitmap", source.bitmap)
	return source, nil
}

type BrowserTestRangeCreationState struct {
	Stage string
	Dir   string
	Files []*os.File
}

// NewBrowserTestRangeCreationFault fails an actual constructor I/O boundary.
// Previously allocated files are real and are reclaimed by newRanges itself.
func NewBrowserTestRangeCreationFault(root string, size int64, stage string, failure error, observe func(BrowserTestRangeCreationState)) (*Ranges, error) {
	state := BrowserTestRangeCreationState{Stage: stage}
	fail := func(current, op, path string) error {
		if current != stage {
			return nil
		}
		observe(state)
		return &os.PathError{Op: op, Path: path, Err: failure}
	}
	files := systemRangeCacheIO()
	files.mkdirTemp = func(root, pattern string) (string, error) {
		if err := fail("directory", "mkdir", root); err != nil {
			return "", err
		}
		dir, err := os.MkdirTemp(root, pattern)
		state.Dir = dir
		return dir, err
	}
	files.openFile = func(path string, flag int, mode os.FileMode) (*os.File, error) {
		if err := fail(filepath.Base(path)+"-create", "open", path); err != nil {
			return nil, err
		}
		file, err := os.OpenFile(path, flag, mode)
		if err == nil {
			state.Files = append(state.Files, file)
		}
		return file, err
	}
	files.truncate = func(file *os.File, size int64) error {
		if err := fail(filepath.Base(file.Name())+"-size", "truncate", file.Name()); err != nil {
			return err
		}
		return file.Truncate(size)
	}
	files.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if stage == "manifest" {
			if err := os.WriteFile(path, data[:min(3, len(data))], mode); err != nil {
				return err
			}
			return fail("manifest", "write", path)
		}
		return os.WriteFile(path, data, mode)
	}
	return newRanges(root, size, files)
}
