package document

import (
	"context"
	"errors"
	"io"
	"strings"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

// LargeQueryCell addresses a visible row in one exact source/view generation.
// It is a transient input: stored filters retain the captured literal, not this row.
type LargeQueryCell struct {
	QueryIdentity
	Row    int `json:"row"`
	Column int `json:"column"`
}

func (manager *Manager) resolveLargeFilterCell(ctx context.Context, id string, generation uint64, options LargeFilterOptions) (LargeFilterOptions, *QueryIdentity, error) {
	options = *cloneLargeFilter(&options)
	if options.QueryCell == nil {
		return options, nil, nil
	}
	reference := *options.QueryCell
	if reference.DocumentID != id || reference.Generation != generation {
		return LargeFilterOptions{}, nil, ErrQueryIdentity
	}
	if reference.Row < 0 || reference.Column < 0 || (options.Column != nil && *options.Column < 0) ||
		(options.Mode != "" && options.Mode != "contains") || options.Query != "" || options.Expression != "" ||
		len(options.Values) != 0 || options.IncludeBlank || options.ExcludeValues {
		return LargeFilterOptions{}, nil, errors.New("query cells require an unambiguous contains filter")
	}
	window, err := manager.readLargeViewWindow(ctx, reference.QueryIdentity, reference.Row, 1, false, func(ctx context.Context, rows []int) (LargeWindow, error) {
		return manager.readLargeSourceWindow(ctx, id, generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
			var value string
			var err error
			if store != nil {
				value, err = store.ReadQueryCell(ctx, index, rows[0], reference.Column)
			} else {
				var record []string
				record, err = csvcore.ReadProgressiveRecord(ctx, source, metadata, index, rows[0])
				if err == nil {
					value = strings.Clone(cellValue(record, reference.Column))
				}
			}
			return csvcore.ProgressiveWindow{RecordWindow: csvcore.RecordWindow{Rows: [][]string{{value}}, SourceRows: rows}}, err
		})
	})
	if err != nil {
		return LargeFilterOptions{}, nil, err
	}
	if len(window.Rows) != 1 || window.Pending {
		return LargeFilterOptions{}, nil, ErrIncompleteSource
	}
	if window.Rows[0][0] == "" {
		return LargeFilterOptions{}, nil, errors.New("selected query cell is blank")
	}
	options.Query, options.QueryCell = window.Rows[0][0], nil
	return options, &reference.QueryIdentity, nil
}

// Called under the source control lock after the cancellable read. A concurrent
// view change must invalidate the seed before any existing query is retired.
func (manager *Manager) validateFilterCellView(reference *QueryIdentity) error {
	if reference == nil {
		return nil
	}
	current, err := manager.CurrentLargeView(reference.DocumentID, reference.Generation)
	if err != nil {
		return err
	}
	if current.QueryIdentity != *reference {
		return ErrQueryIdentity
	}
	return nil
}

// ReadLargeFilterLiteral pages the already captured immutable value, not a source
// row that could now denote a different selection. Byte pages may split UTF-8;
// clients decode only the complete sequence.
func (manager *Manager) ReadLargeFilterLiteral(ctx context.Context, identity QueryIdentity, sortJob bool, offset, limit int) (string, int, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if offset < 0 || limit < 1 || limit > 256<<10 {
		return "", 0, errors.New("invalid literal page")
	}
	if _, err := manager.CurrentLargeView(identity.DocumentID, identity.Generation); err != nil {
		return "", 0, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.large.closing || session.large.restarting || session.LargeRead.State == "stale" {
		return "", 0, ErrQueryIdentity
	}
	large := session.large
	var filter *LargeFilterOptions
	if sortJob {
		if large.sort == nil || large.sort.status.QueryIdentity != identity {
			return "", 0, ErrQueryIdentity
		}
		filter = large.sort.filter
	} else {
		if large.view == nil || large.view.status.QueryIdentity != identity {
			return "", 0, ErrQueryIdentity
		}
		filter = large.view.filter
	}
	if filter == nil || (filter.Mode != "" && filter.Mode != "contains") || filter.QueryCell != nil || offset > len(filter.Query) {
		return "", 0, errors.New("complete contains literal unavailable")
	}
	if err := ctx.Err(); err != nil {
		return "", 0, err
	}
	end := offset + min(limit, len(filter.Query)-offset)
	return filter.Query[offset:end], len(filter.Query), nil
}
