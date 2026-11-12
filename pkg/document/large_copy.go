package document

import (
	"context"
	"errors"
	"io"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

type LargeCopyWindow struct {
	LargeViewWindow
	Columns []int `json:"columns"`
	Bytes   int64 `json:"bytes"`
}

// ReadLargeCopyWindow uses the current view's source map, not cached display
// values. It shares window ownership, cancellation and final identity checks.
func (manager *Manager) ReadLargeCopyWindow(ctx context.Context, identity QueryIdentity, start, count int, columns []int, budget int64) (LargeCopyWindow, error) {
	return manager.readLargeCopyWindow(ctx, identity, start, count, columns, budget, false)
}

func (manager *Manager) ReadLargeCopyHeader(ctx context.Context, identity QueryIdentity, columns []int, budget int64) (LargeCopyWindow, error) {
	return manager.readLargeCopyWindow(ctx, identity, 0, 1, columns, budget, true)
}

func (manager *Manager) readLargeCopyWindow(ctx context.Context, identity QueryIdentity, start, count int, columns []int, budget int64, header bool) (LargeCopyWindow, error) {
	if err := csvcore.ValidateCellSelection(count, columns, budget); err != nil {
		return LargeCopyWindow{}, err
	}
	if count > 160 {
		return LargeCopyWindow{}, csvcore.ErrSelectedCellLimit
	}
	columns = append([]int(nil), columns...)
	var used int64
	window, err := manager.readLargeViewWindow(ctx, identity, start, count, false, func(ctx context.Context, rows []int) (LargeWindow, error) {
		return manager.readLargeSourceWindow(ctx, identity.DocumentID, identity.Generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
			if header {
				if !metadata.Dialect.HasHeader {
					return csvcore.ProgressiveWindow{}, errors.New("source has no header row")
				}
				rows = []int{0}
			}
			var values [][]string
			var err error
			if store != nil {
				values, used, err = store.ReadSelectedCells(ctx, index, rows, columns, budget)
			} else {
				values, used, err = csvcore.ReadProgressiveCells(ctx, source, metadata, index, rows, columns, budget)
			}
			return csvcore.ProgressiveWindow{RecordWindow: csvcore.RecordWindow{Rows: values, SourceRows: rows}}, err
		})
	})
	if err != nil {
		return LargeCopyWindow{}, err
	}
	if len(window.Rows) != count || window.Pending {
		return LargeCopyWindow{}, ErrIncompleteSource
	}
	return LargeCopyWindow{LargeViewWindow: window, Columns: columns, Bytes: used}, nil
}
