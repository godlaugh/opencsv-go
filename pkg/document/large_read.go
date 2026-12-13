package document

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"sync"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

const LargeFileThreshold int64 = 10_000_000
const maxLargeSessions = 8

var (
	ErrLargeReadOnly    = errors.New("large-file mode is read-only; whole-document operations are unavailable")
	ErrLargeSourceStale = errors.New("large-file source changed; retry indexing or reopen the file")
	ErrIndexGeneration  = errors.New("index generation changed; refresh the session")
)

type LargeReadStatus struct {
	EditVersion            string `json:"editVersion,omitempty"`
	Mode                   string `json:"mode"`
	Reason                 string `json:"reason"`
	Generation             uint64 `json:"generation"`
	State                  string `json:"state"`
	ProcessedBytes         int64  `json:"processedBytes"`
	FileBytes              int64  `json:"fileBytes"`
	IndexedRows            int    `json:"indexedRows"`
	AvailableRows          int    `json:"availableRows"`
	TotalRowsFinal         bool   `json:"totalRowsFinal"`
	ErrorCode              string `json:"errorCode,omitempty"`
	Error                  string `json:"error,omitempty"`
	Phase                  string `json:"phase,omitempty"`
	WorkBytes              int64  `json:"workBytes,omitempty"`
	ProcessedWorkBytes     int64  `json:"processedWorkBytes,omitempty"`
	Columns                int    `json:"columns,omitempty"`
	MissingFormulaCaches   int64  `json:"missingFormulaCaches,omitempty"`
	AmbiguousNumberFormats int64  `json:"ambiguousNumberFormats,omitempty"`
}

type largeReadSession struct {
	snapshot          os.FileInfo
	control           sync.Mutex
	base              os.FileInfo
	options           csvcore.OpenOptions
	index             csvcore.ProgressiveIndex
	offsets           *csvcore.PagedOffsets
	ranges            *bytesource.Ranges
	workbook          *workbookReadState
	workbookCache     []*cachedWorkbook
	normalized        *normalizedCSVState
	datasetKey        string
	uploadFingerprint SourceFingerprint
	job               *indexJob
	windows           *windowEpoch
	restarting        bool
	restartCancel     context.CancelFunc
	closing           bool
	changed           chan struct{}
	nextQuery         uint64
	search            *largeSearch
	viewVersion       uint64
	view              *largeView
	values            *largeValues
	sort              *largeSort
}

type indexJob struct {
	ctx        context.Context
	cancel     context.CancelFunc
	done       chan struct{}
	generation uint64
}

type windowEpoch struct {
	ctx     context.Context
	cancel  context.CancelFunc
	running sync.WaitGroup
}

func newWindowEpoch() *windowEpoch {
	ctx, cancel := context.WithCancel(context.Background())
	return &windowEpoch{ctx: ctx, cancel: cancel}
}

func sameFileVersion(base, current os.FileInfo) bool {
	return base != nil && current != nil && current.Mode().IsRegular() && os.SameFile(base, current) &&
		base.Size() == current.Size() && base.ModTime().Equal(current.ModTime()) &&
		fileChangeID(base) == fileChangeID(current)
}

func checkLargeVersion(path string, file *os.File, base os.FileInfo) error {
	current, err := os.Stat(path)
	if err != nil || !sameFileVersion(base, current) {
		return ErrLargeSourceStale
	}
	if file != nil {
		opened, err := file.Stat()
		if err != nil || !sameFileVersion(base, opened) {
			return ErrLargeSourceStale
		}
	}
	return nil
}

func closeFileOnCancel(ctx context.Context, file *os.File) func() {
	var once sync.Once
	closeFile := func() { once.Do(func() { _ = file.Close() }) }
	stop := context.AfterFunc(ctx, closeFile)
	return func() { stop(); closeFile() }
}

func (manager *Manager) prepareLargePreview(ctx context.Context, path string, options csvcore.OpenOptions) (csvcore.Document, *normalizedCSVState, csvcore.ProgressiveIndex, os.FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, nil, err
	}
	defer closeFileOnCancel(ctx, file)()
	info, err := file.Stat()
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, nil, err
	}
	if !info.Mode().IsRegular() || info.Size() <= LargeFileThreshold {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, nil, errors.New("large-file mode requires a regular file over 10 MB; reopen smaller files normally")
	}
	var source io.ReaderAt = file
	if manager.previewSource != nil {
		source = manager.previewSource(file)
	}
	doc, index, err := csvcore.ReadProgressivePreview(ctx, source, path, info.Size(), options)
	var normalized *normalizedCSVState
	if errors.Is(err, csvcore.ErrProgressiveFormat) {
		doc, normalized, index, err = manager.prepareNormalizedCSVPreview(ctx, source, path, info.Size(), options)
	}
	if err == nil {
		err = checkLargeVersion(path, file, info)
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil && normalized != nil {
		_ = normalized.store.Close()
		normalized = nil
	}
	return doc, normalized, index, info, err
}

