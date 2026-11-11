package document

import (
	"context"
	"errors"
	"fmt"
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
	State         string `json:"state"`
	ProcessedRows int    `json:"processedRows"`
	Matches       int64  `json:"matches"`
	TotalFinal    bool   `json:"totalFinal"`
	Error         string `json:"error,omitempty"`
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
	status        SearchStatus // manager.mu protects all status fields
}

func (manager *Manager) StartLargeSearch(ctx context.Context, id string, generation uint64, options FindOptions) (SearchStatus, error) {
	if ctx == nil {
		ctx = context.Background()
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
	match, err := newMatcher(options)
	if err != nil {
		return SearchStatus{}, err
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return SearchStatus{}, err
	}
	defer large.control.Unlock()
	manager.retireSearch(large)
	if err := ctx.Err(); err != nil {
		return SearchStatus{}, err
	}
	log, err := queryview.NewRowLog("", 2)
	if err != nil {
		return SearchStatus{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[id]
	if large.closing || session == nil || session.LargeRead.State == "stale" || ctx.Err() != nil {
		_ = log.Close()
		return SearchStatus{}, errors.New("source is unavailable for search")
	}
	large.nextQuery++
	jobContext, cancel := context.WithCancel(context.Background())
	readContext, cancelReaders := context.WithCancel(context.Background())
	options.Column, options.Cells = cloneOpenOption(options.Column), append([]Cell(nil), options.Cells...)
	identity := QueryIdentity{DocumentID: id, Generation: generation, JobID: large.nextQuery, ViewVersion: 1}
	if workbook := session.Document.Metadata.Workbook; workbook != nil {
		identity.Worksheet = workbook.SelectedSheetPath
	}
	job := &largeSearch{ctx: jobContext, cancel: cancel, done: make(chan struct{}), readContext: readContext, cancelReaders: cancelReaders,
		log: log, matcher: match, options: options, status: SearchStatus{QueryIdentity: identity, State: "running"}}
	large.search = job
	epoch := large.windows
	epoch.running.Add(1)
	go manager.runLargeSearch(large, epoch, job, session.Document.Metadata.Dialect.HasHeader)
	return job.status, nil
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
	stopEpoch := context.AfterFunc(epoch.ctx, job.cancel)
	stopWriter := context.AfterFunc(job.ctx, func() { _ = job.log.CloseWriter() })
	scope := cellScope(job.options.Cells)
	err := manager.scanLargeRows(job.ctx, job.status.DocumentID, job.status.Generation, func(row int, record []string) error {
		if header && row == 0 {
			return nil
		}
		for col, value := range record {
			if err := job.ctx.Err(); err != nil {
				return err
			}
			if job.options.Column != nil && col != *job.options.Column || !cellInScope(scope, row, col) {
				continue
			}
			if job.matcher.matches(value) {
				if err := job.log.Append(job.ctx, int64(row), int64(col)); err != nil {
					return err
				}
			}
		}
		return nil
	}, func(rows int) error {
		count, err := job.log.Publish(job.ctx)
		if err != nil {
			return err
		}
		manager.mu.Lock()
		job.status.ProcessedRows, job.status.Matches = rows, count
		manager.mu.Unlock()
		return nil
	})
	stopEpoch()
	stopWriter()
	err = errors.Join(err, job.log.CloseWriter())
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if job.ctx.Err() != nil {
		err = job.ctx.Err()
	}
	switch {
	case err == nil:
		job.status.State, job.status.TotalFinal = "ready", true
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
	if identity != job.status.QueryIdentity || session.LargeRead.Generation != identity.Generation {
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
	page := SearchPage{Status: status, Offset: offset, Matches: make([]Match, 0, len(ids)/2)}
	lastRow := -1
	var record []string
	for i := 0; i < len(ids); i += 2 {
		row, col := int(ids[i]), int(ids[i+1])
		if row != lastRow {
			window, err := manager.ReadLargeWindow(ctx, identity.DocumentID, identity.Generation, row, 1)
			if err != nil {
				return SearchPage{}, err
			}
			if len(window.Rows) != 1 {
				return SearchPage{}, fmt.Errorf("match row %d is not available", row)
			}
			record, lastRow = window.Rows[0], row
		}
		matched, ranges := job.matcher.ranges(cellValue(record, col))
		if !matched {
			return SearchPage{}, ErrLargeSourceStale
		}
		// Values stay in source windows; match pages carry bounded locators/ranges.
		page.Matches = append(page.Matches, newFindMatch(row, col, "", ranges))
	}
	if err := ctx.Err(); err != nil {
		return SearchPage{}, err
	}
	return page, nil
}
