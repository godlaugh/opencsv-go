//go:build opencsv_browser_test

package queryview

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
)

type BrowserTestStoreState struct {
	Dir                  string
	Closed, NativeClosed bool
	DiskBytes            int64
}

// NewBrowserTestStore changes only owned scratch permissions or an engine-local
// spill quota. Native memory/thread limits are unchanged. Excluded from normal builds.
func NewBrowserTestStore(ctx context.Context, root string, keys int, failure string, wrap func(*os.File) io.Writer, observe func(BrowserTestStoreState)) (*Store, error) {
	store, err := New(ctx, root, keys)
	if err != nil {
		return nil, err
	}
	store.wrapView = wrap
	if observe != nil {
		store.observeClose = func(closed bool) {
			state := BrowserTestStoreState{Dir: store.dir, Closed: closed}
			if closed {
				state.NativeClosed = store.conn == nil && store.connector == nil && store.appender == nil
			} else {
				state.DiskBytes, _ = store.DiskBytes()
			}
			observe(state)
		}
		store.observeClose(false)
	}
	switch failure {
	case "":
	case "permission":
		err = os.Mkdir(filepath.Join(store.dir, "spill"), 0500)
	case "quota":
		_, err = store.conn.ExecContext(ctx, "SET max_temp_directory_size = '4MiB'", nil)
	default:
		err = errors.New("unknown native test fault")
	}
	if err != nil {
		return nil, errors.Join(err, store.Close())
	}
	return store, nil
}
