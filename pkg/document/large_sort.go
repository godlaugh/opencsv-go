package document

import (
	"context"
	"errors"
	"reflect"
	"slices"

	"github.com/opencsv/opencsv/pkg/queryview"
)

type LargeSortOptions struct {
	Keys   []SortKey           `json:"keys"`
	Filter *LargeFilterOptions `json:"filter,omitempty"`
}

type LargeSortStatus struct {
	QueryIdentity
	State          string           `json:"state"`
	Phase          string           `json:"phase"`
	ProcessedRows  int              `json:"processedRows"`
	Rows           int64            `json:"rows"`
	Error          string           `json:"error,omitempty"`
	RecoveryEngine string           `json:"recoveryEngine,omitempty"`
	Result         *LargeViewStatus `json:"result,omitempty"`
}

type largeSort struct {
	ctx               context.Context
	cancel            context.CancelFunc
	done              chan struct{}
	store             *queryview.Store
	input             *largeView
	keys              []SortKey
	replayKeys        []SortKey
	replayUnavailable bool
	filter            *LargeFilterOptions
	match             func([]string) (bool, error)
	cacheKey          string
	status            LargeSortStatus // manager.mu protects status; store transfers only after done
}

func cloneLargeFilter(options *LargeFilterOptions) *LargeFilterOptions {
	if options == nil {
		return nil
	}
	copy := *options
	copy.Column = cloneOpenOption(options.Column)
	copy.QueryCell = cloneOpenOption(options.QueryCell)
	copy.Values = append([]string(nil), options.Values...)
	return &copy
}

func cloneLargeViewStatus(status LargeViewStatus) LargeViewStatus {
	status.SortKeys = append([]SortKey(nil), status.SortKeys...)
	status.ReplayKeys = append([]SortKey(nil), status.ReplayKeys...)
	status.PendingSort = cloneOpenOption(status.PendingSort)
	return status
}

func cloneLargeSortStatus(status LargeSortStatus) LargeSortStatus {
	if status.Result != nil {
		result := cloneLargeViewStatus(*status.Result)
		status.Result = &result
	}
	return status
}

func currentLargeViewLocked(session *Session) LargeViewStatus {
	status := sourceViewStatus(session)
	if session.large.view != nil && session.large.view.status.Generation == session.LargeRead.Generation {
		status = cloneLargeViewStatus(session.large.view.status)
	}
	if job := session.large.sort; job != nil && job.status.Generation == session.LargeRead.Generation && job.status.Result == nil && (job.status.State == "running" || job.status.State == "ready") {
		identity := job.status.QueryIdentity
		status.PendingSort = &identity
	}
	return status
}

func (manager *Manager) StartLargeSort(ctx context.Context, id string, generation uint64, options LargeSortOptions) (LargeSortStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var reference *QueryIdentity
	if options.Filter != nil {
		resolved, identity, err := manager.resolveLargeFilterCell(ctx, id, generation, *options.Filter)
		if err != nil {
			return LargeSortStatus{}, err
		}
		options.Filter, reference = &resolved, identity
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return LargeSortStatus{}, err
	}
	defer large.control.Unlock()
	if err := manager.validateFilterCellView(reference); err != nil {
		return LargeSortStatus{}, err
	}
	return manager.startLargeSortLocked(ctx, id, large, options)
}