// OpenLargePathContext opens a bounded local-file session. Automatic routing
// goes through OpenPathContext and preserves each source's provenance.
func (manager *Manager) OpenLargePathContext(ctx context.Context, path, displayName string, options csvcore.OpenOptions) (*Session, error) {
	return manager.openLargePathContext(ctx, path, SourceFile, displayName, options)
}

func (manager *Manager) openLargePathContext(ctx context.Context, path string, kind SourceKind, displayName string, options csvcore.OpenOptions) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	options.Delimiter = cloneOpenOption(options.Delimiter)
	options.QuoteChar = cloneOpenOption(options.QuoteChar)
	options.HasHeader = cloneOpenOption(options.HasHeader)
	options.HeaderColumns = cloneOpenOption(options.HeaderColumns)
	options.Encoding = cloneOpenOption(options.Encoding)
	options.LineEnding = cloneOpenOption(options.LineEnding)
	large := &largeReadSession{options: options, windows: newWindowEpoch()}
	return manager.openLarge(ctx, large, path, displayName, kind, false)
}

// prepareLarge fills a new, unpublished session. Sheet switches can also borrow
// an existing immutable store from the current workbook.
func (manager *Manager) prepareLarge(ctx context.Context, large *largeReadSession, path, name string, kind SourceKind, workbook bool, retained *cachedWorkbook) (doc csvcore.Document, ready bool, err error) {
	options := large.options
	cache := manager.persistentCache()
	var fpInfo os.FileInfo
	if cache != nil {
		fp := large.uploadFingerprint
		if kind == SourceFile && path != "" {
			fp, fpInfo, _ = computeSourceFingerprint(path)
		}
		large.datasetKey = indexCacheKey(fp, options, workbook)
	}
	if retained != nil {
		doc = cloneDocument(retained.document)
		large.workbook, large.index, large.base = retained.state, retained.index, retained.base
		ready = true
	} else if key := large.datasetKey; key != "" {
		if workbook {
			doc, large.workbook, large.index, ready = cache.LoadXLSX(key)
		} else {
			doc, large.offsets, large.index, ready = cache.LoadCSVOffsets(key)
			if !ready {
				doc, large.normalized, large.index, ready = cache.LoadCSVNormalized(key)
			}
		}
		if ready {
			large.base = fpInfo
			if err = checkLargeSource(large, path, nil, fpInfo); err != nil {
				_ = large.closeIndex()
				return csvcore.Document{}, false, err
			}
		}
	}
	if !ready {
		switch {
		case workbook:
			doc, large.workbook, large.index, large.base, err = manager.prepareWorkbookPreview(ctx, large, path, name, options)
		case large.ranges != nil:
			doc, large.normalized, large.index, err = manager.prepareRangePreview(ctx, large.ranges, name, options)
		default:
			doc, large.normalized, large.index, large.base, err = manager.prepareLargePreview(ctx, path, options)
		}
	}
	if fpInfo != nil && !sameFileVersion(fpInfo, large.base) {
		large.datasetKey = ""
	}
	return doc, ready, err
}

func (large *largeReadSession) closeIndex() error {
	switch {
	case large.offsets != nil:
		return large.offsets.Close()
	case large.workbook != nil:
		return large.workbook.close()
	case large.normalized != nil:
		return large.normalized.store.Close()
	}
	return nil
}

func (manager *Manager) openLarge(ctx context.Context, large *largeReadSession, path, name string, kind SourceKind, workbook bool) (*Session, error) {
	doc, ready, err := manager.prepareLarge(ctx, large, path, name, kind, workbook, nil)
	if err != nil {
		return nil, err
	}
	session, err := manager.admitLarge(ctx, path, name, kind, doc, large, ready)
	if err != nil {
		_ = large.closeIndex()
	}
	return session, err
}

func (manager *Manager) OpenRangeContext(ctx context.Context, source *bytesource.Ranges, displayName string) (*Session, error) {
	return manager.OpenRangeOptionsContext(ctx, source, displayName, csvcore.OpenOptions{PreviewRows: 160})
}

