//go:build opencsv_browser_test

package bytesource

import (
	"io"
	"os"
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
