package document

import (
	"context"
	"errors"
	"io"
	"os"
	"reflect"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

// Mutable fields belong to the producer. Readers consume session snapshots,
// never these counters, and retain the row store through their window epoch.
type workbookReadState struct {
	ranges                                     []xlsx.SheetRange
	store                                      *csvcore.RowStore
	prepared                                   *preparedWorkbook
	workBytes, processed, missingFormulaCaches int64
	ambiguousNumberFormats                     int64
}

// The preview transfers this single-owner reader/cache bundle to its index job.
// Its context outlives the open request, but never the owning preparation job.
type preparedWorkbook struct {
	ctx       context.Context
	cancel    context.CancelFunc
	reader    largeReader
	file      *os.File
	closeFile func()
	book      *xlsx.StreamWorkbook
	sheets    []xlsx.WorksheetInfo
}

func (prepared *preparedWorkbook) close() error {
	prepared.cancel()
	if prepared.closeFile != nil {
		prepared.closeFile()
	} else if prepared.reader != nil {
		_ = prepared.reader.Close()
	}
	if prepared.book != nil {
		err := prepared.book.Close()
		prepared.book = nil
		return err
	}
	return nil
}

func (state *workbookReadState) closePrepared() error {
	if state.prepared == nil {
		return nil
	}
	err := state.prepared.close()
	state.prepared = nil
	return err
}

// Call only before admission or after the index producer has joined.
func (state *workbookReadState) close() error {
	return errors.Join(state.closePrepared(), state.store.Close())
}

func (manager *Manager) OpenLargeWorkbookPathContext(ctx context.Context, path string, kind SourceKind, name string, options csvcore.OpenOptions) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	options.HasHeader = cloneOpenOption(options.HasHeader)
	options.HeaderColumns = cloneOpenOption(options.HeaderColumns)
	large := &largeReadSession{options: options, windows: newWindowEpoch()}
	return manager.openLarge(ctx, large, path, name, kind, true)
}