func (manager *Manager) OpenRangeOptionsContext(ctx context.Context, source *bytesource.Ranges, displayName string, options csvcore.OpenOptions) (*Session, error) {
	return manager.OpenBrowserFile(ctx, source, displayName, options, "", 0)
}

func (manager *Manager) OpenBrowserFile(ctx context.Context, source *bytesource.Ranges, displayName string, options csvcore.OpenOptions, contentHash string, modifiedMs int64) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if source == nil {
		return nil, errors.New("file source is required")
	}
	if source.Size() <= LargeFileThreshold {
		return nil, errors.New("range-backed opening requires a large file source")
	}
	options.Delimiter = cloneOpenOption(options.Delimiter)
	options.QuoteChar = cloneOpenOption(options.QuoteChar)
	options.HasHeader = cloneOpenOption(options.HasHeader)
	options.HeaderColumns = cloneOpenOption(options.HeaderColumns)
	options.Encoding = cloneOpenOption(options.Encoding)
	options.LineEnding = cloneOpenOption(options.LineEnding)
	large := &largeReadSession{ranges: source, options: options, windows: newWindowEpoch()}
	if len(contentHash) == 64 && modifiedMs > 0 && modifiedMs <= 1<<43 {
		large.uploadFingerprint = SourceFingerprint{Source: "browser-v2:" + displayName,
			Size: source.Size(), SampleHash: contentHash, ModTimeUnixNano: modifiedMs * 1_000_000}
	}
	return manager.openLarge(ctx, large, "", displayName, SourceUpload, isXLSXPath(displayName))
}

func (manager *Manager) prepareRangePreview(ctx context.Context, source *bytesource.Ranges, name string, options csvcore.OpenOptions) (csvcore.Document, *normalizedCSVState, csvcore.ProgressiveIndex, error) {
	reader, err := source.Open(ctx)
	if err != nil {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, err
	}
	defer reader.Close()
	doc, index, err := csvcore.ReadProgressivePreview(ctx, reader, name, source.Size(), options)
	if errors.Is(err, csvcore.ErrProgressiveFormat) {
		return manager.prepareNormalizedCSVPreview(ctx, reader, name, source.Size(), options)
	}
	return doc, nil, index, err
}

func (manager *Manager) admitLarge(ctx context.Context, path, displayName string, kind SourceKind, doc csvcore.Document, large *largeReadSession, preloaded bool) (*Session, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return nil, ErrManagerClosed
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	largeCount := 0
	for _, session := range manager.sessions {
		if session.large != nil {
			largeCount++
		}
	}
	if largeCount >= maxLargeSessions {
		return nil, errors.New("large-file session limit reached; close a large-file tab")
	}
	manager.nextID++
	id := strconv.Itoa(manager.nextID)
	if displayName == "" {
		displayName = filepath.Base(path)
	}
	index := large.index
	session := &Session{ID: id, SourceKind: kind, DisplayName: displayName, OriginalPath: path, WorkingPath: path,
		Document: doc, Edits: make(map[Cell]string), ReadOnly: true, large: large,
		LargeRead: &LargeReadStatus{Mode: "large-read", Reason: "large-file-read-only", Generation: 1, State: "queued",
			FileBytes: doc.Metadata.SizeBytes, ProcessedBytes: index.ProcessedBytes, IndexedRows: index.Rows, AvailableRows: index.Rows}}
	if large.ranges != nil {
		session.SourceID = large.ranges.ID()
	}
	if kind != SourceFile {
		session.OriginalPath = ""
	}
	if large.workbook != nil {
		setWorkbookStatus(session, large.workbook)
	}
	if large.normalized != nil {
		setNormalizedCSVStatus(session, large.normalized)
	}
	session.recordKnownFileState()
	manager.largeSessions.Add(1)
	manager.sessions[id] = session
	large.viewVersion = 1
	manager.beginIndexLocked(session, preloaded)
	return cloneSession(session), nil
}

func (manager *Manager) beginIndexLocked(session *Session, ready bool) {
	large := session.large
	if ready {
		session.LargeRead.State, session.LargeRead.TotalRowsFinal = "ready", true
		session.LargeRead.EditVersion = editVersion(session)
		session.Document.RowIndex.Complete = true
		done := make(chan struct{})
		close(done)
		jobCtx, cancel := context.WithCancel(context.Background())
		large.job = &indexJob{ctx: jobCtx, cancel: cancel, done: done, generation: session.LargeRead.Generation}
	}
	manager.notifyLargeLocked(large)
	if !ready {
		manager.startIndexLocked(session)
	}
}

