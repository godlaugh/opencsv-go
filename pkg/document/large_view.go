package document

import (
	"context"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/sqlexpr"
)

type LargeFilterOptions struct {
	Mode          string          `json:"mode"`
	Query         string          `json:"query,omitempty"`
	QueryCell     *LargeQueryCell `json:"queryCell,omitempty"`
	Column        *int            `json:"column,omitempty"`
	CaseSensitive bool            `json:"caseSensitive,omitempty"`
	Expression    string          `json:"expression,omitempty"`
	Values        []string        `json:"values,omitempty"`
	IncludeBlank  bool            `json:"includeBlank,omitempty"`
	ExcludeValues bool            `json:"excludeValues,omitempty"`
}

type LargeViewStatus struct {
	QueryIdentity
	Active            bool           `json:"active"`
	State             string         `json:"state"`
	ProcessedRows     int            `json:"processedRows"`
	Rows              int64          `json:"rows"`
	TotalFinal        bool           `json:"totalFinal"`
	Error             string         `json:"error,omitempty"`
	SortKeys          []SortKey      `json:"sortKeys,omitempty"`
	ReplayKeys        []SortKey      `json:"replayKeys,omitempty"`
	ReplayUnavailable bool           `json:"replayUnavailable,omitempty"`
	PendingSort       *QueryIdentity `json:"pendingSort,omitempty"`
}

type LargeViewWindow struct {
	csvcore.RecordWindow
	Status         LargeViewStatus `json:"status"`
	TotalRowsFinal bool            `json:"totalRowsFinal"`
	Pending        bool            `json:"pending"`
}

type largeView struct {
	ctx           context.Context
	cancel        context.CancelFunc
	done          chan struct{}
	readContext   context.Context
	cancelReaders context.CancelFunc
	readers       sync.WaitGroup
	log           *queryview.RowLog
	sorted        *queryview.Store
	filter        *LargeFilterOptions
	cacheKey      string
	status        LargeViewStatus // manager.mu protects status and changed
	changed       chan struct{}
}

func compileLargeFilter(options LargeFilterOptions, headers []string) (func([]string) (bool, error), error) {
	if options.QueryCell != nil {
		return nil, errors.New("query cell must be resolved before compiling a filter")
	}
	if options.Column != nil && *options.Column < 0 {
		return nil, errors.New("column must be non-negative")
	}
	switch options.Mode {
	case "", "contains":
		query := options.Query
		if !options.CaseSensitive {
			query = strings.ToLower(query)
		}
		filter := FilterOptions{Query: options.Query, Column: cloneOpenOption(options.Column), CaseSensitive: options.CaseSensitive}
		return func(record []string) (bool, error) {
			if query == "" {
				return true, nil
			}
			return filterRecordContains(record, filter, query), nil
		}, nil
	case "values":
		if options.Column == nil || len(options.Values) > 10000 {
			return nil, errors.New("value filters require a column and at most 10000 selected values")
		}
		column := *options.Column
		selected, blank := selectedValueFilterSet(ValueFilterOptions{Values: options.Values, IncludeBlank: options.IncludeBlank})
		return func(record []string) (bool, error) {
			matched := valueFilterMatches(cellValue(record, column), selected, blank)
			return matched != options.ExcludeValues, nil
		}, nil
	case "sql":
		program, err := sqlexpr.Compile(stripWhere(options.Expression), headers)
		if err != nil {
			return nil, err
		}
		return program.Eval, nil
	default:
		return nil, errors.New("unsupported filter mode")
	}
}

func sourceViewStatus(session *Session) LargeViewStatus {
	status := session.LargeRead
	identity := QueryIdentity{DocumentID: session.ID, Generation: status.Generation, ViewVersion: session.large.viewVersion}
	if workbook := session.Document.Metadata.Workbook; workbook != nil {
		identity.Worksheet = workbook.SelectedSheetPath
	}
	rows := status.AvailableRows
	if session.Document.Metadata.Dialect.HasHeader {
		rows = max(0, rows-1)
	}
	return LargeViewStatus{QueryIdentity: identity, State: status.State, ProcessedRows: status.IndexedRows,
		Rows: int64(rows), TotalFinal: status.TotalRowsFinal, Error: status.Error}
}

