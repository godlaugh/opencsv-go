package document

import (
	"context"
	"errors"
	"reflect"
	"sync"

	"github.com/opencsv/opencsv/pkg/queryview"
)

var ErrQueryIdentity = errors.New("query changed; refresh the active job")

type QueryIdentity struct {
	DocumentID  string `json:"documentId"`
	Generation  uint64 `json:"generation"`
	Worksheet   string `json:"worksheet,omitempty"`
	ViewVersion uint64 `json:"viewVersion"`
	JobID       uint64 `json:"jobId"`
}

type SearchStatus struct {
	QueryIdentity
	Scope             SearchScope `json:"scope"`
	State             string      `json:"state"`
	ProcessedRows     int         `json:"processedRows"`
	Matches           int64       `json:"matches"`
	TotalFinal        bool        `json:"totalFinal"`
	Error             string      `json:"error,omitempty"`
	Phase             string      `json:"phase,omitempty"`
	SourceRowsScanned int         `json:"sourceRowsScanned,omitempty"`
}

type SearchPage struct {
	Status  SearchStatus `json:"status"`
	Matches []Match      `json:"matches"`
	Offset  int64        `json:"offset"`
}

type largeSearch struct {
	ctx           context.Context
	cancel        context.CancelFunc
	done          chan struct{}
	readContext   context.Context
	cancelReaders context.CancelFunc
	readers       sync.WaitGroup
	log           *queryview.RowLog
	matcher       matcher
	options       FindOptions
	view          *largeView
	cacheKey      string
	status        SearchStatus // manager.mu protects all status fields
}