func cloneOpenOption[T any](value *T) *T {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

func (manager *Manager) startIndexLocked(session *Session) {
	ctx, cancel := context.WithCancel(context.Background())
	job := &indexJob{ctx: ctx, cancel: cancel, done: make(chan struct{}), generation: session.LargeRead.Generation}
	session.large.job = job
	if session.large.normalized != nil {
		go manager.runNormalizedCSVIndex(session.ID, session.large, job, session.WorkingPath, session.large.base)
		return
	}
	if session.large.workbook != nil {
		go manager.runWorkbookIndex(session.ID, session.large, job, session.WorkingPath, session.large.base)
		return
	}
	go manager.runIndex(session.ID, session.large, job, session.WorkingPath, session.Document.Metadata, session.large.base)
}

func (manager *Manager) runIndex(id string, large *largeReadSession, job *indexJob, path string, metadata csvcore.FileMetadata, base os.FileInfo) {
	defer close(job.done)
	var result csvcore.ProgressiveIndex
	var failure error
	defer func() { manager.finishIndex(id, large, job, result, failure) }()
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
	reader, file, err := openLargeSource(job.ctx, large, path, base)
	if err != nil {
		failure = err
		return
	}
	newOffsets := manager.newOffsets
	if newOffsets == nil {
		newOffsets = func(string) (*csvcore.PagedOffsets, error) { return csvcore.NewPagedOffsets("") }
	}
	offsets, err := newOffsets(path)
	if err != nil {
		_ = reader.Close()
		failure = err
		return
	}
	manager.mu.Lock()
	session = manager.sessions[id]
	if session == nil || session.large != large || large.job != job || job.ctx.Err() != nil {
		manager.mu.Unlock()
		_ = reader.Close()
		_ = offsets.Close()
		failure = context.Canceled
		return
	}
	large.offsets = offsets
	manager.mu.Unlock()
	var source io.ReadCloser = &largeSequentialReader{Reader: io.NewSectionReader(reader, 0, metadata.SizeBytes), Closer: reader}
	if file != nil {
		source = file
	}
	if file != nil && manager.indexSource != nil {
		source = manager.indexSource(file)
	}
	result, failure = csvcore.BuildProgressiveIndex(job.ctx, source, metadata, csvcore.ProgressiveIndexOptions{OffsetStore: offsets}, func(index csvcore.ProgressiveIndex) error {
		if err := job.ctx.Err(); err != nil {
			return err
		}
		if err := checkLargeSource(large, path, file, base); err != nil {
			return err
		}
		manager.mu.Lock()
		defer manager.mu.Unlock()
		current := manager.sessions[id]
		if current == nil || current.large != large || large.job != job || job.ctx.Err() != nil {
			return context.Canceled
		}
		manager.publishIndexLocked(current, index)
		return nil
	})
	if failure == nil {
		failure = checkLargeSource(large, path, nil, base)
	}
	if failure == nil && result.Complete && job.ctx.Err() == nil {
		if cache := manager.persistentCache(); cache != nil {
			manager.mu.Lock()
			current := manager.sessions[id]
			var key string
			var doc csvcore.Document
			if current != nil && current.large == large && large.job == job && current.LargeRead.State != "stale" {
				key = large.datasetKey
				doc = cloneDocument(current.Document)
			}
			manager.mu.Unlock()
			if key != "" {
				_ = cache.PutCSVOffsets(key, doc, result, offsets)
			}
		}
	}
}

func (manager *Manager) publishIndexLocked(session *Session, index csvcore.ProgressiveIndex) {
	defer manager.notifyLargeLocked(session.large)
	status := session.LargeRead
	if index.IndexedBytes >= session.large.index.IndexedBytes {
		published := index
		published.Complete = false
		session.large.index = published
	}
	if session.large.rowStore() == nil {
		status.ProcessedBytes = max(status.ProcessedBytes, index.ProcessedBytes)
	}
	status.IndexedRows = max(status.IndexedRows, index.Rows)
	status.AvailableRows = session.large.index.Rows
	session.Document.RowIndex.Rows = session.large.index.Rows
	// EOF is not terminal until the owned reader has closed and the worker exits.
	session.Document.RowIndex.Complete = false
}

func (manager *Manager) finishIndex(id string, large *largeReadSession, job *indexJob, index csvcore.ProgressiveIndex, err error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[id]
	if session == nil || session.large != large || large.job != job {
		return
	}
	defer manager.notifyLargeLocked(large)
	if session.LargeRead.State == "stale" {
		return
	}
	if job.ctx.Err() != nil {
		err = job.ctx.Err()
	}
	if errors.Is(err, ErrLargeSourceStale) || errors.Is(err, csvcore.ErrIndexSourceChanged) {
		manager.invalidateLargeLocked(session)
		return
	}
	if index.Rows > 0 || index.Complete {
		manager.publishIndexLocked(session, index)
	}
	status := session.LargeRead
	switch {
	case err == nil && index.Complete:
		status.State, status.TotalRowsFinal = "ready", true
		status.EditVersion = editVersion(session)
		large.index.Complete = true
		session.Document.RowIndex.Complete = true
	case errors.Is(err, context.Canceled):
		status.State = "cancelled"
	default:
		status.State, status.ErrorCode = "failed", "index_failed"
		if errors.Is(err, csvcore.ErrIndexRecordLimit) || errors.Is(err, csvcore.ErrIndexOffsetLimit) {
			status.ErrorCode = "resource_limit"
		} else if errors.Is(err, csvcore.ErrProgressiveFormat) {
			status.ErrorCode = "format_unsupported"
		} else if errors.Is(err, csvcore.ErrIndexStorage) || errors.Is(err, bytesource.ErrStorage) {
			status.ErrorCode = "index_storage"
		}
		if err != nil {
			status.Error = err.Error()
		}
	}
}

func (manager *Manager) invalidateLargeLocked(session *Session) {
	defer manager.notifyLargeLocked(session.large)
	status := session.LargeRead
	status.State, status.ErrorCode, status.Error = "stale", "source_changed", ErrLargeSourceStale.Error()
	status.TotalRowsFinal, status.AvailableRows = false, 0
	session.large.index = csvcore.ProgressiveIndex{SizeBytes: status.FileBytes}
	session.Document.Preview, session.Document.RowsScanned = nil, 0
	session.Document.PreviewTruncated, session.Document.QueryHeaders = nil, nil
	session.Document.RowIndex = csvcore.RowIndex{Path: session.WorkingPath, SizeBytes: status.FileBytes}
	session.large.job.cancel()
	session.large.windows.cancel()
}

func (manager *Manager) markLargeStale(id string, large *largeReadSession, generation uint64) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if session := manager.sessions[id]; session != nil && session.large == large && session.LargeRead.Generation == generation {
		manager.invalidateLargeLocked(session)
	}
}

