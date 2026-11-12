package document

import (
	"context"
	"io"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func (manager *Manager) ReadLargeDisplayWindow(ctx context.Context, id string, generation uint64, start, count int) (LargeWindow, error) {
	return manager.readLargeDisplayRows(ctx, id, generation, start, count, nil)
}

func (manager *Manager) readLargeDisplayRows(ctx context.Context, id string, generation uint64, start, count int, rows []int) (LargeWindow, error) {
	if start < 0 || count < 1 || count > csvcore.MaxProgressiveWindowRows {
		return LargeWindow{}, csvcore.ErrIndexWindowLimit
	}
	return manager.readLargeSourceWindow(ctx, id, generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
		if rows == nil {
			rows = csvcore.DisplayRowRange(index, start, count)
		}
		var window csvcore.RecordWindow
		var err error
		if store != nil {
			window, _, err = store.DisplayRows(ctx, index, rows, int(csvcore.MaxProgressiveWindowBytes))
		} else {
			window, _, err = csvcore.ReadProgressiveDisplayRows(ctx, source, metadata, index, rows, int(csvcore.MaxProgressiveWindowBytes))
		}
		window.Start, window.TotalRows = start, index.Rows
		return csvcore.ProgressiveWindow{RecordWindow: window, TotalRowsFinal: index.Complete, Pending: !index.Complete && len(rows) < count}, err
	})
}