func (manager *Manager) StartLargeSearch(ctx context.Context, id string, generation uint64, options FindOptions) (SearchStatus, error) {
	scope, err := normalizeSearchScope(options.Scope)
	if err != nil {
		return SearchStatus{}, err
	}
	options.Scope = scope
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return SearchStatus{}, err
	}
	if options.Query == "" {
		return SearchStatus{}, errors.New("search query is required")
	}
	if options.Column != nil && *options.Column < 0 {
		return SearchStatus{}, errors.New("column must be non-negative")
	}
	if len(options.Cells) > 10000 {
		return SearchStatus{}, errors.New("search cell scope exceeds its request budget")
	}
	for _, cell := range options.Cells {
		if cell.Row < 0 || cell.Col < 0 {
			return SearchStatus{}, errors.New("invalid search cell coordinate")
		}
	}
	options.Column, options.Cells = cloneOpenOption(options.Column), append([]Cell(nil), options.Cells...)
	match, err := newMatcher(options)
	if err != nil {
		return SearchStatus{}, err
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return SearchStatus{}, err
	}
	defer large.control.Unlock()
	if _, err := manager.IndexStatus(id); err != nil {
		return SearchStatus{}, err
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large != large || large.closing || large.restarting || session.LargeRead.Generation != generation {
		manager.mu.Unlock()
		return SearchStatus{}, ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return SearchStatus{}, ErrLargeSourceStale
	}
	if err := ctx.Err(); err != nil {
		manager.mu.Unlock()
		return SearchStatus{}, err
	}
	view := large.view
	if options.Scope == SearchSource {
		view = nil
	}
	datasetKey := large.datasetKey
	header := session.Document.Metadata.Dialect.HasHeader
	indexReady := session.LargeRead.State == "ready" && session.LargeRead.TotalRowsFinal && large.index.Complete
	viewKey := ""
	viewReady := true
	if view != nil {
		viewKey = view.cacheKey
		viewReady = view.status.State == "ready" && view.status.TotalFinal
	}
	if job := large.search; job != nil {
		_, _, valid := manager.searchLocked(job.status.QueryIdentity)
		if valid == nil && job.status.State == "ready" && job.status.TotalFinal && job.view == view &&
			job.readContext.Err() == nil && reflect.DeepEqual(options, job.options) {
			// Completed logs are immutable. A late work cancellation does not
			// invalidate their independently owned readers or accepted result.
			status := job.status
			manager.mu.Unlock()
			return status, nil
		}
	}
	manager.mu.Unlock()
	manager.retireSearch(large)
	if err := ctx.Err(); err != nil {
		return SearchStatus{}, err
	}
	width := 2
	if view != nil {
		width = 3
	}
	searchKey := ""
	if datasetKey != "" && (view == nil || viewKey != "") {
		searchKey = searchQueryCacheKey(datasetKey, viewKey, options, header)
	}
	if cache := manager.persistentCache(); cache != nil && indexReady && viewReady && searchKey != "" {
		if log, meta, ok := cache.LoadSearch(searchKey, width); ok {
			manager.mu.Lock()
			defer manager.mu.Unlock()
			session = manager.sessions[id]
			if large.closing || session == nil || session.LargeRead.State == "stale" || ctx.Err() != nil || (view != nil && large.view != view) {
				_ = log.Close()
				return SearchStatus{}, errors.New("source is unavailable for search")
			}
			large.nextQuery++
			jobContext, cancel := context.WithCancel(context.Background())
			readContext, cancelReaders := context.WithCancel(context.Background())
			identity := QueryIdentity{DocumentID: id, Generation: generation, JobID: large.nextQuery, ViewVersion: large.viewVersion}
			if workbook := session.Document.Metadata.Workbook; workbook != nil {
				identity.Worksheet = workbook.SelectedSheetPath
			}
			job := &largeSearch{ctx: jobContext, cancel: cancel, done: make(chan struct{}), readContext: readContext, cancelReaders: cancelReaders,
				log: log, matcher: match, options: options, view: view, cacheKey: searchKey,
				status: SearchStatus{QueryIdentity: identity, Scope: scope, State: "ready", Phase: "complete",
					ProcessedRows: meta.ProcessedRows, Matches: meta.Matches, TotalFinal: true, SourceRowsScanned: meta.SourceRowsScanned}}
			close(job.done)
			large.search = job
			return job.status, nil
		}
	}
	log, err := queryview.NewRowLog("", width)
	if err != nil {
		return SearchStatus{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session = manager.sessions[id]
	if large.closing || session == nil || session.LargeRead.State == "stale" || ctx.Err() != nil {
		_ = log.Close()
		return SearchStatus{}, errors.New("source is unavailable for search")
	}
	large.nextQuery++
	jobContext, cancel := context.WithCancel(context.Background())
	readContext, cancelReaders := context.WithCancel(context.Background())
	identity := QueryIdentity{DocumentID: id, Generation: generation, JobID: large.nextQuery, ViewVersion: large.viewVersion}
	if workbook := session.Document.Metadata.Workbook; workbook != nil {
		identity.Worksheet = workbook.SelectedSheetPath
	}
	job := &largeSearch{ctx: jobContext, cancel: cancel, done: make(chan struct{}), readContext: readContext, cancelReaders: cancelReaders,
		log: log, matcher: match, options: options, view: view, cacheKey: searchKey, status: SearchStatus{QueryIdentity: identity, Scope: scope, State: "running"}}
	if view != nil {
		view.readers.Add(1)
	}
	large.search = job
	epoch := large.windows
	epoch.running.Add(1)
	go manager.runLargeSearch(large, epoch, job, session.Document.Metadata.Dialect.HasHeader)
	return job.status, nil
}

// Called with large.control held, so publication/replacement cannot race Close.
func (manager *Manager) retireViewSearch(large *largeReadSession) {
	manager.mu.Lock()
	sourceSearch := large.search != nil && large.search.options.Scope == SearchSource
	manager.mu.Unlock()
	if !sourceSearch {
		manager.retireSearch(large)
	}
}

// Called with large.control held, so publication/replacement cannot race Close.
func (manager *Manager) retireSearch(large *largeReadSession) {
	manager.mu.Lock()
	job := large.search
	large.search = nil
	if job != nil {
		job.cancel()
		job.cancelReaders()
	}
	manager.mu.Unlock()
	if job != nil {
		<-job.done
		job.readers.Wait()
		_ = job.log.Close()
	}
}

func (manager *Manager) runLargeSearch(large *largeReadSession, epoch *windowEpoch, job *largeSearch, header bool) {
	defer epoch.running.Done()
	defer close(job.done)
	if job.view != nil {
		defer job.view.readers.Done()
	}
	stopEpoch := context.AfterFunc(epoch.ctx, job.cancel)
	stopWriter := context.AfterFunc(job.ctx, func() { _ = job.log.CloseWriter() })
	scope := cellScope(job.options.Cells)
	visit := func(row int, record []string, appendMatch func(int, int) error) error {
		if header && row == 0 {
			return nil
		}
		first, end := 0, len(record)
		if column := job.options.Column; column != nil {
			if *column >= end {
				return nil
			}
			first, end = *column, *column+1
		}
		for col := first; col < end; col++ {
			if err := job.ctx.Err(); err != nil {
				return err
			}
			if !cellInScope(scope, row, col) {
				continue
			}
			if job.matcher.matches(record[col]) {
				if err := appendMatch(row, col); err != nil {
					return err
				}
			}
		}
		return nil
	}
	var ordinal int
	appendLog := func(row, col int) error {
		if job.view == nil {
			return job.log.Append(job.ctx, int64(row), int64(col))
		}
		return job.log.Append(job.ctx, int64(row), int64(col), int64(ordinal))
	}
	handle := func(position, row int, record []string) error {
		ordinal = position
		return visit(row, record, appendLog)
	}
	progress := func(rows int) error {
		count, err := job.log.Publish(job.ctx)
		if err != nil {
			return err
		}
		manager.mu.Lock()
		job.status.ProcessedRows, job.status.Matches = rows, count
		manager.mu.Unlock()
		return nil
	}
	var err error
	manager.mu.Lock()
	sourceRows := large.index.Rows
	if header {
		sourceRows--
	}
	mapped := job.view != nil && job.view.sorted != nil && job.view.sorted.HasSearchMap() && job.view.status.Rows >= int64((sourceRows+1)/2)
	manager.mu.Unlock()
	if mapped {
		err = manager.scanMappedSearch(job, handle, visit, progress)
	} else if job.view != nil {
		err = manager.scanFilteredRows(job.ctx, job.view, handle, progress)
	} else {
		err = manager.scanLargeRows(job.ctx, job.status.DocumentID, job.status.Generation,
			func(row int, record []string) error { return handle(row, row, record) }, progress)
	}
	stopEpoch()
	stopWriter()
	err = errors.Join(err, job.log.CloseWriter())
	if err == nil && job.ctx.Err() == nil && job.cacheKey != "" {
		if cache := manager.persistentCache(); cache != nil {
			manager.mu.Lock()
			matches, processed, scanned := job.status.Matches, job.status.ProcessedRows, job.status.SourceRowsScanned
			viewComplete := job.view == nil || (job.view.status.State == "ready" && job.view.status.TotalFinal)
			manager.mu.Unlock()
			if viewComplete {
				width := 2
				if job.view != nil {
					width = 3
				}
				_ = cache.PutSearch(job.cacheKey, job.log, width, matches, processed, scanned)
			}
		}
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if job.ctx.Err() != nil {
		err = job.ctx.Err()
	}
	switch {
	case err == nil:
		job.status.State, job.status.TotalFinal, job.status.Phase = "ready", true, "complete"
	case errors.Is(err, context.Canceled):
		job.status.State = "cancelled"
	case errors.Is(err, ErrLargeSourceStale):
		job.status.State = "stale"
	default:
		job.status.State = "failed"
	}
	if err != nil {
		job.status.Error = err.Error()
	}
}

func (manager *Manager) searchLocked(identity QueryIdentity) (*Session, *largeSearch, error) {
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.large.search == nil || session.large.restarting || session.large.closing {
		return nil, nil, ErrQueryIdentity
	}
	job := session.large.search
	if identity != job.status.QueryIdentity || session.LargeRead.Generation != identity.Generation ||
		(job.options.Scope != SearchSource && session.large.viewVersion != identity.ViewVersion) {
		return nil, nil, ErrQueryIdentity
	}
	if session.LargeRead.State == "stale" {
		return nil, nil, ErrLargeSourceStale
	}
	return session, job, nil
}

func (manager *Manager) LargeSearchStatus(identity QueryIdentity) (SearchStatus, error) {
	if _, err := manager.IndexStatus(identity.DocumentID); err != nil {
		return SearchStatus{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	_, job, err := manager.searchLocked(identity)
	if err != nil {
		return SearchStatus{}, err
	}
	return job.status, nil
}

func (manager *Manager) CancelLargeSearch(identity QueryIdentity) (SearchStatus, error) {
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return SearchStatus{}, err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	_, job, err := manager.searchLocked(identity)
	if err == nil {
		job.cancel()
	}
	manager.mu.Unlock()
	if err != nil {
		return SearchStatus{}, err
	}
	<-job.done
	manager.mu.Lock()
	defer manager.mu.Unlock()
	return job.status, nil
}

func (manager *Manager) LargeSearchPage(ctx context.Context, identity QueryIdentity, offset int64, limit int) (SearchPage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if offset < 0 || limit < 1 || limit > 200 {
		return SearchPage{}, errors.New("search pages require a nonnegative offset and 1 to 200 matches")
	}
	if _, err := manager.IndexStatus(identity.DocumentID); err != nil {
		return SearchPage{}, err
	}
	manager.mu.Lock()
	session, job, err := manager.searchLocked(identity)
	if err != nil {
		manager.mu.Unlock()
		return SearchPage{}, err
	}
	epoch := session.large.windows
	epoch.running.Add(1)
	job.readers.Add(1)
	status := job.status
	manager.mu.Unlock()
	defer epoch.running.Done()
	defer job.readers.Done()
	ctx, cancel := context.WithCancel(ctx)
	stopRead, stopEpoch := context.AfterFunc(job.readContext, cancel), context.AfterFunc(epoch.ctx, cancel)
	defer func() { stopRead(); stopEpoch(); cancel() }()
	ids, err := job.log.Window(ctx, status.Matches, offset, limit)
	if err != nil {
		return SearchPage{}, err
	}
	width := 2
	if job.view != nil {
		width = 3
	}
	page := SearchPage{Status: status, Offset: offset, Matches: make([]Match, 0, len(ids)/width)}
	lastRow := -1
	var record []string
	for i := 0; i < len(ids); i += width {
		row, col := int(ids[i]), int(ids[i+1])
		if row != lastRow {
			values, err := manager.readLargeRecord(ctx, identity.DocumentID, identity.Generation, row)
			if err != nil {
				return SearchPage{}, err
			}
			record, lastRow = values, row
		}
		matched, ranges := job.matcher.ranges(cellValue(record, col))
		if !matched {
			return SearchPage{}, ErrLargeSourceStale
		}
		// Values stay in source windows; match pages carry bounded locators/ranges.
		match := newFindMatch(row, col, "", ranges)
		if job.view != nil {
			ordinal := int(ids[i+2])
			match.ViewRow = &ordinal
		}
		page.Matches = append(page.Matches, match)
	}
	if err := ctx.Err(); err != nil {
		return SearchPage{}, err
	}
	return page, nil
}