func (manager *Manager) prepareWorkbookPreview(ctx context.Context, large *largeReadSession, path, name string, options csvcore.OpenOptions) (_ csvcore.Document, state *workbookReadState, index csvcore.ProgressiveIndex, base os.FileInfo, err error) {
	ownedCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	prepared := &preparedWorkbook{ctx: ownedCtx, cancel: cancel}
	stopRequest := context.AfterFunc(ctx, cancel)
	defer stopRequest()
	defer func() {
		if err != nil {
			_ = prepared.close()
		}
	}()
	var reader largeReader
	var file *os.File
	var size int64
	if large.ranges != nil {
		size = large.ranges.Size()
		reader, err = large.ranges.Open(ownedCtx)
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
	prepared.reader, prepared.file = reader, file
	if file != nil {
		prepared.closeFile = closeFileOnCancel(ownedCtx, file)
	}
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	var source io.ReaderAt = reader
	if file != nil && manager.previewSource != nil {
		source = manager.previewSource(file)
	}
	storeName := name
	if path != "" {
		storeName = path
	}
	var book *xlsx.StreamWorkbook
	if manager.openWorkbook != nil {
		book, err = manager.openWorkbook(ownedCtx, storeName, source, size)
	} else {
		book, err = xlsx.OpenStream(ownedCtx, source, size, "")
	}
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	prepared.book = book
	selectedOptions := xlsx.DecodeOptions{SheetName: options.SheetName, SheetIndex: options.SheetIndex, NumberFormatRegion: options.NumberFormatRegion}
	selected, err := book.SelectSheet(selectedOptions)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	prepared.sheets = []xlsx.WorksheetInfo{selected}
	var mergeWarning string
	var matching []xlsx.WorksheetInfo
	if options.HasHeader == nil || *options.HasHeader {
		matched, matchErr := book.MatchingSheets(ownedCtx, selectedOptions)
		if matchErr != nil && ownedCtx.Err() != nil {
			err = matchErr
			return csvcore.Document{}, nil, index, base, err
		} else if matchErr != nil {
			if options.MergeMatchingSheets {
				mergeWarning = matchErr.Error()
			}
		} else {
			matching = matched
			if options.MergeMatchingSheets {
				prepared.sheets = matched
			}
		}
	}
	if len(prepared.sheets) > 1 {
		hasHeader := true
		options.HasHeader = &hasHeader
	}
	workBytes, err := book.SheetsBytes(prepared.sheets)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	store, err := manager.newRowStore(storeName)
	if err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	defer func() {
		if err != nil {
			_ = store.Close()
		}
	}()
	state = &workbookReadState{store: store, prepared: prepared, workBytes: workBytes}
	limit := options.PreviewRows
	if limit <= 0 {
		limit = 160
	}
	limit = min(limit, 160)
	stopped := false
	err = book.WalkSheetRanges(ownedCtx, prepared.sheets, options.NumberFormatRegion, func(row xlsx.StreamRow) error {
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
		state.ambiguousNumberFormats += row.AmbiguousNumberFormats
		if store.Rows() >= limit {
			stopped = true
			return xlsx.ErrStopRows
		}
		return nil
	}, func(span xlsx.SheetRange) { state.ranges = append(state.ranges, span) })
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
	doc.Metadata.Workbook.MergeWarning = mergeWarning
	if len(matching) > 1 {
		doc.Metadata.Workbook.MatchingSheets = workbookSheetInfos(matching)
	}
	if len(prepared.sheets) > 1 {
		for _, sheet := range prepared.sheets {
			doc.Metadata.Workbook.MergedSheets = append(doc.Metadata.Workbook.MergedSheets, csvcore.WorkbookSheetInfo{Index: sheet.Index, Name: sheet.Name, Path: sheet.Path})
		}
	}
	// Disarm request cancellation before handing the reader to a different job.
	// A cancellation that won the race still fails admission and closes the bundle.
	stopRequest()
	if err = ctx.Err(); err != nil {
		return csvcore.Document{}, nil, index, base, err
	}
	return doc, state, index, base, nil
}

func setWorkbookStatus(session *Session, state *workbookReadState) {
	status := session.LargeRead
	status.Phase, status.ProcessedBytes = "worksheet", 0
	status.WorkBytes, status.ProcessedWorkBytes = state.workBytes, state.processed
	status.Columns, status.MissingFormulaCaches = state.store.Columns(), state.missingFormulaCaches
	status.AmbiguousNumberFormats = state.ambiguousNumberFormats
	session.Document.Metadata.Dialect.EstimatedColumns = max(session.Document.Metadata.Dialect.EstimatedColumns, status.Columns)
}

func (manager *Manager) runWorkbookIndex(id string, large *largeReadSession, job *indexJob, path string, base os.FileInfo) {
	defer close(job.done)
	state := large.workbook
	result := state.store.Snapshot()
	var failure error
	defer func() { manager.finishIndex(id, large, job, result, failure) }()
	defer func() { failure = errors.Join(failure, state.closePrepared()) }()
	prepared := state.prepared
	if prepared == nil {
		failure = errors.New("missing prepared workbook")
		return
	}
	stopSource := context.AfterFunc(job.ctx, prepared.cancel)
	defer stopSource()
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
		if failure == nil {
			failure = errors.Join(failure, state.store.CloseWriter())
		}
		if failure == nil && job.ctx.Err() == nil {
			manager.persistWorkbook(id, large, job, state, result)
		}
		return
	}
	if failure = checkLargeSource(large, path, prepared.file, base); failure != nil {
		return
	}
	book, file := prepared.book, prepared.file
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
	state.ranges = nil
	failure = book.WalkSheetRanges(job.ctx, prepared.sheets, large.options.NumberFormatRegion, func(row xlsx.StreamRow) error {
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
		state.ambiguousNumberFormats += row.AmbiguousNumberFormats
		if state.processed-lastBytes >= 256<<10 || state.store.Rows()-lastRows >= 4096 {
			return publish(false)
		}
		return nil
	}, func(span xlsx.SheetRange) { state.ranges = append(state.ranges, span) })
	if job.ctx.Err() == nil {
		complete := failure == nil
		if complete {
			state.processed = state.workBytes
		}
		failure = errors.Join(failure, publish(complete))
	}
	if failure == nil && result.Complete && job.ctx.Err() == nil {
		failure = errors.Join(failure, state.store.CloseWriter())
		if failure == nil {
			failure = checkLargeSource(large, path, nil, base)
		}
		if failure == nil {
			manager.persistWorkbook(id, large, job, state, result)
		}
	}
}

func (manager *Manager) persistWorkbook(id string, large *largeReadSession, job *indexJob, state *workbookReadState, result csvcore.ProgressiveIndex) {
	cache := manager.persistentCache()
	if cache == nil {
		return
	}
	manager.mu.Lock()
	current := manager.sessions[id]
	var key string
	var doc csvcore.Document
	if current != nil && current.large == large && large.job == job && current.LargeRead.State != "stale" {
		key = large.datasetKey
		doc = cloneDocument(current.Document)
		if doc.Metadata.Workbook != nil {
			doc.Metadata.Workbook.MissingFormulaCaches = state.missingFormulaCaches
			doc.Metadata.Workbook.AmbiguousNumberFormats = state.ambiguousNumberFormats
		}
	}
	manager.mu.Unlock()
	if key != "" {
		_ = cache.PutXLSX(key, doc, state, result)
	}
}

func (manager *Manager) SwitchWorksheetContext(ctx context.Context, id string, generation uint64, sheetName string, sheetIndex int) (*Session, error) {
	return manager.restartLargeContext(ctx, id, generation, &csvcore.OpenOptions{SheetName: sheetName, SheetIndex: sheetIndex}, nil, nil)
}

