package document

import (
	"context"
	"errors"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

// Mutable fields belong to the producer. Readers consume session snapshots,
// never these counters, and retain the row store through their window epoch.
type workbookReadState struct {
	store                                      *csvcore.RowStore
	workBytes, processed, missingFormulaCaches int64
}

func (manager *Manager) OpenLargeWorkbookPathContext(ctx context.Context, path string, kind SourceKind, name string, options csvcore.OpenOptions) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	options.HasHeader = cloneOpenOption(options.HasHeader)
	options.HeaderColumns = cloneOpenOption(options.HeaderColumns)
	large := &largeReadSession{options: options, windows: newWindowEpoch()}
	doc, state, index, base, err := prepareWorkbookPreview(ctx, large, path, name, options)
	if err != nil {
		return nil, err
	}
	large.workbook, large.index, large.base = state, index, base
	session, err := manager.admitLarge(ctx, path, name, kind, doc, large)
	if err != nil {
		_ = state.store.Close()
	}
	return session, err
}

func prepareWorkbookPreview(ctx context.Context, large *largeReadSession, path, name string, options csvcore.OpenOptions) (_ csvcore.Document, state *workbookReadState, index csvcore.ProgressiveIndex, base os.FileInfo, err error) {
	var reader largeReader
	var file *os.File
	var size int64
	if large.ranges != nil {
		size = large.ranges.Size()
		reader, err = large.ranges.Open(ctx)
	} else {
		file, err = os.Open(path)
		if err == nil {
			reader = file
			base, err = file.Stat()
			if err == nil && !base.Mode().IsRegular() {
				err = errors.New("open requires a regular workbook")
			}
			if err == nil {
				size = base.Size()
			}
		}
	}
	if reader != nil {
		defer reader.Close()
	}
	if file != nil {
		defer closeFileOnCancel(ctx, file)()
	}
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	book, err := xlsx.OpenStream(ctx, reader, size, "")
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	defer book.Close()
	selectedOptions := xlsx.DecodeOptions{SheetName: options.SheetName, SheetIndex: options.SheetIndex}
	selected, err := book.SelectSheet(selectedOptions)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	workBytes, err := book.SheetBytes(selectedOptions)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	store, err := csvcore.NewRowStore("")
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	defer func() {
		if err != nil {
			_ = store.Close()
		}
	}()
	state = &workbookReadState{store: store, workBytes: workBytes}
	limit := options.PreviewRows
	if limit <= 0 {
		limit = 160
	}
	limit = min(limit, 160)
	stopped := false
	err = book.WalkSheet(ctx, selectedOptions, func(row xlsx.StreamRow) error {
		for store.Rows() < row.Index {
			if err := store.Append(ctx, nil); err != nil {
				return err
			}
			if store.Rows() >= limit {
				stopped = true
				return xlsx.ErrStopRows
			}
		}
		if err := store.Append(ctx, row.Values); err != nil {
			return err
		}
		state.processed = row.ProcessedBytes
		state.missingFormulaCaches += int64(len(row.MissingFormulaCache))
		if store.Rows() >= limit {
			stopped = true
			return xlsx.ErrStopRows
		}
		return nil
	})
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	if !stopped {
		state.processed = workBytes
	}
	index, err = store.Publish(ctx, !stopped)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	if !stopped {
		if err = store.CloseWriter(); err != nil {
			return csvcore.Document{}, nil, index, base, err
		}
	}
	if path != "" {
		name = path
	}
	doc, err := store.Preview(ctx, name, options)
	if err == nil {
		err = checkLargeSource(large, path, file, base)
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	doc.Metadata.SizeBytes, doc.RowIndex.SizeBytes = size, size
	doc.Metadata.Workbook = workbookInfo(book.Sheets, selected)
	return doc, state, index, base, nil
}

func setWorkbookStatus(session *Session, state *workbookReadState) {
	status := session.LargeRead
	status.Phase, status.ProcessedBytes = "worksheet", 0
	status.WorkBytes, status.ProcessedWorkBytes = state.workBytes, state.processed
	status.Columns, status.MissingFormulaCaches = state.store.Columns(), state.missingFormulaCaches
	session.Document.Metadata.Dialect.EstimatedColumns = max(session.Document.Metadata.Dialect.EstimatedColumns, status.Columns)
}

func (manager *Manager) runWorkbookIndex(id string, large *largeReadSession, job *indexJob, path string, base os.FileInfo) {
	defer close(job.done)
	state := large.workbook
	result := state.store.Snapshot()
	var failure error
	defer func() { manager.finishIndex(id, large, job, result, failure) }()
	// Cancellation also interrupts owned writes. All readers remain open until
	// their generation is joined, so a cancelled prefix stays readable.
	stop := context.AfterFunc(job.ctx, func() { _ = state.store.CloseWriter() })
	defer func() {
		stop()
		failure = errors.Join(failure, state.store.CloseWriter())
	}()
	select {
	case manager.indexSlots <- struct{}{}:
		defer func() { <-manager.indexSlots }()
	case <-job.ctx.Done():
		failure = job.ctx.Err()
		return
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large != large || large.job != job || job.ctx.Err() != nil {
		manager.mu.Unlock()
		failure = context.Canceled
		return
	}
	session.LargeRead.State = "indexing"
	manager.mu.Unlock()
	if result.Complete {
		failure = checkLargeSource(large, path, nil, base)
		return
	}
	reader, file, err := openLargeSource(job.ctx, large, path, base)
	if err != nil {
		failure = err
		return
	}
	defer reader.Close()
	if file != nil {
		defer closeFileOnCancel(job.ctx, file)()
	}
	size := int64(0)
	if base != nil {
		size = base.Size()
	} else {
		size = large.ranges.Size()
	}
	book, err := xlsx.OpenStream(job.ctx, reader, size, "")
	if err != nil {
		failure = err
		return
	}
	defer book.Close()
	resumeRows := state.store.Rows()
	lastRows, lastBytes := resumeRows, state.processed
	publish := func(complete bool) error {
		index, err := state.store.Publish(job.ctx, complete)
		if err != nil {
			return err
		}
		result = index
		if err = checkLargeSource(large, path, file, base); err != nil {
			return err
		}
		manager.mu.Lock()
		defer manager.mu.Unlock()
		current := manager.sessions[id]
		if current == nil || current.large != large || large.job != job || job.ctx.Err() != nil {
			return context.Canceled
		}
		manager.publishIndexLocked(current, result)
		setWorkbookStatus(current, state)
		lastRows, lastBytes = state.store.Rows(), state.processed
		return nil
	}
	failure = book.WalkSheet(job.ctx, xlsx.DecodeOptions{SheetName: large.options.SheetName, SheetIndex: large.options.SheetIndex}, func(row xlsx.StreamRow) error {
		if row.Index < resumeRows {
			return nil
		}
		for state.store.Rows() < row.Index {
			if err := state.store.Append(job.ctx, nil); err != nil {
				return err
			}
			if state.store.Rows()-lastRows >= 4096 {
				if err := publish(false); err != nil {
					return err
				}
			}
		}
		if err := state.store.Append(job.ctx, row.Values); err != nil {
			return err
		}
		state.processed = row.ProcessedBytes
		state.missingFormulaCaches += int64(len(row.MissingFormulaCache))
		if state.processed-lastBytes >= 256<<10 || state.store.Rows()-lastRows >= 4096 {
			return publish(false)
		}
		return nil
	})
	if job.ctx.Err() == nil {
		complete := failure == nil
		if complete {
			state.processed = state.workBytes
		}
		failure = errors.Join(failure, publish(complete))
	}
}

func (manager *Manager) SwitchWorksheetContext(ctx context.Context, id string, generation uint64, sheetName string, sheetIndex int) (*Session, error) {
	return manager.restartLargeContext(ctx, id, generation, &csvcore.OpenOptions{SheetName: sheetName, SheetIndex: sheetIndex})
}