func (manager *Manager) IndexStatus(id string) (LargeReadStatus, error) {
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large == nil {
		manager.mu.Unlock()
		return LargeReadStatus{}, errors.New("large-file session not found")
	}
	large, base, path, generation := session.large, session.large.base, session.WorkingPath, session.LargeRead.Generation
	manager.mu.Unlock()
	if checkLargeSource(large, path, nil, base) != nil {
		manager.markLargeStale(id, large, generation)
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session = manager.sessions[id]
	if session == nil || session.large != large {
		return LargeReadStatus{}, errors.New("document not found")
	}
	return *session.LargeRead, nil
}

type LargeWindow struct {
	csvcore.ProgressiveWindow
	Generation uint64 `json:"generation"`
}

func (manager *Manager) largeWindowContextError(ctx context.Context, id string, large *largeReadSession) error {
	err := ctx.Err()
	if err == nil {
		return nil
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	// Source invalidation cancels its window epoch; preserve that actionable cause.
	if session := manager.sessions[id]; session != nil && session.large == large && session.LargeRead.State == "stale" {
		return ErrLargeSourceStale
	}
	return err
}

func (manager *Manager) ReadLargeWindow(ctx context.Context, id string, generation uint64, start, count int) (LargeWindow, error) {
	return manager.readLargeSourceWindow(ctx, id, generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
		if store != nil {
			return store.Window(ctx, index, start, count)
		}
		return csvcore.ReadProgressiveWindow(ctx, source, metadata, index, start, count)
	})
}

// Query detail and cell fragments need complete source values, but must not
// relax the byte budget of the public whole-row transport endpoints.
func (manager *Manager) readLargeRecord(ctx context.Context, id string, generation uint64, row int) ([]string, error) {
	window, err := manager.readLargeSourceWindow(ctx, id, generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
		var record []string
		var err error
		if store != nil {
			record, err = store.ReadRecord(ctx, index, row)
		} else {
			record, err = csvcore.ReadProgressiveRecord(ctx, source, metadata, index, row)
		}
		return csvcore.ProgressiveWindow{RecordWindow: csvcore.RecordWindow{Rows: [][]string{record}}}, err
	})
	if err != nil {
		return nil, err
	}
	return window.Rows[0], nil
}

