package document

import (
	"errors"
)

func (manager *Manager) scanMappedSearch(job *largeSearch, handle func(int, int, []string) error, visit func(int, []string, func(int, int) error) error, progress func(int) error) (resultErr error) {
	view := job.view
	// Publish a real sorted prefix before the sequential scan. Later native
	// output excludes this prefix, so navigation and counts never move backwards.
	prefix := min(1024, int(view.status.Rows))
	if err := manager.scanSortedRowsRange(job.ctx, view, 0, prefix, handle, progress); err != nil {
		return err
	}
	if int64(prefix) == view.status.Rows {
		return nil
	}
	manager.mu.Lock()
	job.status.Phase = "queued"
	manager.mu.Unlock()
	select {
	case <-job.ctx.Done():
		return job.ctx.Err()
	case manager.sortSlots <- struct{}{}:
		defer func() { <-manager.sortSlots }()
	}
	search, err := view.sorted.NewMappedSearch(job.ctx, "")
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, search.Close()) }()
	manager.mu.Lock()
	job.status.Phase = "scanning-source"
	manager.mu.Unlock()
	appendMatch := func(row, column int) error { return search.Append(job.ctx, int64(row), int64(column)) }
	err = manager.scanLargeRowsWithSource(job.ctx, job.status.DocumentID, job.status.Generation,
		func(row int, record []string) error { return visit(row, record, appendMatch) },
		func(rows int) error {
			manager.mu.Lock()
			job.status.SourceRowsScanned = rows
			manager.mu.Unlock()
			return job.ctx.Err()
		}, manager.windowSource)
	if err != nil {
		return err
	}
	manager.mu.Lock()
	job.status.Phase = "ordering"
	manager.mu.Unlock()
	if _, err := manager.LargeViewStatus(view.status.QueryIdentity); err != nil {
		return err
	}
	return search.Finish(job.ctx, int64(prefix), job.log, func(rows int64) error {
		if _, err := manager.LargeViewStatus(view.status.QueryIdentity); err != nil {
			return err
		}
		return progress(int(rows))
	})
}
