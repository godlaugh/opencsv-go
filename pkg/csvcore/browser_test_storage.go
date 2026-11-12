//go:build opencsv_browser_test

package csvcore

import (
	"io"
	"os"
)

// NewBrowserTestPagedOffsets wraps writes before use, preserving real file and
// directory ownership. It is excluded from production builds.
func NewBrowserTestPagedOffsets(root string, wrap func(*os.File) io.Writer) (*PagedOffsets, error) {
	store, err := NewPagedOffsets(root)
	if err != nil {
		return nil, err
	}
	store.buffer.Reset(wrap(store.writer))
	return store, nil
}

// NewBrowserTestRowStore preserves ownership of both data and offset files.
func NewBrowserTestRowStore(root string, wrap func(string, *os.File) io.Writer) (*RowStore, error) {
	store, err := NewRowStore(root)
	if err != nil {
		return nil, err
	}
	store.buffer.Reset(wrap("row-data", store.writer))
	store.offsets.buffer.Reset(wrap("row-offsets", store.offsets.writer))
	return store, nil
}
