//go:build opencsv_browser_test

package xlsx

import (
	"context"
	"io"
	"os"
)

// OpenBrowserTestStream wraps actual cache writers; the workbook retains ownership.
// This hook is unavailable in normal builds.
func OpenBrowserTestStream(ctx context.Context, source io.ReaderAt, size int64, cacheRoot string, wrap func(string, *os.File) io.Writer) (*StreamWorkbook, error) {
	return openStream(ctx, source, size, cacheRoot, wrap)
}
