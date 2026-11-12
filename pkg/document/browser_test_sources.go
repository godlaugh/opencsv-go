//go:build opencsv_browser_test

package document

import (
	"context"
	"io"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

// SetBrowserTestSources installs real-file wrappers before the test server starts.
// This method is excluded from normal builds; never call it on a running manager.
func (manager *Manager) SetBrowserTestSources(preview func(*os.File) io.ReaderAt, index func(*os.File) io.ReadCloser, window func(context.Context, *os.File) io.ReaderAt) {
	manager.previewSource, manager.indexSource, manager.windowSource = preview, index, window
}

// SetBrowserTestOffsets installs the storage factory before serving requests.
func (manager *Manager) SetBrowserTestOffsets(factory func(string) (*csvcore.PagedOffsets, error)) {
	manager.newOffsets = factory
}

// SetBrowserTestRows installs the row-store factory before serving requests.
func (manager *Manager) SetBrowserTestRows(factory func(string) (*csvcore.RowStore, error)) {
	manager.newRows = factory
}

// SetBrowserTestWorkbooks installs the workbook factory before serving requests.
func (manager *Manager) SetBrowserTestWorkbooks(factory func(context.Context, string, io.ReaderAt, int64) (*xlsx.StreamWorkbook, error)) {
	manager.openWorkbook = factory
}

// SetBrowserTestSorts installs the native store factory before serving requests.
func (manager *Manager) SetBrowserTestSorts(factory func(context.Context, string, int) (*queryview.Store, error)) {
	manager.newSort = factory
}