func (manager *Manager) readLargeMappedWindow(ctx context.Context, id string, generation uint64, rows []int) (LargeWindow, error) {
	return manager.readLargeSourceWindow(ctx, id, generation, func(ctx context.Context, source io.ReaderAt, metadata csvcore.FileMetadata, index csvcore.ProgressiveIndex, store *csvcore.RowStore) (csvcore.ProgressiveWindow, error) {
		window := csvcore.ProgressiveWindow{RecordWindow: csvcore.RecordWindow{TotalRows: index.Rows}}
		var decodedBytes int64
		for position := 0; position < len(rows); {
			count := len(rows) - position
			var records [][]string
			var err error
			for {
				if store != nil {
					records, err = store.ReadRows(ctx, index, rows[position:position+count])
				} else {
					records, err = csvcore.ReadProgressiveRows(ctx, source, metadata, index, rows[position:position+count])
				}
				if !errors.Is(err, csvcore.ErrIndexWindowLimit) || count == 1 {
					break
				}
				count = max(1, count/2)
			}
			if err != nil {
				return csvcore.ProgressiveWindow{}, err
			}
			if len(records) != count {
				return csvcore.ProgressiveWindow{}, ErrIncompleteSource
			}
			for _, record := range records {
				for _, value := range record {
					decodedBytes += int64(len(value))
				}
			}
			if decodedBytes > csvcore.MaxProgressiveWindowBytes {
				return csvcore.ProgressiveWindow{}, csvcore.ErrIndexWindowLimit
			}
			window.Rows = append(window.Rows, records...)
			position += count
		}
		window.SourceRows = rows
		return window, nil
	})
}

