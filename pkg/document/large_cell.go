package document

import (
	"context"
	"strings"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

type LargeCellPage struct {
	csvcore.CellPage
	DocumentID string `json:"documentId"`
	Generation uint64 `json:"generation"`
	Row        int    `json:"row"`
	Column     int    `json:"column"`
}

func (manager *Manager) ReadLargeCellPage(ctx context.Context, id string, generation uint64, row, column, offset, limit int) (LargeCellPage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if row < 0 || column < 0 || offset < 0 || limit < 2 || limit > csvcore.MaxCellPageUnits {
		return LargeCellPage{}, csvcore.ErrCellPage
	}
	if err := ctx.Err(); err != nil {
		return LargeCellPage{}, err
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large == nil || generation != session.LargeRead.Generation || session.large.closing || session.large.restarting {
		manager.mu.Unlock()
		return LargeCellPage{}, ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return LargeCellPage{}, ErrLargeSourceStale
	}
	large, epoch, index := session.large, session.large.windows, session.large.index
	store, path, base := large.rowStore(), session.WorkingPath, large.base
	epoch.running.Add(1)
	manager.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(epoch.ctx, cancel)
	defer func() { stop(); cancel() }()
	if row >= index.Rows {
		return LargeCellPage{}, ErrIncompleteSource
	}
	if err := checkLargeSource(large, path, nil, base); err != nil {
		manager.markLargeStale(id, large, generation)
		return LargeCellPage{}, err
	}
	var page csvcore.CellPage
	var err error
	if store != nil {
		page, err = store.ReadCellPage(ctx, index, row, column, offset, limit)
	} else {
		var window LargeWindow
		window, err = manager.ReadLargeWindow(ctx, id, generation, row, 1)
		if err == nil {
			if len(window.Rows) != 1 {
				err = ErrIncompleteSource
			} else {
				value := cellValue(window.Rows[0], column)
				page, err = csvcore.ReadCellPage(ctx, strings.NewReader(value), int64(len(value)), offset, limit)
			}
		}
	}
	if failure := manager.largeWindowContextError(ctx, id, large); failure != nil {
		return LargeCellPage{}, failure
	}
	if changed := checkLargeSource(large, path, nil, base); changed != nil {
		manager.markLargeStale(id, large, generation)
		return LargeCellPage{}, changed
	}
	if err != nil {
		return LargeCellPage{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current := manager.sessions[id]
	if current == nil || current.large != large || current.LargeRead.Generation != generation || large.windows != epoch {
		return LargeCellPage{}, ErrIndexGeneration
	}
	if current.LargeRead.State == "stale" {
		return LargeCellPage{}, ErrLargeSourceStale
	}
	if err = ctx.Err(); err != nil {
		return LargeCellPage{}, err
	}
	return LargeCellPage{CellPage: page, DocumentID: id, Generation: generation, Row: row, Column: column}, nil
}
