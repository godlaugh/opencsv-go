package document

import (
	"context"
	"errors"
	"sync"

	"github.com/opencsv/opencsv/pkg/queryview"
)

type LargeValuesStatus struct {
	QueryIdentity
	queryview.ValueStats
	Column        int    `json:"column"`
	State         string `json:"state"`
	ProcessedRows int    `json:"processedRows"`
	TotalFinal    bool   `json:"totalFinal"`
	Error         string `json:"error,omitempty"`
}

type LargeValuesPage struct {
	queryview.ValuePage
	Status LargeValuesStatus `json:"status"`
}

type largeValues struct {
	ctx           context.Context
	cancel        context.CancelFunc
	done          chan struct{}
	readContext   context.Context
	cancelReaders context.CancelFunc
	readers       sync.WaitGroup
	store         *queryview.ValueStore
	view          *largeView
	status        LargeValuesStatus // manager.mu guards status
}

func (manager *Manager) StartLargeValues(ctx context.Context, id string, generation uint64, column int) (LargeValuesStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if column < 0 {
		return LargeValuesStatus{}, errors.New("column must be non-negative")
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return LargeValuesStatus{}, err
	}
	defer large.control.Unlock()
	store, err := queryview.NewValues(ctx, "")
	if err != nil {
		return LargeValuesStatus{}, err
	}
	manager.retireValues(large)
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[id]
	if large.closing || session == nil || session.LargeRead.State == "stale" || ctx.Err() != nil {
		_ = store.Close()
		return LargeValuesStatus{}, errors.New("source is unavailable for column values")
	}
	identity := sourceViewStatus(session).QueryIdentity
	large.nextQuery++
	identity.JobID = large.nextQuery
	jobCtx, cancel := context.WithCancel(context.Background())
	readCtx, cancelReaders := context.WithCancel(context.Background())
	job := &largeValues{ctx: jobCtx, cancel: cancel, done: make(chan struct{}), readContext: readCtx, cancelReaders: cancelReaders,
		store: store, view: large.view, status: LargeValuesStatus{QueryIdentity: identity, Column: column, State: "running"}}
	large.values = job
	if job.view != nil {
		job.view.readers.Add(1)
	}
	epoch := large.windows
	epoch.running.Add(1)
	go manager.runLargeValues(epoch, job, session.Document.Metadata.Dialect.HasHeader)
	return job.status, nil
}

func (manager *Manager) retireValues(large *largeReadSession) {
	manager.mu.Lock()
	job := large.values
	large.values = nil
	if job != nil {
		job.cancel()
		job.cancelReaders()
	}
	manager.mu.Unlock()
	if job != nil {
		<-job.done
		job.readers.Wait()
		_ = job.store.Close()
	}
}

func (manager *Manager) runLargeValues(epoch *windowEpoch, job *largeValues, header bool) {
	defer epoch.running.Done()
	defer close(job.done)
	if job.view != nil {
		defer job.view.readers.Done()
	}
	stop := context.AfterFunc(epoch.ctx, job.cancel)
	defer stop()
	handle := func(_ int, row int, record []string) error {
		if header && row == 0 {
			return nil
		}
		return job.store.Append(job.ctx, cellValue(record, job.status.Column))
	}
	progress := func(rows int) error {
		stats, err := job.store.Publish(job.ctx)
		if err != nil {
			return err
		}
		manager.mu.Lock()
		job.status.ValueStats, job.status.ProcessedRows = stats, rows
		manager.mu.Unlock()
		return nil
	}
	var err error
	if job.view == nil {
		err = manager.scanLargeRows(job.ctx, job.status.DocumentID, job.status.Generation,
			func(row int, record []string) error { return handle(row, row, record) }, progress)
	} else {
		err = manager.scanFilteredRows(job.ctx, job.view, handle, progress)
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	job.status.ValueStats = job.store.WriterStats()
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
	if err != nil && !errors.Is(err, context.Canceled) {
		job.status.Error = err.Error()
	}
}

func (manager *Manager) valuesLocked(identity QueryIdentity) (*Session, *largeValues, error) {
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.large.values == nil || session.large.closing || session.large.restarting {
		return nil, nil, ErrQueryIdentity
	}
	job := session.large.values
	if job.status.QueryIdentity != identity || session.LargeRead.Generation != identity.Generation || session.large.viewVersion != identity.ViewVersion {
		return nil, nil, ErrQueryIdentity
	}
	if session.LargeRead.State == "stale" {
		return nil, nil, ErrLargeSourceStale
	}
	return session, job, nil
}

func (manager *Manager) LargeValuesStatus(identity QueryIdentity) (LargeValuesStatus, error) {
	if _, err := manager.IndexStatus(identity.DocumentID); err != nil {
		return LargeValuesStatus{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	_, job, err := manager.valuesLocked(identity)
	if err != nil {
		return LargeValuesStatus{}, err
	}
	return job.status, nil
}

func (manager *Manager) CancelLargeValues(identity QueryIdentity) (LargeValuesStatus, error) {
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return LargeValuesStatus{}, err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	_, job, err := manager.valuesLocked(identity)
	if err == nil {
		job.cancel()
	}
	manager.mu.Unlock()
	if err != nil {
		return LargeValuesStatus{}, err
	}
	<-job.done
	return manager.LargeValuesStatus(identity)
}

func (manager *Manager) CloseLargeValues(identity QueryIdentity) error {
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	if large.values == nil || large.values.status.QueryIdentity != identity {
		err = ErrQueryIdentity
	}
	manager.mu.Unlock()
	if err != nil {
		return err
	}
	manager.retireValues(large)
	return nil
}

func (manager *Manager) LargeValuesPage(ctx context.Context, identity QueryIdentity, after int64, limit int, query string) (LargeValuesPage, error) {
	return manager.LargeValuesPageDirection(ctx, identity, after, limit, query, false)
}

func (manager *Manager) LargeValuesPageDirection(ctx context.Context, identity QueryIdentity, cursor int64, limit int, query string, previous bool) (LargeValuesPage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, err := manager.LargeValuesStatus(identity); err != nil {
		return LargeValuesPage{}, err
	}
	manager.mu.Lock()
	session, job, err := manager.valuesLocked(identity)
	if err != nil {
		manager.mu.Unlock()
		return LargeValuesPage{}, err
	}
	epoch := session.large.windows
	epoch.running.Add(1)
	job.readers.Add(1)
	manager.mu.Unlock()
	defer epoch.running.Done()
	defer job.readers.Done()
	ctx, cancel := context.WithCancel(ctx)
	stopRead, stopEpoch := context.AfterFunc(job.readContext, cancel), context.AfterFunc(epoch.ctx, cancel)
	defer func() { stopRead(); stopEpoch(); cancel() }()
	page, err := job.store.PageDirection(ctx, cursor, limit, query, previous)
	if err != nil {
		return LargeValuesPage{}, err
	}
	status, err := manager.LargeValuesStatus(identity)
	// Page counts are one committed snapshot. A worker can finish after this
	// read, so a smaller snapshot must not inherit its later final flag.
	status.TotalFinal = status.TotalFinal && status.Rows == page.Rows
	if status.State == "ready" && !status.TotalFinal {
		status.State = "running"
	}
	status.ValueStats = page.ValueStats
	return LargeValuesPage{ValuePage: page, Status: status}, errors.Join(err, ctx.Err())
}