// Replacement and publication use the control lock, but the worker never takes
// it: close/cancel can join a blocked worker without a lock cycle.
func (manager *Manager) startLargeSortLocked(ctx context.Context, id string, large *largeReadSession, options LargeSortOptions) (LargeSortStatus, error) {
	if err := ctx.Err(); err != nil {
		return LargeSortStatus{}, err
	}
	if _, err := manager.IndexStatus(id); err != nil {
		return LargeSortStatus{}, err
	}
	keys, err := normalizeSortKeyList(options.Keys)
	if err != nil {
		return LargeSortStatus{}, err
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || large.closing || large.restarting || session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return LargeSortStatus{}, errors.New("source is unavailable for sorting")
	}
	identity := sourceViewStatus(session).QueryIdentity
	input, filter := large.view, cloneLargeFilter(options.Filter)
	current := input
	header := session.Document.Metadata.Dialect.HasHeader
	datasetKey := large.datasetKey
	indexReady := session.LargeRead.State == "ready" && session.LargeRead.TotalRowsFinal && large.index.Complete
	inputReady := true
	if input != nil {
		inputReady = input.status.State == "ready" && input.status.TotalFinal
	}
	var headers []string
	if header && len(session.Document.Preview) > 0 {
		headers = append([]string(nil), session.Document.Headers()...)
	}
	manager.mu.Unlock()
	var match func([]string) (bool, error)
	if filter != nil {
		match, err = compileLargeFilter(*filter, headers)
		if err != nil {
			return LargeSortStatus{}, err
		}
		input = nil
		inputReady = true
	} else if input != nil {
		filter = cloneLargeFilter(input.filter)
	}
	var previous []SortKey
	var unavailable bool
	if input != nil {
		previous, unavailable = input.status.ReplayKeys, input.status.ReplayUnavailable
	}
	replayKeys, replayUnavailable := replaySortOrder(keys, previous, unavailable)
	if current != nil && current.sorted != nil && slices.Equal(keys, current.status.SortKeys) && (options.Filter == nil ||
		(reflect.DeepEqual(filter, current.filter) && !current.status.ReplayUnavailable && slices.Equal(replayKeys, current.status.ReplayKeys))) {
		manager.retireSort(large)
		manager.mu.Lock()
		defer manager.mu.Unlock()
		if large.closing || session.LargeRead.State == "stale" || ctx.Err() != nil {
			return LargeSortStatus{}, ErrQueryIdentity
		}
		large.nextQuery++
		identity.JobID = large.nextQuery
		result := cloneLargeViewStatus(current.status)
		jobContext, cancel := context.WithCancel(context.Background())
		job := &largeSort{ctx: jobContext, cancel: cancel, done: make(chan struct{}), keys: keys, filter: filter,
			status: LargeSortStatus{QueryIdentity: identity, State: "ready", Phase: "cached", Rows: result.Rows, Result: &result,
				RecoveryEngine: current.sorted.Info().RecoveryEngine}}
		close(job.done)
		large.sort = job
		return cloneLargeSortStatus(job.status), nil
	}
	sortKey := ""
	if !replayUnavailable && datasetKey != "" {
		sortKey = sortQueryCacheKey(datasetKey, filter, replayKeys, header)
	}
	if cache := manager.persistentCache(); cache != nil && indexReady && inputReady && sortKey != "" {
		if store, meta, ok := cache.LoadSort(sortKey); ok {
			manager.retireSort(large)
			manager.retireViewSearch(large)
			manager.retireValues(large)
			manager.mu.Lock()
			if large.closing || session.LargeRead.State == "stale" || ctx.Err() != nil {
				manager.mu.Unlock()
				_ = store.Close()
				return LargeSortStatus{}, ErrQueryIdentity
			}
			old := large.view
			large.viewVersion++
			large.nextQuery++
			jobIdentity := identity
			jobIdentity.JobID = large.nextQuery
			viewIdentity := jobIdentity
			viewIdentity.ViewVersion = large.viewVersion
			viewCtx, viewCancel := context.WithCancel(context.Background())
			readCtx, cancelReaders := context.WithCancel(context.Background())
			view := &largeView{ctx: viewCtx, cancel: viewCancel, done: make(chan struct{}), readContext: readCtx, cancelReaders: cancelReaders,
				sorted: store, filter: filter, cacheKey: sortKey, changed: make(chan struct{}),
				status: LargeViewStatus{QueryIdentity: viewIdentity, Active: true, State: "ready",
					Rows: meta.Rows, ProcessedRows: meta.ProcessedRows, TotalFinal: true,
					SortKeys: append([]SortKey(nil), keys...), ReplayKeys: append([]SortKey(nil), meta.ReplayKeys...), ReplayUnavailable: meta.ReplayUnavailable}}
			close(view.done)
			large.view = view
			result := cloneLargeViewStatus(view.status)
			jobContext, cancel := context.WithCancel(context.Background())
			job := &largeSort{ctx: jobContext, cancel: cancel, done: make(chan struct{}), keys: keys, replayKeys: meta.ReplayKeys, replayUnavailable: meta.ReplayUnavailable, filter: filter, cacheKey: sortKey,
				status: LargeSortStatus{QueryIdentity: jobIdentity, State: "ready", Phase: "cached", ProcessedRows: meta.ProcessedRows, Rows: result.Rows, Result: &result,
					RecoveryEngine: store.Info().RecoveryEngine}}
			close(job.done)
			large.sort = job
			status := cloneLargeSortStatus(job.status)
			manager.mu.Unlock()
			releaseLargeView(old)
			return status, nil
		}
	}
	manager.retireSort(large)
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if large.closing || ctx.Err() != nil {
		return LargeSortStatus{}, errors.New("sort start was cancelled")
	}
	large.nextQuery++
	identity.JobID = large.nextQuery
	jobContext, cancel := context.WithCancel(context.Background())
	job := &largeSort{ctx: jobContext, cancel: cancel, done: make(chan struct{}),
		input: input, keys: keys, replayKeys: replayKeys, replayUnavailable: replayUnavailable, filter: filter, match: match, cacheKey: sortKey,
		status: LargeSortStatus{QueryIdentity: identity, State: "running", Phase: "queued"}}
	if input != nil {
		input.readers.Add(1)
	}
	large.sort = job
	epoch := large.windows
	epoch.running.Add(1)
	go manager.runLargeSort(epoch, job, header)
	return job.status, nil
}