func workbookSheetInfos(sheets []xlsx.WorksheetInfo) []csvcore.WorkbookSheetInfo {
	result := make([]csvcore.WorkbookSheetInfo, 0, len(sheets))
	for _, sheet := range sheets {
		result = append(result, csvcore.WorkbookSheetInfo{Index: sheet.Index, Name: sheet.Name, Path: sheet.Path})
	}
	return result
}

func (manager *Manager) SwitchWorkbookViewContext(ctx context.Context, id string, generation uint64, sheetName string, sheetIndex int, merge bool) (*Session, error) {
	if generation == 0 && merge {
		return manager.mergeSmallWorkbookContext(ctx, id, sheetName, sheetIndex)
	}
	return manager.restartLargeContext(ctx, id, generation, &csvcore.OpenOptions{SheetName: sheetName, SheetIndex: sheetIndex, MergeMatchingSheets: merge}, nil, nil)
}

// Promote in place so uploaded sources keep their existing owner and closing a
// different tab cannot remove the source of a merged view.
func (manager *Manager) mergeSmallWorkbookContext(ctx context.Context, id, sheetName string, sheetIndex int) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	previous, ok := manager.snapshot(id)
	if !ok {
		return nil, errors.New("document not found")
	}
	workbook := previous.Document.Metadata.Workbook
	if previous.large != nil || previous.LargeRead != nil || workbook == nil || previous.Dirty {
		return nil, errors.New("a clean single-workbook session is required")
	}
	if (sheetName != "" && sheetName != workbook.SelectedSheetName) || (sheetIndex != 0 && sheetIndex != workbook.SelectedSheetIndex) {
		return nil, errors.New("select the worksheet before merging")
	}
	options := csvcore.OpenOptions{PreviewRows: 160, SheetIndex: workbook.SelectedSheetIndex, NumberFormatRegion: workbook.NumberFormatRegion, MergeMatchingSheets: true}
	large := &largeReadSession{options: options, windows: newWindowEpoch()}
	path := previous.Document.Metadata.Path
	doc, preloaded, err := manager.prepareLarge(ctx, large, path, previous.DisplayName, previous.SourceKind, true, nil)
	if err != nil {
		return nil, err
	}
	state, index := large.workbook, large.index
	admitted := false
	defer func() {
		if !admitted {
			_ = state.close()
		}
	}()
	if doc.Metadata.Workbook.MergeWarning != "" {
		return nil, errors.New(doc.Metadata.Workbook.MergeWarning)
	}
	if len(doc.Metadata.Workbook.MergedSheets) < 2 {
		return nil, errors.New("no other sheet has matching column headers")
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return nil, ErrManagerClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	current := manager.sessions[id]
	if current == nil || current.large != nil || current.Dirty || current.WorkingPath != previous.WorkingPath || !reflect.DeepEqual(current.Document.Metadata, previous.Document.Metadata) {
		return nil, errors.New("document changed while preparing merged worksheets")
	}
	count := 0
	for _, session := range manager.sessions {
		if session.large != nil {
			count++
		}
	}
	if count >= maxLargeSessions {
		return nil, errors.New("large-file session limit reached; close a large-file tab")
	}
	if err := current.releaseWorkingCopy(path); err != nil {
		return nil, err
	}
	removeHistorySnapshots(current.UndoStack)
	removeHistorySnapshots(current.RedoStack)
	*current = Session{ID: id, SourceKind: current.SourceKind, DisplayName: current.DisplayName, OriginalPath: current.OriginalPath,
		WorkingPath: path, Document: doc, Edits: make(map[Cell]string), ReadOnly: true, large: large,
		LargeRead: &LargeReadStatus{Mode: "large-read", Reason: "large-file-read-only", Generation: 1, State: "queued",
			FileBytes: doc.Metadata.SizeBytes, ProcessedBytes: index.ProcessedBytes, IndexedRows: index.Rows, AvailableRows: index.Rows}}
	setWorkbookStatus(current, state)
	current.recordKnownFileState()
	manager.largeSessions.Add(1)
	large.viewVersion = 1
	manager.beginIndexLocked(current, preloaded)
	admitted = true
	return cloneSession(current), nil
}

func (manager *Manager) ReopenWorkbookRegionContext(ctx context.Context, id string, generation uint64, region string) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	parsed, err := xlsx.ParseNumberFormatRegion(region)
	if err != nil {
		return nil, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return nil, errors.New("document not found")
	}
	if session.LargeRead == nil {
		if generation != 0 {
			return nil, ErrIndexGeneration
		}
		return manager.refreshContext(ctx, id, false, &parsed)
	}
	return manager.restartLargeContext(ctx, id, generation, nil, nil, &region)
}