// Contiguous and mapped windows share source ownership and generation checks.
func (manager *Manager) readLargeSourceWindow(ctx context.Context, id string, generation uint64, read func(context.Context, io.ReaderAt, csvcore.FileMetadata, csvcore.ProgressiveIndex, *csvcore.RowStore) (csvcore.ProgressiveWindow, error)) (LargeWindow, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large == nil {
		manager.mu.Unlock()
		return LargeWindow{}, errors.New("large-file session not found")
	}
	if session.LargeRead.Generation != generation {
		manager.mu.Unlock()
		return LargeWindow{}, ErrIndexGeneration
	}
	if session.LargeRead.State == "stale" {
		manager.mu.Unlock()
		return LargeWindow{}, ErrLargeSourceStale
	}
	if session.large.restarting {
		manager.mu.Unlock()
		return LargeWindow{}, ErrIndexGeneration
	}
	large, epoch, index, base := session.large, session.large.windows, session.large.index, session.large.base
	store := large.rowStore()
	path, metadata := session.WorkingPath, session.Document.Metadata
	epoch.running.Add(1)
	manager.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(epoch.ctx, cancel)
	defer func() { stop(); cancel() }()
	if err := manager.largeWindowContextError(ctx, id, large); err != nil {
		return LargeWindow{}, err
	}
	var file *os.File
	var source io.ReaderAt
	if store != nil && large.ranges == nil && manager.windowSource == nil {
		if versionErr := checkLargeSource(large, path, nil, base); versionErr != nil {
			if err := manager.largeWindowContextError(ctx, id, large); err != nil {
				return LargeWindow{}, err
			}
			manager.markLargeStale(id, large, generation)
			return LargeWindow{}, versionErr
		}
	} else {
		var reader largeReader
		var err error
		reader, file, err = openLargeSource(ctx, large, path, base)
		if err != nil {
			if errors.Is(err, ErrLargeSourceStale) {
				manager.markLargeStale(id, large, generation)
			}
			return LargeWindow{}, err
		}
		defer reader.Close()
		if file != nil {
			defer closeFileOnCancel(ctx, file)()
		}
		source = reader
		if file != nil && manager.windowSource != nil {
			source = manager.windowSource(ctx, file)
		}
	}
	window, err := read(ctx, source, metadata, index, store)
	if err := manager.largeWindowContextError(ctx, id, large); err != nil {
		return LargeWindow{}, err
	}
	versionErr := checkLargeSource(large, path, file, base)
	if err := manager.largeWindowContextError(ctx, id, large); err != nil {
		return LargeWindow{}, err
	}
	if versionErr != nil {
		manager.markLargeStale(id, large, generation)
		return LargeWindow{}, versionErr
	}
	if err != nil {
		return LargeWindow{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current := manager.sessions[id]
	if current == nil || current.large != large || current.LargeRead.Generation != generation {
		return LargeWindow{}, ErrIndexGeneration
	}
	if current.LargeRead.State == "stale" {
		return LargeWindow{}, ErrLargeSourceStale
	}
	if large.windows != epoch {
		return LargeWindow{}, context.Canceled
	}
	window.TotalRowsFinal = current.LargeRead.TotalRowsFinal && index.Complete
	return LargeWindow{ProgressiveWindow: window, Generation: generation}, nil
}

func (manager *Manager) largeControl(id string, generation uint64) (*largeReadSession, error) {
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large == nil {
		manager.mu.Unlock()
		return nil, errors.New("large-file session not found")
	}
	large := session.large
	manager.mu.Unlock()
	large.control.Lock()
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session = manager.sessions[id]
	if session == nil || session.large != large || large.closing || session.LargeRead.Generation != generation {
		large.control.Unlock()
		return nil, ErrIndexGeneration
	}
	return large, nil
}

// Called with control held; no manager lock is held while waiting for owned work.
func (manager *Manager) stopLargeWork(large *largeReadSession, replaceWindows bool) {
	manager.mu.Lock()
	job, epoch := large.job, large.windows
	job.cancel()
	epoch.cancel()
	if replaceWindows {
		large.windows = newWindowEpoch()
	}
	manager.mu.Unlock()
	<-job.done
	epoch.running.Wait()
}

func (manager *Manager) CancelIndex(id string, generation uint64) (LargeReadStatus, error) {
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return LargeReadStatus{}, err
	}
	defer large.control.Unlock()
	manager.stopLargeWork(large, true)
	return manager.IndexStatus(id)
}

func (manager *Manager) RetryIndexContext(ctx context.Context, id string, generation uint64) (*Session, error) {
	return manager.restartLargeContext(ctx, id, generation, nil, nil, nil)
}

func (manager *Manager) ReopenLargeEncodingContext(ctx context.Context, id string, generation uint64, encodingName string) (*Session, error) {
	return manager.restartLargeContext(ctx, id, generation, nil, &encodingName, nil)
}

func (manager *Manager) restartLargeContext(ctx context.Context, id string, generation uint64, sheet *csvcore.OpenOptions, encodingName, numberFormatRegion *string) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	large, err := manager.largeControl(id, generation)
	if err != nil {
		return nil, err
	}
	defer large.control.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if sheet != nil && large.workbook == nil {
		return nil, errors.New("streaming workbook session required")
	}
	if numberFormatRegion != nil {
		if large.workbook == nil {
			return nil, errors.New("streaming workbook session required")
		}
		region, parseErr := xlsx.ParseNumberFormatRegion(*numberFormatRegion)
		if parseErr != nil {
			return nil, parseErr
		}
		numberFormatRegion = &region
	}
	var encoding *csvcore.EncodingInfo
	if encodingName != nil {
		if large.workbook != nil {
			return nil, errors.New("CSV session required for encoding override")
		}
		encoding, err = csvcore.ParseOpenEncoding(*encodingName)
		if err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	manager.mu.Lock()
	if large.closing {
		manager.mu.Unlock()
		return nil, context.Canceled
	}
	large.restarting = true
	large.restartCancel = cancel
	manager.mu.Unlock()
	defer func() {
		manager.mu.Lock()
		large.restarting = false
		large.restartCancel = nil
		if large.windows.ctx.Err() != nil {
			large.windows = newWindowEpoch()
		}
		manager.mu.Unlock()
	}()
	manager.stopLargeWork(large, false)
	if sheet != nil {
		manager.retainWorkbook(id, large)
	}
	manager.mu.Lock()
	path, name, kind, options := manager.sessions[id].WorkingPath, manager.sessions[id].DisplayName, manager.sessions[id].SourceKind, large.options
	manager.mu.Unlock()
	if sheet != nil {
		options.SheetName, options.SheetIndex = sheet.SheetName, sheet.SheetIndex
		options.MergeMatchingSheets = sheet.MergeMatchingSheets
	}
	if encodingName != nil {
		options.Encoding = encoding
	}
	if numberFormatRegion != nil {
		options.NumberFormatRegion = *numberFormatRegion
	}
	var cached *cachedWorkbook
	if sheet != nil {
		cached, err = large.cachedWorkbook(ctx, path, options)
		if err != nil {
			return nil, err
		}
	}
	next := &largeReadSession{ranges: large.ranges, options: options, uploadFingerprint: large.uploadFingerprint}
	doc, ready, err := manager.prepareLarge(ctx, next, path, name, kind, large.workbook != nil, cached)
	if err != nil {
		return nil, err
	}
	manager.mu.Lock()
	if err := ctx.Err(); err != nil {
		manager.mu.Unlock()
		if cached == nil {
			_ = next.closeIndex()
		}
		return nil, err
	}
	workbook, normalized, base, index := next.workbook, next.normalized, next.base, next.index
	session := manager.sessions[id]
	oldOffsets := large.offsets
	oldWorkbook := large.workbook
	oldBase := large.base
	oldNormalized := large.normalized
	large.offsets = next.offsets
	large.workbook, large.options = workbook, options
	large.normalized = normalized
	large.base, large.index = base, index
	large.datasetKey = next.datasetKey
	large.windows = newWindowEpoch()
	session.Document = doc
	session.LargeRead = &LargeReadStatus{Mode: "large-read", Reason: "large-file-read-only", Generation: generation + 1, State: "queued",
		ProcessedBytes: index.ProcessedBytes, FileBytes: doc.Metadata.SizeBytes, IndexedRows: index.Rows, AvailableRows: index.Rows}
	if workbook != nil {
		setWorkbookStatus(session, workbook)
	}
	if normalized != nil {
		setNormalizedCSVStatus(session, normalized)
	}
	session.recordKnownFileState()
	manager.beginIndexLocked(session, ready)
	manager.mu.Unlock()
	manager.retireSearch(large)
	manager.retireView(large)
	// The new generation is already committed. Cache cleanup cannot undo it.
	if oldOffsets != nil {
		_ = oldOffsets.Close()
	}
	if oldWorkbook != nil && !large.retainsWorkbook(oldWorkbook) {
		_ = oldWorkbook.close()
	}
	if sheet == nil || (large.ranges == nil && !sameFileVersion(oldBase, base)) {
		_ = large.closeWorkbookCache()
	}
	if oldNormalized != nil {
		_ = oldNormalized.store.Close()
	}
	manager.mu.Lock()
	snapshot := cloneSession(session)
	manager.mu.Unlock()
	return snapshot, nil
}

func (manager *Manager) closeLarge(id string, large *largeReadSession) (*Session, error) {
	// A restart may be waiting for a browser range while holding control. Signal
	// it before waiting for that lock, including the race before it installs ctx.
	manager.mu.Lock()
	large.closing = true
	if large.restartCancel != nil {
		large.restartCancel()
	}
	manager.mu.Unlock()
	large.control.Lock()
	defer large.control.Unlock()
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large != large {
		manager.mu.Unlock()
		return nil, errors.New("document not found")
	}
	snapshot := cloneSession(session)
	defer manager.largeSessions.Done()
	delete(manager.sessions, id)
	manager.mu.Unlock()
	manager.stopLargeWork(large, false)
	manager.retireSearch(large)
	manager.retireView(large)
	var sourceErr error
	if large.ranges != nil {
		sourceErr = large.ranges.Close()
	}
	sourceErr = errors.Join(sourceErr, large.closeIndex(), large.closeWorkbookCache())
	if large.snapshot != nil {
		if current, err := os.Lstat(snapshot.WorkingPath); err == nil && os.SameFile(current, large.snapshot) {
			sourceErr = errors.Join(sourceErr, os.Remove(snapshot.WorkingPath))
		}
	}
	return snapshot, sourceErr
}

type largeReader interface {
	io.ReaderAt
	io.Closer
}
type largeSequentialReader struct {
	io.Reader
	io.Closer
}

func openLargeSource(ctx context.Context, large *largeReadSession, path string, base os.FileInfo) (largeReader, *os.File, error) {
	if large.ranges != nil {
		reader, err := large.ranges.Open(ctx)
		return reader, nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, nil, ErrLargeSourceStale
	}
	if err := checkLargeVersion(path, file, base); err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	return file, file, nil
}

func checkLargeSource(large *largeReadSession, path string, file *os.File, base os.FileInfo) error {
	if large.ranges != nil {
		return nil
	}
	return checkLargeVersion(path, file, base)
}