func (manager *Manager) CurrentLargeView(id string, generation uint64) (LargeViewStatus, error) {
	if _, err := manager.IndexStatus(id); err != nil {
		return LargeViewStatus{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[id]
	if session == nil || session.large == nil || session.LargeRead.Generation != generation || session.large.closing || session.large.restarting {
		return LargeViewStatus{}, ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		return LargeViewStatus{}, ErrLargeSourceStale
	}
	return currentLargeViewLocked(session), nil
}

func (manager *Manager) StartLargeFilter(ctx context.Context, id string, generation uint64, options LargeFilterOptions) (LargeViewStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return LargeViewStatus{}, err
	}
	options, reference, err := manager.resolveLargeFilterCell(ctx, id, generation, options)
	if err != nil {
		return LargeViewStatus{}, err
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return LargeViewStatus{}, err
	}
	defer large.control.Unlock()
	if err := manager.validateFilterCellView(reference); err != nil {
		return LargeViewStatus{}, err
	}
	if _, err := manager.IndexStatus(id); err != nil {
		return LargeViewStatus{}, err
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large != large || large.closing || large.restarting || session.LargeRead.Generation != generation {
		manager.mu.Unlock()
		return LargeViewStatus{}, ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return LargeViewStatus{}, ErrLargeSourceStale
	}
	var headers []string
	header := session.Document.Metadata.Dialect.HasHeader
	if header && len(session.Document.Preview) > 0 {
		headers = append([]string(nil), session.Document.Headers()...)
	}
	identity := sourceViewStatus(session).QueryIdentity
	var sortKeys []SortKey
	filter := cloneLargeFilter(&options)
	datasetKey := large.datasetKey
	indexReady := session.LargeRead.State == "ready" && session.LargeRead.TotalRowsFinal && large.index.Complete
	current := large.view
	reuse := current != nil && current.log != nil && current.sorted == nil && current.ctx.Err() == nil &&
		current.status.State == "ready" && current.status.TotalFinal && reflect.DeepEqual(filter, current.filter)
	if large.view != nil {
		sortKeys = append([]SortKey(nil), large.view.status.SortKeys...)
	}
	manager.mu.Unlock()
	if len(sortKeys) > 0 {
		if _, err := manager.startLargeSortLocked(ctx, id, large, LargeSortOptions{Keys: sortKeys, Filter: &options}); err != nil {
			return LargeViewStatus{}, err
		}
		return manager.CurrentLargeView(id, generation)
	}
	match, err := compileLargeFilter(options, headers)
	if err != nil {
		return LargeViewStatus{}, err
	}
	if reuse {
		// A repeated filter still supersedes pending work, but keeps the immutable
		// completed mapping and its identity for readers.
		manager.retireViewSearch(large)
		manager.retireSort(large)
		manager.retireValues(large)
		manager.mu.Lock()
		defer manager.mu.Unlock()
		if session.LargeRead.State == "stale" {
			return LargeViewStatus{}, ErrLargeSourceStale
		}
		if large.closing || ctx.Err() != nil || current.ctx.Err() != nil {
			return LargeViewStatus{}, context.Canceled
		}
		return cloneLargeViewStatus(current.status), nil
	}
	filterKey := filterQueryCacheKey(datasetKey, options, header)
	if cache := manager.persistentCache(); cache != nil && indexReady && filterKey != "" {
		if log, rows, processed, ok := cache.LoadFilter(filterKey); ok {
			manager.mu.Lock()
			unavailable := large.closing || session.LargeRead.State == "stale" || ctx.Err() != nil
			manager.mu.Unlock()
			if unavailable {
				_ = log.Close()
				return LargeViewStatus{}, errors.New("source is unavailable for filtering")
			}
			manager.retireViewSearch(large)
			manager.retireView(large)
			manager.mu.Lock()
			defer manager.mu.Unlock()
			if large.closing || session.LargeRead.State == "stale" || ctx.Err() != nil {
				_ = log.Close()
				return LargeViewStatus{}, context.Canceled
			}
			large.viewVersion++
			large.nextQuery++
			identity.ViewVersion, identity.JobID = large.viewVersion, large.nextQuery
			jobContext, cancel := context.WithCancel(context.Background())
			readContext, cancelReaders := context.WithCancel(context.Background())
			view := &largeView{ctx: jobContext, cancel: cancel, done: make(chan struct{}), readContext: readContext,
				cancelReaders: cancelReaders, log: log, filter: filter, cacheKey: filterKey, changed: make(chan struct{}),
				status: LargeViewStatus{QueryIdentity: identity, Active: true, State: "ready", ProcessedRows: processed, Rows: rows, TotalFinal: true}}
			close(view.done)
			large.view = view
			return cloneLargeViewStatus(view.status), nil
		}
	}
	log, err := queryview.NewRowLog("", 1)
	if err != nil {
		return LargeViewStatus{}, err
	}
	manager.mu.Lock()
	unavailable := large.closing || session.LargeRead.State == "stale" || ctx.Err() != nil
	manager.mu.Unlock()
	if unavailable {
		_ = log.Close()
		return LargeViewStatus{}, errors.New("source is unavailable for filtering")
	}
	manager.retireViewSearch(large)
	manager.retireView(large)
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if large.closing || ctx.Err() != nil {
		_ = log.Close()
		return LargeViewStatus{}, context.Canceled
	}
	large.viewVersion++
	large.nextQuery++
	identity.ViewVersion, identity.JobID = large.viewVersion, large.nextQuery
	jobContext, cancel := context.WithCancel(context.Background())
	readContext, cancelReaders := context.WithCancel(context.Background())
	view := &largeView{ctx: jobContext, cancel: cancel, done: make(chan struct{}), readContext: readContext,
		cancelReaders: cancelReaders, log: log, filter: filter, cacheKey: filterKey, changed: make(chan struct{}),
		status: LargeViewStatus{QueryIdentity: identity, Active: true, State: "running"}}
	large.view = view
	epoch := large.windows
	epoch.running.Add(1)
	go manager.runLargeFilter(epoch, view, header, match)
	return view.status, nil
}

func notifyViewLocked(view *largeView) {
	close(view.changed)
	view.changed = make(chan struct{})
}

func (manager *Manager) runLargeFilter(epoch *windowEpoch, view *largeView, header bool, match func([]string) (bool, error)) {
	defer epoch.running.Done()
	defer close(view.done)
	stopEpoch := context.AfterFunc(epoch.ctx, view.cancel)
	stopWriter := context.AfterFunc(view.ctx, func() { _ = view.log.CloseWriter() })
	err := manager.scanLargeRows(view.ctx, view.status.DocumentID, view.status.Generation, func(row int, record []string) error {
		if header && row == 0 {
			return nil
		}
		matched, err := match(record)
		if err != nil {
			return fmt.Errorf("row %d: %w", row+1, err)
		}
		if matched {
			return view.log.Append(view.ctx, int64(row))
		}
		return nil
	}, func(rows int) error {
		count, err := view.log.Publish(view.ctx)
		if err != nil {
			return err
		}
		manager.mu.Lock()
		view.status.ProcessedRows, view.status.Rows = rows, count
		notifyViewLocked(view)
		manager.mu.Unlock()
		return nil
	})
	stopEpoch()
	stopWriter()
	err = errors.Join(err, view.log.CloseWriter())
	if err == nil && view.ctx.Err() == nil && view.cacheKey != "" {
		if cache := manager.persistentCache(); cache != nil {
			manager.mu.Lock()
			rows, processed := view.status.Rows, view.status.ProcessedRows
			manager.mu.Unlock()
			_ = cache.PutFilter(view.cacheKey, view.log, rows, processed)
		}
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if view.ctx.Err() != nil {
		err = view.ctx.Err()
	}
	switch {
	case err == nil:
		view.status.State, view.status.TotalFinal = "ready", true
	case errors.Is(err, context.Canceled):
		view.status.State = "cancelled"
	case errors.Is(err, ErrLargeSourceStale):
		view.status.State = "stale"
	default:
		view.status.State = "failed"
	}
	if err != nil {
		view.status.Error = err.Error()
	}
	notifyViewLocked(view)
}

// The control lock serializes replacements. Readers are cancelled and joined
// before removing the row map, independently of source-window ownership.
func (manager *Manager) retireView(large *largeReadSession) {
	manager.retireSort(large)
	manager.retireValues(large)
	manager.mu.Lock()
	view := large.view
	large.view = nil
	manager.mu.Unlock()
	releaseLargeView(view)
}

func releaseLargeView(view *largeView) {
	if view != nil {
		view.cancel()
		view.cancelReaders()
		<-view.done
		view.readers.Wait()
		if view.log != nil {
			_ = view.log.Close()
		}
		if view.sorted != nil {
			_ = view.sorted.Close()
		}
	}
}

func (manager *Manager) ClearLargeView(id string, generation uint64) (LargeViewStatus, error) {
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return LargeViewStatus{}, err
	}
	defer large.control.Unlock()
	manager.retireViewSearch(large)
	manager.retireView(large)
	manager.mu.Lock()
	large.viewVersion++
	manager.mu.Unlock()
	return manager.CurrentLargeView(id, generation)
}

func (manager *Manager) LargeViewStatus(identity QueryIdentity) (LargeViewStatus, error) {
	status, err := manager.CurrentLargeView(identity.DocumentID, identity.Generation)
	if err == nil && identity != status.QueryIdentity {
		err = ErrQueryIdentity
	}
	return status, err
}

const MaxLargeViewStatusWait = time.Second

// Wait only for termination, not every prefix update. This preserves the progress
// polling cadence while delivering completion without another client-side delay.
func (manager *Manager) WaitLargeViewStatus(ctx context.Context, identity QueryIdentity, wait time.Duration) (LargeViewStatus, error) {
	if wait < 0 || wait > MaxLargeViewStatusWait {
		return LargeViewStatus{}, errors.New("view status wait must be between 0 and 1000 ms")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return LargeViewStatus{}, err
	}
	status, err := manager.LargeViewStatus(identity)
	if err != nil || wait == 0 || !status.Active || status.State != "running" {
		return status, err
	}
	manager.mu.Lock()
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.LargeRead.Generation != identity.Generation || session.large.closing || session.large.restarting {
		manager.mu.Unlock()
		return LargeViewStatus{}, ErrIndexGeneration
	}
	view := session.large.view
	if view == nil || view.status.QueryIdentity != identity {
		manager.mu.Unlock()
		return LargeViewStatus{}, ErrQueryIdentity
	}
	done, retired := view.done, view.readContext.Done()
	manager.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-done:
	case <-retired:
	case <-timer.C:
	}
	if err := ctx.Err(); err != nil {
		return LargeViewStatus{}, err
	}
	return manager.LargeViewStatus(identity)
}

func (manager *Manager) CancelLargeFilter(identity QueryIdentity) (LargeViewStatus, error) {
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return LargeViewStatus{}, err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	view := large.view
	if view == nil || view.status.QueryIdentity != identity {
		manager.mu.Unlock()
		return LargeViewStatus{}, ErrQueryIdentity
	}
	view.cancel()
	manager.mu.Unlock()
	<-view.done
	return manager.LargeViewStatus(identity)
}

func (manager *Manager) ReadLargeViewWindow(ctx context.Context, identity QueryIdentity, start, count int) (LargeViewWindow, error) {
	return manager.readLargeViewWindow(ctx, identity, start, count, false, func(ctx context.Context, rows []int) (LargeWindow, error) {
		return manager.readLargeMappedWindow(ctx, identity.DocumentID, identity.Generation, rows)
	})
}

func (manager *Manager) ReadLargeViewDisplayWindow(ctx context.Context, identity QueryIdentity, start, count int) (LargeViewWindow, error) {
	return manager.readLargeViewWindow(ctx, identity, start, count, true, func(ctx context.Context, rows []int) (LargeWindow, error) {
		return manager.readLargeDisplayRows(ctx, identity.DocumentID, identity.Generation, 0, len(rows), rows)
	})
}

func (manager *Manager) readLargeViewWindow(ctx context.Context, identity QueryIdentity, start, count int, displayOnly bool, read func(context.Context, []int) (LargeWindow, error)) (LargeViewWindow, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if start < 0 || count < 1 || count > csvcore.MaxProgressiveWindowRows {
		return LargeViewWindow{}, csvcore.ErrIndexWindowLimit
	}
	if _, err := manager.LargeViewStatus(identity); err != nil {
		return LargeViewWindow{}, err
	}
	manager.mu.Lock()
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.large.viewVersion != identity.ViewVersion || session.large.closing || session.large.restarting {
		manager.mu.Unlock()
		return LargeViewWindow{}, ErrQueryIdentity
	}
	view, epoch := session.large.view, session.large.windows
	if view != nil && view.status.Generation != identity.Generation {
		view = nil
	}
	status := sourceViewStatus(session)
	if view != nil {
		status = cloneLargeViewStatus(view.status)
	}
	if status.QueryIdentity != identity {
		manager.mu.Unlock()
		return LargeViewWindow{}, ErrQueryIdentity
	}
	if view != nil {
		view.readers.Add(1)
	}
	epoch.running.Add(1)
	header := session.Document.Metadata.Dialect.HasHeader
	manager.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stopEpoch := context.AfterFunc(epoch.ctx, cancel)
	defer func() { stopEpoch(); cancel() }()
	if view != nil {
		defer view.readers.Done()
		stop := context.AfterFunc(view.readContext, cancel)
		defer stop()
	}
	window := LargeViewWindow{RecordWindow: csvcore.RecordWindow{Start: start, TotalRows: int(status.Rows), Rows: [][]string{}, SourceRows: []int{}},
		Status: status, TotalRowsFinal: status.TotalFinal, Pending: !status.TotalFinal && int64(start)+int64(count) > status.Rows}
	var ids []int64
	if view != nil {
		var err error
		if view.sorted != nil {
			ids, err = view.sorted.Window(int64(start), count)
		} else {
			ids, err = view.log.Window(ctx, status.Rows, int64(start), count)
		}
		if err != nil {
			return window, err
		}
	} else {
		for row := start; row < int(status.Rows) && len(ids) < count; row++ {
			source := row
			if header {
				source++
			}
			ids = append(ids, int64(source))
		}
	}
	if len(ids) > 0 {
		sources := make([]int, len(ids))
		for position, id := range ids {
			if id < 0 || int64(int(id)) != id {
				return window, ErrIncompleteSource
			}
			sources[position] = int(id)
		}
		part, err := read(ctx, sources)
		if err != nil {
			return window, err
		}
		if len(part.Rows) != len(ids) && !(displayOnly && len(part.Rows) > 0 && len(part.Rows) < len(ids)) {
			return window, ErrIncompleteSource
		}
		window.Rows, window.SourceRows = part.Rows, part.SourceRows
		window.TruncatedCells = part.TruncatedCells
	}
	if _, err := manager.LargeViewStatus(identity); err != nil {
		return window, err
	}
	return window, ctx.Err()
}

// Filter maps are in source order. Merge their bounded ID pages with one source
// scan instead of reopening a source window for every sparse matching row.
// The caller pins view.readers until this scan returns.
func (manager *Manager) scanFilteredRows(ctx context.Context, view *largeView, handle func(int, int, []string) error, progress func(int) error) error {
	if view.sorted != nil {
		return manager.scanSortedRows(ctx, view, handle, progress)
	}
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(view.readContext, cancel)
	defer func() { stop(); cancel() }()
	var ids []int64
	var ordinal int64
	position := 0
	next := func() (int64, error) {
		for position >= len(ids) {
			manager.mu.Lock()
			status, changed := view.status, view.changed
			manager.mu.Unlock()
			if ordinal < status.Rows {
				var err error
				ids, err = view.log.Window(ctx, status.Rows, ordinal, 1024)
				position = 0
				if err != nil {
					return 0, err
				}
				continue
			}
			if status.TotalFinal && status.State == "ready" {
				return -1, nil
			}
			if status.State != "running" {
				return 0, fmt.Errorf("%w: filter %s", ErrIncompleteSource, status.State)
			}
			select {
			case <-ctx.Done():
				return 0, ctx.Err()
			case <-changed:
			}
		}
		return ids[position], nil
	}
	complete := errors.New("filtered view EOF")
	err := manager.scanLargeRows(ctx, view.status.DocumentID, view.status.Generation, func(row int, record []string) error {
		source, err := next()
		if err != nil {
			return err
		}
		if source < 0 {
			return complete
		}
		if int64(row) > source {
			return errors.New("filter mapping is not in source order")
		}
		if int64(row) == source {
			if err := handle(int(ordinal), row, record); err != nil {
				return err
			}
			ordinal++
			position++
			if position == len(ids) {
				if err := progress(int(ordinal)); err != nil {
					return err
				}
				source, err := next()
				if err != nil {
					return err
				}
				if source < 0 {
					return complete
				}
			}
		}
		return nil
	}, func(int) error { return progress(int(ordinal)) })
	if err != nil && !errors.Is(err, complete) {
		return err
	}
	if source, err := next(); err != nil {
		return err
	} else if source != -1 {
		return ErrIncompleteSource
	}
	return progress(int(ordinal))
}

// Sorted scans pin one source handle and decode bounded mapped pages. Physical
// read order is local to a page; visitors always see the original visible order.
func (manager *Manager) scanSortedRows(ctx context.Context, view *largeView, handle func(int, int, []string) error, progress func(int) error) error {
	return manager.scanSortedRowsRange(ctx, view, 0, int(view.status.Rows), handle, progress)
}

func (manager *Manager) scanSortedRowsRange(ctx context.Context, view *largeView, start, end int, handle func(int, int, []string) error, progress func(int) error) error {
	if start < 0 || end < start || int64(end) > view.status.Rows {
		return errors.New("invalid sorted scan range")
	}
	identity := view.status.QueryIdentity
	manager.mu.Lock()
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.LargeRead.Generation != identity.Generation || session.large.restarting || session.large.closing {
		manager.mu.Unlock()
		return ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return ErrLargeSourceStale
	}
	large, epoch, index := session.large, session.large.windows, session.large.index
	path, base, metadata, store := session.WorkingPath, large.base, session.Document.Metadata, large.rowStore()
	epoch.running.Add(1)
	manager.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(view.readContext, cancel)
	stopEpoch := context.AfterFunc(epoch.ctx, cancel)
	defer func() { stop(); stopEpoch(); cancel() }()
	if !index.Complete {
		return ErrIncompleteSource
	}
	reader, file, err := openLargeSource(ctx, large, path, base)
	if err != nil {
		if errors.Is(err, ErrLargeSourceStale) {
			manager.markLargeStale(identity.DocumentID, large, identity.Generation)
		}
		return err
	}
	defer reader.Close()
	if file != nil {
		defer closeFileOnCancel(ctx, file)()
	}
	var source io.ReaderAt = reader
	if file != nil && manager.windowSource != nil {
		source = manager.windowSource(ctx, file)
	}
	validate := func() error {
		if err := manager.largeWindowContextError(ctx, identity.DocumentID, large); err != nil {
			return err
		}
		manager.mu.Lock()
		current := manager.sessions[identity.DocumentID]
		valid := current != nil && current.large == large && current.LargeRead.Generation == identity.Generation &&
			large.windows == epoch && large.view == view && large.viewVersion == identity.ViewVersion && !large.restarting && !large.closing
		manager.mu.Unlock()
		if !valid {
			return ErrQueryIdentity
		}
		if err := checkLargeSource(large, path, file, base); err != nil {
			manager.markLargeStale(identity.DocumentID, large, identity.Generation)
			return err
		}
		return nil
	}
	if err := validate(); err != nil {
		return err
	}
	for start < end {
		count := min(1024, end-start)
		ids, err := view.sorted.Window(int64(start), count)
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			return ErrIncompleteSource
		}
		sources := make([]int, len(ids))
		for i, id := range ids {
			if id < 0 || id >= int64(index.Rows) {
				return ErrIncompleteSource
			}
			sources[i] = int(id)
		}
		count = len(sources)
		var records [][]string
		for {
			if store != nil {
				records, err = store.ReadRows(ctx, index, sources[:count])
			} else {
				records, err = csvcore.ReadProgressiveRows(ctx, source, metadata, index, sources[:count])
			}
			if errors.Is(err, csvcore.ErrIndexWindowLimit) && count == 1 {
				var record []string
				if store != nil {
					record, err = store.ReadRecord(ctx, index, sources[0])
				} else {
					record, err = csvcore.ReadProgressiveRecord(ctx, source, metadata, index, sources[0])
				}
				records = [][]string{record}
			}
			if !errors.Is(err, csvcore.ErrIndexWindowLimit) || count == 1 {
				break
			}
			count = max(1, count/2)
		}
		if err != nil {
			if sourceErr := validate(); sourceErr != nil {
				return sourceErr
			}
			return err
		}
		if len(records) != count {
			return ErrIncompleteSource
		}
		if err := validate(); err != nil {
			return err
		}
		for index, record := range records {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := handle(start+index, sources[index], record); err != nil {
				return err
			}
		}
		if err := validate(); err != nil {
			return err
		}
		start += len(records)
		if err := progress(start); err != nil {
			return err
		}
	}
	if _, err := manager.LargeViewStatus(view.status.QueryIdentity); err != nil {
		return err
	}
	return progress(end)
}