func (manager *Manager) runLargeSort(epoch *windowEpoch, job *largeSort, header bool) {
	defer epoch.running.Done()
	defer close(job.done)
	if job.input != nil {
		defer job.input.readers.Done()
	}
	stop := context.AfterFunc(epoch.ctx, job.cancel)
	defer stop()
	var err error
	select {
	case manager.sortSlots <- struct{}{}:
		defer func() { <-manager.sortSlots }()
		if manager.newSort != nil {
			if manager.nativeStorage != nil {
				err = errors.New("native storage diagnostics require the production sort factory")
			} else {
				job.store, err = manager.newSort(job.ctx, job.status.DocumentID, 1)
			}
		} else if manager.nativeStorage != nil {
			job.store, err = manager.nativeStorage.NewStore(job.ctx, "", 1)
		} else {
			job.store, err = queryview.New(job.ctx, "", 1)
		}
	case <-job.ctx.Done():
		err = job.ctx.Err()
	}
	if err != nil {
		manager.mu.Lock()
		if job.ctx.Err() != nil {
			job.status.State = "cancelled"
		} else {
			job.status.State, job.status.Error = "failed", err.Error()
		}
		manager.mu.Unlock()
		return
	}
	manager.mu.Lock()
	job.status.Phase = "scanning"
	manager.mu.Unlock()
	var combined []byte
	handle := func(_ int, source int, record []string) error {
		if header && source == 0 {
			return nil
		}
		if job.match != nil {
			matched, err := job.match(record)
			if err != nil || !matched {
				return err
			}
		}
		if len(job.keys) == 1 {
			key := job.keys[0]
			return job.store.Append(job.ctx, int64(source), queryview.Key(cellValue(record, key.Column), queryview.Mode(key.Mode), key.Descending))
		}
		// Typed keys are prefix-free, so concatenation preserves tuple order.
		// Store.Append copies the bytes; reuse this buffer without retaining rows.
		combined = combined[:0]
		for _, key := range job.keys {
			combined = append(combined, queryview.Key(cellValue(record, key.Column), queryview.Mode(key.Mode), key.Descending)...)
		}
		err := job.store.Append(job.ctx, int64(source), combined)
		// A single very wide row must not pin its buffer for the remaining scan.
		if cap(combined) > 64<<10 {
			combined = nil
		}
		return err
	}
	progress := func(rows int) error {
		manager.mu.Lock()
		job.status.ProcessedRows, job.status.Rows = rows, job.store.Rows()
		manager.mu.Unlock()
		return job.ctx.Err()
	}
	if job.input == nil {
		err = manager.scanLargeRows(job.ctx, job.status.DocumentID, job.status.Generation,
			func(row int, record []string) error { return handle(row, row, record) }, progress)
	} else {
		err = manager.scanFilteredRows(job.ctx, job.input, handle, progress)
	}
	if err == nil {
		manager.mu.Lock()
		job.status.Phase = "ordering"
		manager.mu.Unlock()
		err = job.store.Seal(job.ctx)
		if err == nil && job.store.Rows() >= queryview.MaxWindowRows {
			err = job.store.PrepareSearchMap(job.ctx)
		}
	}
	if job.ctx.Err() != nil {
		err = job.ctx.Err()
	}
	if err != nil {
		err = errors.Join(err, job.store.Close())
		job.store = nil
	} else if job.cacheKey != "" && !job.replayUnavailable {
		if cache := manager.persistentCache(); cache != nil {
			manager.mu.Lock()
			processed := job.status.ProcessedRows
			inputComplete := job.input == nil || (job.input.status.State == "ready" && job.input.status.TotalFinal)
			manager.mu.Unlock()
			if inputComplete {
				_ = cache.PutSort(job.cacheKey, job.store, 1, processed, job.replayKeys, job.replayUnavailable)
			}
		}
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	switch {
	case err == nil:
		job.status.State, job.status.Phase = "ready", "prepared"
		job.status.RecoveryEngine = job.store.Info().RecoveryEngine
	case errors.Is(err, context.Canceled):
		job.status.State = "cancelled"
	default:
		job.status.State, job.status.Error = "failed", err.Error()
	}
}

func (manager *Manager) retireSort(large *largeReadSession) {
	manager.mu.Lock()
	job := large.sort
	large.sort = nil
	if job != nil {
		job.cancel()
	}
	manager.mu.Unlock()
	if job != nil {
		<-job.done
		if job.store != nil {
			_ = job.store.Close()
			job.store = nil
		}
	}
}

func (manager *Manager) sortLocked(identity QueryIdentity) (*Session, *largeSort, error) {
	session := manager.sessions[identity.DocumentID]
	if session == nil || session.large == nil || session.large.sort == nil || session.large.closing || session.large.restarting || session.LargeRead.Generation != identity.Generation {
		return nil, nil, ErrQueryIdentity
	}
	job := session.large.sort
	if job.status.QueryIdentity != identity {
		return nil, nil, ErrQueryIdentity
	}
	if session.LargeRead.State == "stale" {
		return nil, nil, ErrLargeSourceStale
	}
	return session, job, nil
}

// A status poll publishes a fully prepared mapping under control. Until this
// transaction, readers keep using the previous view, even after worker EOF.
func (manager *Manager) LargeSortStatus(identity QueryIdentity) (LargeSortStatus, error) {
	if _, err := manager.IndexStatus(identity.DocumentID); err != nil {
		return LargeSortStatus{}, err
	}
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return LargeSortStatus{}, err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	session, job, err := manager.sortLocked(identity)
	if err != nil {
		manager.mu.Unlock()
		return LargeSortStatus{}, err
	}
	prepared := job.status.State == "ready" && job.status.Result == nil
	manager.mu.Unlock()
	if prepared {
		<-job.done
		manager.retireViewSearch(large)
		manager.retireValues(large)
		manager.mu.Lock()
		if large.closing || session.LargeRead.State == "stale" || large.viewVersion != identity.ViewVersion || job.ctx.Err() != nil {
			manager.mu.Unlock()
			return LargeSortStatus{}, ErrQueryIdentity
		}
		old := large.view
		large.viewVersion++
		resultIdentity := identity
		resultIdentity.ViewVersion = large.viewVersion
		ctx, cancel := context.WithCancel(context.Background())
		readCtx, cancelReaders := context.WithCancel(context.Background())
		view := &largeView{ctx: ctx, cancel: cancel, done: make(chan struct{}), readContext: readCtx, cancelReaders: cancelReaders,
			sorted: job.store, filter: job.filter, cacheKey: job.cacheKey, changed: make(chan struct{}), status: LargeViewStatus{QueryIdentity: resultIdentity,
				Active: true, State: "ready", Rows: job.status.Rows, ProcessedRows: job.status.ProcessedRows, TotalFinal: true,
				SortKeys: append([]SortKey(nil), job.keys...), ReplayKeys: append([]SortKey(nil), job.replayKeys...), ReplayUnavailable: job.replayUnavailable}}
		close(view.done)
		large.view, job.store = view, nil
		result := cloneLargeViewStatus(view.status)
		job.status.Result, job.status.Phase = &result, "complete"
		manager.mu.Unlock()
		releaseLargeView(old)
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	return cloneLargeSortStatus(job.status), nil
}

func (manager *Manager) CancelLargeSort(identity QueryIdentity) (LargeSortStatus, error) {
	large, err := manager.largeControl(identity.DocumentID, identity.Generation)
	if err != nil {
		return LargeSortStatus{}, err
	}
	defer large.control.Unlock()
	manager.mu.Lock()
	_, job, err := manager.sortLocked(identity)
	if err != nil {
		manager.mu.Unlock()
		return LargeSortStatus{}, err
	}
	if job.status.Result != nil || job.status.State == "cancelled" || job.status.State == "failed" {
		status := cloneLargeSortStatus(job.status)
		manager.mu.Unlock()
		return status, nil
	}
	job.cancel()
	manager.mu.Unlock()
	<-job.done
	if job.store != nil {
		_ = job.store.Close()
		job.store = nil
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	job.status.State = "cancelled"
	return cloneLargeSortStatus(job.status), nil
}
