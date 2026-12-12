package document

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"

	"github.com/opencsv/opencsv/pkg/clipboard"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/sqlexpr"
	"github.com/opencsv/opencsv/pkg/xlsx"
	"golang.org/x/text/unicode/norm"
	"golang.org/x/text/width"
)

type SourceKind string

const (
	SourceFile      SourceKind = "file"
	SourceUpload    SourceKind = "upload"
	SourceStdin     SourceKind = "stdin"
	SourceSQLResult SourceKind = "sql-result"
)

type Cell struct {
	Row int `json:"row"`
	Col int `json:"col"`
}

type SplitOptions struct {
	AllowOverwrite bool
}

type QuoteSettings struct {
	QuoteChar    string
	QuoteMode    string
	QuoteEscape  string
	QuoteHeader  bool
	QuoteBody    bool
	QuoteColumns []int
	QuoteCells   []csvcore.Cell
	NoQuoteCells []csvcore.Cell
}

type QuoteValueRuleOptions struct {
	Pattern   string
	MatchMode string
	Action    string
	MaxCells  int
	Preview   bool
}

type QuoteValueRuleResult struct {
	MutationResult
	Matched      int  `json:"matched"`
	ScannedCells int  `json:"scannedCells"`
	Limit        int  `json:"limit,omitempty"`
	Truncated    bool `json:"truncated,omitempty"`
}

type Session struct {
	ID                       string            `json:"id"`
	SourceKind               SourceKind        `json:"sourceKind"`
	SourceID                 string            `json:"sourceId,omitempty"`
	DisplayName              string            `json:"displayName"`
	OriginalPath             string            `json:"originalPath"`
	WorkingPath              string            `json:"workingPath"`
	Document                 csvcore.Document  `json:"document"`
	Edits                    map[Cell]string   `json:"-"`
	EditBaseRecords          [][]string        `json:"-"`
	ViewRows                 []int             `json:"-"`
	ViewActive               bool              `json:"-"`
	UndoStack                []historySnapshot `json:"-"`
	RedoStack                []historySnapshot `json:"-"`
	Dirty                    bool              `json:"dirty"`
	ReadOnly                 bool              `json:"readOnly"`
	LargeRead                *LargeReadStatus  `json:"largeRead,omitempty"`
	LargeView                *LargeViewStatus  `json:"largeView,omitempty"`
	large                    *largeReadSession
	ownedWorkingPath         string
	LastKnownPath            string `json:"-"`
	LastKnownSizeBytes       int64  `json:"-"`
	LastKnownModTimeUnixNano int64  `json:"-"`
}

type historySnapshot struct {
	Records     [][]string
	WorkingPath string
	Metadata    csvcore.FileMetadata
	Dirty       bool
	ViewRows    []int
	ViewActive  bool
}

type FileStatus struct {
	Path                 string     `json:"path"`
	SizeBytes            int64      `json:"sizeBytes"`
	ModTimeUnixNano      int64      `json:"modTimeUnixNano"`
	ChangedExternally    bool       `json:"changedExternally"`
	Missing              bool       `json:"missing"`
	Dirty                bool       `json:"dirty"`
	ReadOnly             bool       `json:"readOnly"`
	SourceKind           SourceKind `json:"sourceKind"`
	LastKnownSizeBytes   int64      `json:"lastKnownSizeBytes"`
	LastKnownModTimeNano int64      `json:"lastKnownModTimeNano"`
}

type BackupInfo struct {
	Path            string `json:"path"`
	Name            string `json:"name"`
	SizeBytes       int64  `json:"sizeBytes"`
	ModTimeUnixNano int64  `json:"modTimeUnixNano"`
}

type Manager struct {
	mu            sync.Mutex
	nextID        int
	sessions      map[string]*Session
	closed        bool
	indexSlots    chan struct{}
	sortSlots     chan struct{} // Serializes native sorts and mapped searches across documents.
	indexSource   func(*os.File) io.ReadCloser
	newOffsets    func(string) (*csvcore.PagedOffsets, error)
	newRows       func(string) (*csvcore.RowStore, error)
	openWorkbook  func(context.Context, string, io.ReaderAt, int64) (*xlsx.StreamWorkbook, error)
	newSort       func(context.Context, string, int) (*queryview.Store, error)
	nativeStorage *queryview.NativeStorageTracker
	windowSource  func(context.Context, *os.File) io.ReaderAt
	previewSource func(*os.File) io.ReaderAt
	cache         *PersistentCache
	largeSessions sync.WaitGroup // Includes sessions removed from the map but still cleaning up.
}

const defaultTransposeCellLimit = 1_000_000

func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session), indexSlots: make(chan struct{}, 1), sortSlots: make(chan struct{}, 1)}
}

// NewManagerWithNativeStorageMetrics enables lifetime profiling before any job
// starts. It is separate from ordinary read-only memory diagnostics.
func NewManagerWithNativeStorageMetrics() *Manager {
	manager := NewManager()
	manager.nativeStorage = new(queryview.NativeStorageTracker)
	return manager
}

// NativeStorageMetrics survives tab close and CloseAll. It covers only native
// spill/profile files, not all storage owned by the document manager.
func (manager *Manager) NativeStorageMetrics() queryview.NativeStorageMetrics {
	return manager.nativeStorage.Snapshot()
}

func (manager *Manager) SetPersistentCache(cache *PersistentCache) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.cache = cache
}

func (manager *Manager) persistentCache() *PersistentCache {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	return manager.cache
}

func (manager *Manager) PersistentCacheStats() PersistentCacheStats {
	return manager.persistentCache().Stats()
}

func (manager *Manager) PersistentCacheEnabled() bool {
	return manager.persistentCache() != nil
}

func (manager *Manager) ClearPersistentCache() error {
	return manager.persistentCache().Clear()
}

func (manager *Manager) IsLargeSession(id string) bool {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session := manager.sessions[id]
	return session != nil && session.LargeRead != nil
}

func (manager *Manager) OpenPath(path string, kind SourceKind, displayName string, options csvcore.OpenOptions) (*Session, error) {
	return manager.OpenPathContext(context.Background(), path, kind, displayName, options)
}

func openDocumentForPath(path string, options csvcore.OpenOptions) (document csvcore.Document, workingPath string, owned bool, err error) {
	if isXLSXPath(path) {
		document, workingPath, err := openXLSXDocument(path, options)
		return document, workingPath, err == nil, err
	}
	document, err = csvcore.OpenDocument(path, options)
	return document, path, false, err
}

func openXLSXDocument(path string, options csvcore.OpenOptions) (csvcore.Document, string, error) {
	records, sheets, selected, err := xlsx.DecodeFileWithOptions(path, xlsx.DecodeOptions{
		SheetName:          options.SheetName,
		SheetIndex:         options.SheetIndex,
		NumberFormatRegion: options.NumberFormatRegion,
	})
	if err != nil {
		return csvcore.Document{}, "", err
	}
	workingPath, err := writeImportedXLSXWorkingCopy(records)
	if err != nil {
		return csvcore.Document{}, "", err
	}
	document, err := csvcore.OpenDocument(workingPath, options)
	if err != nil {
		_ = os.Remove(workingPath)
		return csvcore.Document{}, "", err
	}
	info, err := os.Stat(path)
	if err == nil {
		document.Metadata.SizeBytes = info.Size()
	}
	document.Metadata.Path = path
	document.Metadata.Workbook = workbookInfo(sheets, selected)
	return document, workingPath, nil
}

func workbookInfo(sheets []xlsx.WorksheetInfo, selected xlsx.WorksheetInfo) *csvcore.WorkbookInfo {
	if len(sheets) == 0 {
		return nil
	}
	info := &csvcore.WorkbookInfo{
		Sheets:                 make([]csvcore.WorkbookSheetInfo, 0, len(sheets)),
		SelectedSheetIndex:     selected.Index,
		SelectedSheetName:      selected.Name,
		SelectedSheetPath:      selected.Path,
		MissingFormulaCaches:   selected.MissingFormulaCaches,
		AmbiguousNumberFormats: selected.AmbiguousNumberFormats,
		NumberFormatRegion:     selected.NumberFormatRegion,
	}
	for _, sheet := range sheets {
		info.Sheets = append(info.Sheets, csvcore.WorkbookSheetInfo{
			Index: sheet.Index,
			Name:  sheet.Name,
			Path:  sheet.Path,
		})
	}
	return info
}

func writeImportedXLSXWorkingCopy(records [][]string) (_ string, err error) {
	temp, err := os.CreateTemp("", "opencsv-xlsx-*.csv")
	if err != nil {
		return "", err
	}
	workingPath := temp.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(workingPath)
		}
	}()
	if err := temp.Close(); err != nil {
		return "", err
	}
	metadata := csvcore.FileMetadata{
		Path:       workingPath,
		Encoding:   csvcore.EncodingInfo{Name: csvcore.EncodingUTF8, Confidence: 1},
		LineEnding: csvcore.LineEndingInfo{Name: csvcore.LineEndingLF, Sequence: "\n", Confidence: 1},
		Dialect: csvcore.Dialect{
			Delimiter:        ',',
			DelimiterName:    "comma",
			EstimatedColumns: maxRecordWidth(records),
		},
	}
	var output bytes.Buffer
	for index, record := range records {
		rowMetadata := metadata
		if len(record) == 0 || (len(record) == 1 && record[0] == "") {
			// A bare CSV newline is skipped by readers; retain the worksheet row.
			record = []string{""}
			rowMetadata.Dialect.QuoteMode = csvcore.QuoteModeAlways
		}
		if err := csvcore.WriteRecordUTF8(&output, rowMetadata, index, record); err != nil {
			return "", err
		}
	}
	if err := csvcore.AtomicWriteFile(workingPath, output.Bytes()); err != nil {
		return "", err
	}
	return workingPath, nil
}

// Add admits legacy documents only; nil means closed or requiring bounded open.
func (manager *Manager) Add(doc csvcore.Document, kind SourceKind, displayName string, originalPath string, workingPath string) *Session {
	return manager.add(doc, kind, displayName, originalPath, workingPath, false)
}

func (manager *Manager) add(doc csvcore.Document, kind SourceKind, displayName string, originalPath string, workingPath string, ownsWorkingPath bool) *Session {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return nil
	}
	if doc.Metadata.Workbook == nil {
		info, err := os.Stat(workingPath)
		if doc.Metadata.SizeBytes > LargeFileThreshold || (err == nil && info.Size() > LargeFileThreshold) {
			return nil
		}
	}
	manager.nextID++
	id := strconv.Itoa(manager.nextID)
	session := &Session{
		ID:           id,
		SourceKind:   kind,
		DisplayName:  displayName,
		OriginalPath: originalPath,
		WorkingPath:  workingPath,
		Document:     doc,
		Edits:        make(map[Cell]string),
	}
	if ownsWorkingPath {
		session.ownedWorkingPath = workingPath
	}
	session.recordKnownFileState()
	manager.sessions[id] = session
	return cloneSession(session)
}

func (manager *Manager) Window(id string, start int, count int) (csvcore.RecordWindow, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return csvcore.RecordWindow{}, errors.New("document not found")
	}
	if session.LargeRead != nil {
		return csvcore.RecordWindow{}, errors.New("large-file windows require a generation-aware read")
	}
	if err := sessionFullAccessError(session); err != nil {
		return csvcore.RecordWindow{}, err
	}
	if start < 0 {
		start = 0
	}
	if count <= 0 {
		count = 80
	}

	if !session.ViewActive && session.EditBaseRecords == nil {
		window, err := csvcore.ReadRecordWindowWithIndex(
			session.WorkingPath,
			session.Document.Metadata,
			session.Document.RowIndex,
			start,
			count,
		)
		if err != nil {
			return csvcore.RecordWindow{}, err
		}
		applyEdits(window.Rows, start, session.Edits)
		if session.Document.RowIndex.Rows > window.TotalRows {
			window.TotalRows = session.Document.RowIndex.Rows
		}
		if len(window.SourceRows) == 0 {
			window.SourceRows = make([]int, len(window.Rows))
			for i := range window.Rows {
				window.SourceRows[i] = start + i
			}
		}
		return window, nil
	}

	records, err := recordsForSession(session)
	if err != nil {
		return csvcore.RecordWindow{}, err
	}
	if !session.ViewActive {
		if start > len(records) {
			start = len(records)
		}
		end := min(start+count, len(records))
		rows := cloneRecords(records[start:end])
		sourceRows := make([]int, len(rows))
		for i := range rows {
			sourceRows[i] = start + i
		}
		return csvcore.RecordWindow{Start: start, Rows: rows, TotalRows: len(records), SourceRows: sourceRows}, nil
	}
	if start > len(session.ViewRows) {
		start = len(session.ViewRows)
	}
	end := min(start+count, len(session.ViewRows))
	rows := make([][]string, 0, max(0, end-start))
	for _, sourceRow := range session.ViewRows[start:end] {
		if sourceRow < 0 || sourceRow >= len(records) {
			continue
		}
		record := append([]string(nil), records[sourceRow]...)
		windowRecords := [][]string{record}
		applyEdits(windowRecords, sourceRow, session.Edits)
		rows = append(rows, windowRecords[0])
	}
	sourceRows := append([]int(nil), session.ViewRows[start:end]...)
	return csvcore.RecordWindow{Start: start, Rows: rows, TotalRows: len(session.ViewRows), SourceRows: sourceRows}, nil
}

func (manager *Manager) Records(id string) (*Session, [][]string, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return nil, nil, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return nil, nil, err
	}
	return session, records, nil
}

func (manager *Manager) ExportView(id string, options ExportViewOptions) (ExportViewResult, error) {
	session, records, err := manager.Records(id)
	if err != nil {
		return ExportViewResult{}, err
	}
	for _, column := range options.Columns {
		if column < 0 {
			return ExportViewResult{}, errors.New("column must be non-negative")
		}
	}

	hasHeader := session.Document.Metadata.Dialect.HasHeader && len(records) > 0
	start := 0
	if hasHeader {
		start = 1
	}
	includeHeaders := hasHeader
	if options.IncludeHeaders != nil {
		includeHeaders = hasHeader && *options.IncludeHeaders
	}
	viewRows := append([]int(nil), session.ViewRows...)
	if options.FullDocument || !session.ViewActive {
		viewRows = make([]int, 0, max(0, len(records)-start))
		for row := start; row < len(records); row++ {
			viewRows = append(viewRows, row)
		}
	}
	if len(options.Rows) > 0 {
		slicedRows := make([]int, 0, len(options.Rows))
		for _, displayRow := range options.Rows {
			if displayRow < 0 {
				return ExportViewResult{}, errors.New("row must be non-negative")
			}
			if displayRow >= len(viewRows) {
				return ExportViewResult{}, fmt.Errorf("row %d is outside the current view", displayRow)
			}
			slicedRows = append(slicedRows, viewRows[displayRow])
		}
		viewRows = slicedRows
	}

	exportRecords := make([][]string, 0, len(viewRows)+1)
	if includeHeaders {
		exportRecords = append(exportRecords, projectRecord(records[0], options.Columns))
	}
	exportedRows := 0
	for _, row := range viewRows {
		if row < start || row >= len(records) {
			continue
		}
		exportRecords = append(exportRecords, projectRecord(records[row], options.Columns))
		exportedRows++
	}

	format := normalizeExportViewFormat(options.Format)
	metadata := session.Document.Metadata
	if format == "tsv" {
		metadata.Dialect.Delimiter = '\t'
		metadata.Dialect.DelimiterName = "tab"
	}
	contentType := exportViewContentType(metadata.Dialect.Delimiter)
	filename := exportViewFilename(session.DisplayName, metadata.Dialect.Delimiter)
	var data []byte
	if format == "xlsx" {
		data, err = xlsx.EncodeWorkbook(exportRecords)
		contentType = xlsx.ContentType()
		filename = exportViewXLSXFilename(session.DisplayName)
	} else if isRichExportViewFormat(format) {
		data, err = encodeRichExportView(exportRecords, format)
		contentType = exportViewRichContentType(format)
		filename = exportViewFilenameWithExtension(session.DisplayName, exportViewRichExtension(format))
	} else {
		data, err = csvcore.EncodeRecords(exportRecords, metadata)
	}
	if err != nil {
		return ExportViewResult{}, err
	}
	return ExportViewResult{
		Filename:    filename,
		Data:        data,
		Rows:        exportedRows,
		Columns:     exportColumnCount(exportRecords, options.Columns),
		Delimiter:   session.Document.Metadata.Dialect.Delimiter,
		ContentType: contentType,
	}, nil
}

func (manager *Manager) Edit(id string, row int, col int, value string) error {
	return manager.EditCells(id, []CellEdit{{Row: row, Col: col, Value: value}})
}

type CellEdit struct {
	Row   int    `json:"row"`
	Col   int    `json:"col"`
	Value string `json:"value"`
}

func (manager *Manager) EditCells(id string, edits []CellEdit) error {
	if len(edits) == 0 {
		return nil
	}
	for _, edit := range edits {
		if edit.Row < 0 || edit.Col < 0 {
			return errors.New("row and col must be non-negative")
		}
	}
	if err := manager.ensureWritable(id); err != nil {
		return err
	}
	if err := manager.pushUndo(id); err != nil {
		return err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return errors.New("document not found")
	}
	if session.EditBaseRecords == nil && len(session.Edits) == 0 && len(session.UndoStack) > 0 {
		session.EditBaseRecords = cloneRecords(session.UndoStack[len(session.UndoStack)-1].Records)
	}
	maxRow := -1
	for _, edit := range edits {
		if edit.Row > maxRow {
			maxRow = edit.Row
		}
	}
	if maxRow >= 0 && session.EditBaseRecords != nil {
		ensureRecordCount(&session.EditBaseRecords, maxRow+1)
		if maxRow+1 > session.Document.RowIndex.Rows {
			session.Document.RowIndex.Rows = maxRow + 1
		}
	}
	for _, edit := range edits {
		session.Edits[Cell{Row: edit.Row, Col: edit.Col}] = edit.Value
		if edit.Col+1 > session.Document.Metadata.Dialect.EstimatedColumns {
			session.Document.Metadata.Dialect.EstimatedColumns = edit.Col + 1
		}
	}
	session.Dirty = true
	return nil
}

type MutationResult struct {
	Session   *Session `json:"session"`
	TotalRows int      `json:"totalRows"`
	Dirty     bool     `json:"dirty"`
	Changed   int      `json:"changed,omitempty"`
	Streamed  bool     `json:"streamed,omitempty"`
}

func (manager *Manager) SetHeaderMode(id string, hasHeader bool) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.Document.Metadata.Dialect.HasHeader == hasHeader {
		return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	session.Document.Metadata.Dialect.HasHeader = hasHeader
	session.ViewRows = nil
	session.ViewActive = false
	return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetQuotePolicy(id string, quoteChar string, quoteMode string, quoteEscape string) (MutationResult, error) {
	normalizedQuoteChar, err := csvcore.NormalizeQuoteChar(quoteChar)
	if err != nil {
		return MutationResult{}, err
	}
	normalizedQuoteMode, err := csvcore.NormalizeQuoteMode(quoteMode)
	if err != nil {
		return MutationResult{}, err
	}
	normalizedQuoteEscape, err := csvcore.NormalizeQuoteEscape(quoteEscape)
	if err != nil {
		return MutationResult{}, err
	}

	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return MutationResult{}, errors.New("document is read-only")
	}
	if session.Document.Metadata.Dialect.QuoteChar == normalizedQuoteChar &&
		csvcore.DialectQuoteMode(session.Document.Metadata.Dialect) == normalizedQuoteMode &&
		csvcore.DialectQuoteEscape(session.Document.Metadata.Dialect) == normalizedQuoteEscape {
		return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	session.Document.Metadata.Dialect.QuoteChar = normalizedQuoteChar
	session.Document.Metadata.Dialect.QuoteMode = normalizedQuoteMode
	session.Document.Metadata.Dialect.QuoteEscape = normalizedQuoteEscape
	session.Dirty = true
	return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetLineEnding(id string, lineEnding string) (MutationResult, error) {
	normalized, err := csvcore.NormalizeLineEndingName(lineEnding)
	if err != nil {
		return MutationResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return MutationResult{}, errors.New("document is read-only")
	}
	if session.Document.Metadata.LineEnding.Name == normalized.Name {
		return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	session.Document.Metadata.LineEnding = normalized
	session.Dirty = true
	return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetEncoding(id string, encodingName string) (MutationResult, error) {
	encoding, err := csvcore.ParseEncodingName(encodingName)
	if err != nil {
		return MutationResult{}, err
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	current := session.Document.Metadata.Encoding
	if current.Name == encoding.Name && current.HasBOM == encoding.HasBOM {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	metadata := session.Document.Metadata
	metadata.Encoding = encoding
	metadata.Dialect.UTF8BOM = encoding.Name == csvcore.EncodingUTF8BOM
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetDelimiter(id string, delimiterValue string, delimiterName string) (MutationResult, error) {
	delimiter, name, err := csvcore.NormalizeDelimiter(delimiterValue, delimiterName)
	if err != nil {
		return MutationResult{}, err
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.Document.Metadata.Dialect.Delimiter == delimiter && session.Document.Metadata.Dialect.DelimiterName == name {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	metadata := session.Document.Metadata
	metadata.Dialect.Delimiter = delimiter
	metadata.Dialect.DelimiterName = name
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetCellQuote(id string, row int, col int, quoted bool) (MutationResult, error) {
	if row < 0 || col < 0 {
		return MutationResult{}, errors.New("cell coordinates must be non-negative")
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return MutationResult{}, errors.New("document is read-only")
	}
	nextDialect, changed := csvcore.SetCellQuote(session.Document.Metadata.Dialect, row, col, quoted)
	if !changed {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	current.Document.Metadata.Dialect = nextDialect
	current.Dirty = true
	return MutationResult{Session: cloneSession(current), TotalRows: current.Document.RowIndex.Rows, Dirty: current.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetQuoteRule(id string, target string, col int, quoted bool) (MutationResult, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return MutationResult{}, errors.New("document is read-only")
	}
	nextDialect := session.Document.Metadata.Dialect
	var changed bool
	switch strings.ToLower(strings.TrimSpace(target)) {
	case "header":
		nextDialect, changed = csvcore.SetQuoteHeader(nextDialect, quoted)
	case "body":
		nextDialect, changed = csvcore.SetQuoteBody(nextDialect, quoted)
	case "column":
		if col < 0 {
			return MutationResult{}, errors.New("column must be non-negative")
		}
		nextDialect, changed = csvcore.SetQuoteColumn(nextDialect, col, quoted)
	default:
		return MutationResult{}, errors.New("quote rule target must be header, body, or column")
	}
	if !changed {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	current.Document.Metadata.Dialect = nextDialect
	current.Dirty = true
	return MutationResult{Session: cloneSession(current), TotalRows: current.Document.RowIndex.Rows, Dirty: current.Dirty, Changed: 1}, nil
}

func (manager *Manager) SetQuoteSettings(id string, settings QuoteSettings) (MutationResult, error) {
	normalizedQuoteChar, err := csvcore.NormalizeQuoteChar(settings.QuoteChar)
	if err != nil {
		return MutationResult{}, err
	}
	normalizedQuoteMode, err := csvcore.NormalizeQuoteMode(settings.QuoteMode)
	if err != nil {
		return MutationResult{}, err
	}
	normalizedQuoteEscape, err := csvcore.NormalizeQuoteEscape(settings.QuoteEscape)
	if err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return MutationResult{}, errors.New("document is read-only")
	}
	nextDialect := session.Document.Metadata.Dialect
	nextDialect.QuoteChar = normalizedQuoteChar
	nextDialect.QuoteMode = normalizedQuoteMode
	nextDialect.QuoteEscape = normalizedQuoteEscape
	nextDialect.QuoteHeader = settings.QuoteHeader
	nextDialect.QuoteBody = settings.QuoteBody
	nextDialect.QuoteColumns = normalizeQuoteColumns(settings.QuoteColumns)
	nextDialect.QuoteCells = normalizeQuoteCells(settings.QuoteCells)
	nextDialect.NoQuoteCells = normalizeQuoteCells(settings.NoQuoteCells)
	if reflect.DeepEqual(session.Document.Metadata.Dialect, nextDialect) {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	current.Document.Metadata.Dialect = nextDialect
	current.Dirty = true
	return MutationResult{Session: cloneSession(current), TotalRows: current.Document.RowIndex.Rows, Dirty: current.Dirty, Changed: 1}, nil
}

func (manager *Manager) ApplyQuoteValueRule(id string, options QuoteValueRuleOptions) (QuoteValueRuleResult, error) {
	action := strings.ToLower(strings.TrimSpace(options.Action))
	switch action {
	case "quote", "no-quote", "clear":
	default:
		return QuoteValueRuleResult{}, errors.New("quote value action must be quote, no-quote, or clear")
	}
	match, err := newQuoteValueMatcher(options.Pattern, options.MatchMode)
	if err != nil {
		return QuoteValueRuleResult{}, err
	}
	limit := options.MaxCells
	if limit <= 0 || limit > csvcore.MaxQuoteCellRules {
		limit = csvcore.MaxQuoteCellRules
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return QuoteValueRuleResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return QuoteValueRuleResult{}, errors.New("document is read-only")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return QuoteValueRuleResult{}, err
	}
	startRow := 0
	if session.Document.Metadata.Dialect.HasHeader {
		startRow = 1
	}
	matched := 0
	scanned := 0
	cells := make([]csvcore.Cell, 0)
	for row := startRow; row < len(records); row++ {
		for col, value := range records[row] {
			scanned++
			if !match(value) {
				continue
			}
			matched++
			if len(cells) < limit {
				cells = append(cells, csvcore.Cell{Row: row, Col: col})
			}
		}
	}
	truncated := matched > len(cells)
	if options.Preview {
		return QuoteValueRuleResult{
			MutationResult: MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty},
			Matched:        matched,
			ScannedCells:   scanned,
			Limit:          limit,
			Truncated:      truncated,
		}, nil
	}
	nextDialect := session.Document.Metadata.Dialect
	matchedCells := make(map[csvcore.Cell]bool, len(cells))
	for _, cell := range cells {
		matchedCells[cell] = true
	}
	nextDialect.QuoteCells = removeQuoteCells(nextDialect.QuoteCells, matchedCells)
	nextDialect.NoQuoteCells = removeQuoteCells(nextDialect.NoQuoteCells, matchedCells)
	switch action {
	case "quote":
		for _, cell := range cells {
			if !csvcore.PreservesQuote(nextDialect, cell.Row, cell.Col) {
				nextDialect.QuoteCells = append(nextDialect.QuoteCells, cell)
			}
		}
	case "no-quote":
		nextDialect.NoQuoteCells = append(nextDialect.NoQuoteCells, cells...)
	}
	nextDialect.QuoteCells = normalizeQuoteCells(nextDialect.QuoteCells)
	nextDialect.NoQuoteCells = normalizeQuoteCells(nextDialect.NoQuoteCells)
	if reflect.DeepEqual(session.Document.Metadata.Dialect, nextDialect) {
		return QuoteValueRuleResult{
			MutationResult: MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty},
			Matched:        matched,
			ScannedCells:   scanned,
			Limit:          limit,
			Truncated:      truncated,
		}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return QuoteValueRuleResult{}, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return QuoteValueRuleResult{}, errors.New("document not found")
	}
	current.Document.Metadata.Dialect = nextDialect
	current.Dirty = true
	return QuoteValueRuleResult{
		MutationResult: MutationResult{Session: cloneSession(current), TotalRows: current.Document.RowIndex.Rows, Dirty: current.Dirty, Changed: len(cells)},
		Matched:        matched,
		ScannedCells:   scanned,
		Limit:          limit,
		Truncated:      truncated,
	}, nil
}

func normalizeQuoteColumns(columns []int) []int {
	seen := make(map[int]bool)
	normalized := make([]int, 0, len(columns))
	for _, col := range columns {
		if col < 0 || seen[col] {
			continue
		}
		seen[col] = true
		normalized = append(normalized, col)
	}
	sort.Ints(normalized)
	return normalized
}

func normalizeQuoteCells(cells []csvcore.Cell) []csvcore.Cell {
	seen := make(map[csvcore.Cell]bool)
	normalized := make([]csvcore.Cell, 0, min(len(cells), csvcore.MaxQuoteCellRules))
	for _, cell := range cells {
		if cell.Row < 0 || cell.Col < 0 || seen[cell] {
			continue
		}
		seen[cell] = true
		normalized = append(normalized, cell)
		if len(normalized) >= csvcore.MaxQuoteCellRules {
			break
		}
	}
	sort.Slice(normalized, func(i, j int) bool {
		if normalized[i].Row == normalized[j].Row {
			return normalized[i].Col < normalized[j].Col
		}
		return normalized[i].Row < normalized[j].Row
	})
	return normalized
}

func removeQuoteCells(cells []csvcore.Cell, remove map[csvcore.Cell]bool) []csvcore.Cell {
	if len(cells) == 0 || len(remove) == 0 {
		return cells
	}
	result := cells[:0]
	for _, cell := range cells {
		if !remove[cell] {
			result = append(result, cell)
		}
	}
	return result
}

type ExportViewOptions struct {
	Columns        []int `json:"columns"`
	Rows           []int `json:"rows"`
	Format         string
	IncludeHeaders *bool
	FullDocument   bool
}

type ExportViewResult struct {
	Filename    string
	Data        []byte
	Rows        int
	Columns     int
	Delimiter   rune
	ContentType string
}

func (manager *Manager) Undo(id string) (MutationResult, error) {
	manager.mu.Lock()
	session, ok := manager.sessions[id]
	if !ok {
		manager.mu.Unlock()
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		manager.mu.Unlock()
		return MutationResult{}, errors.New("document is read-only")
	}
	if len(session.UndoStack) == 0 {
		manager.mu.Unlock()
		return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	current := cloneSession(session)
	target := session.UndoStack[len(session.UndoStack)-1]
	session.UndoStack = session.UndoStack[:len(session.UndoStack)-1]
	manager.mu.Unlock()

	redo, err := snapshotFromSession(current)
	if err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.applySnapshot(id, target, func(session *Session) {
		session.RedoStack = append(session.RedoStack, redo)
	})
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty}, nil
}

func (manager *Manager) Redo(id string) (MutationResult, error) {
	manager.mu.Lock()
	session, ok := manager.sessions[id]
	if !ok {
		manager.mu.Unlock()
		return MutationResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		manager.mu.Unlock()
		return MutationResult{}, errors.New("document is read-only")
	}
	if len(session.RedoStack) == 0 {
		manager.mu.Unlock()
		return MutationResult{Session: cloneSession(session), TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	current := cloneSession(session)
	target := session.RedoStack[len(session.RedoStack)-1]
	session.RedoStack = session.RedoStack[:len(session.RedoStack)-1]
	manager.mu.Unlock()

	undo, err := snapshotFromSession(current)
	if err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.applySnapshot(id, target, func(session *Session) {
		session.UndoStack = append(session.UndoStack, undo)
	})
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty}, nil
}

func (manager *Manager) InsertRow(id string, row int) (MutationResult, error) {
	if row < 0 {
		row = 0
	}
	return manager.mutateRecords(id, func(records [][]string) ([][]string, error) {
		if row > len(records) {
			row = len(records)
		}
		width := maxRecordWidth(records)
		inserted := make([]string, width)
		records = append(records, nil)
		copy(records[row+1:], records[row:])
		records[row] = inserted
		return records, nil
	})
}

func (manager *Manager) DeleteRow(id string, row int) (MutationResult, error) {
	return manager.mutateRecords(id, func(records [][]string) ([][]string, error) {
		if row < 0 || row >= len(records) {
			return records, errors.New("row is out of range")
		}
		return append(records[:row], records[row+1:]...), nil
	})
}

func (manager *Manager) MoveRow(id string, row int, delta int) (MutationResult, error) {
	if delta == 0 {
		session, ok := manager.snapshot(id)
		if !ok {
			return MutationResult{}, errors.New("document not found")
		}
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	if row < 0 || row >= len(records) {
		return MutationResult{}, errors.New("row is out of range")
	}
	minRow := 0
	if session.Document.Metadata.Dialect.HasHeader {
		minRow = 1
	}
	target := row + delta
	if target < minRow || target >= len(records) {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	records = moveRecord(records, row, target)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: 1}, nil
}

func (manager *Manager) PasteRow(id string, sourceRow int, targetRow int, cut bool) (MutationResult, error) {
	return manager.PasteRows(id, []int{sourceRow}, targetRow, cut)
}

func (manager *Manager) PasteRows(id string, sourceRows []int, targetRow int, cut bool) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	records = cloneRecords(records)
	sourceRows = uniqueIndexesInOrder(sourceRows)
	if len(sourceRows) == 0 {
		return MutationResult{}, errors.New("source rows are required")
	}
	minRow := 0
	if session.Document.Metadata.Dialect.HasHeader {
		minRow = 1
	}
	for _, sourceRow := range sourceRows {
		if sourceRow < 0 || sourceRow >= len(records) {
			return MutationResult{}, errors.New("source row is out of range")
		}
		if sourceRow < minRow {
			return MutationResult{}, errors.New("header row cannot be pasted")
		}
	}
	if targetRow < minRow {
		targetRow = minRow
	}
	if targetRow > len(records) {
		targetRow = len(records)
	}
	before := cloneRecords(records)
	pasted := make([][]string, 0, len(sourceRows))
	for _, sourceRow := range sourceRows {
		pasted = append(pasted, append([]string(nil), records[sourceRow]...))
	}
	if cut {
		sourceSet := indexSet(sourceRows)
		targetRow -= countIndexesBefore(sourceRows, targetRow)
		filtered := make([][]string, 0, len(records)-len(sourceSet))
		for row, record := range records {
			if sourceSet[row] {
				continue
			}
			filtered = append(filtered, record)
		}
		records = filtered
	}
	if targetRow < minRow {
		targetRow = minRow
	}
	if targetRow > len(records) {
		targetRow = len(records)
	}
	records = insertRecords(records, targetRow, pasted)
	if reflect.DeepEqual(before, records) {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: len(sourceRows)}, nil
}

func (manager *Manager) HideRow(id string, row int) (MutationResult, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	if row < 0 || row >= len(records) {
		return MutationResult{}, errors.New("row is out of range")
	}
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	if row < start {
		return MutationResult{Session: session, TotalRows: visibleRowCount(session, len(records), start), Dirty: session.Dirty}, nil
	}
	viewRows := append([]int(nil), session.ViewRows...)
	if !session.ViewActive {
		viewRows = make([]int, 0, max(0, len(records)-start))
		for sourceRow := start; sourceRow < len(records); sourceRow++ {
			viewRows = append(viewRows, sourceRow)
		}
	}
	filtered := viewRows[:0]
	changed := 0
	for _, sourceRow := range viewRows {
		if sourceRow == row {
			changed++
			continue
		}
		filtered = append(filtered, sourceRow)
	}
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: len(viewRows), Dirty: session.Dirty}, nil
	}
	manager.mu.Lock()
	current, ok := manager.sessions[id]
	if !ok {
		manager.mu.Unlock()
		return MutationResult{}, errors.New("document not found")
	}
	current.ViewRows = append([]int(nil), filtered...)
	current.ViewActive = true
	updated := cloneSession(current)
	manager.mu.Unlock()
	return MutationResult{Session: updated, TotalRows: len(filtered), Dirty: updated.Dirty, Changed: changed}, nil
}

func (manager *Manager) InsertColumn(id string, col int) (MutationResult, error) {
	if col < 0 {
		col = 0
	}
	return manager.mutateRecords(id, func(records [][]string) ([][]string, error) {
		width := maxRecordWidth(records)
		if col > width {
			col = width
		}
		for row := range records {
			for len(records[row]) < width {
				records[row] = append(records[row], "")
			}
			records[row] = append(records[row], "")
			copy(records[row][col+1:], records[row][col:])
			records[row][col] = ""
		}
		return records, nil
	})
}

func (manager *Manager) DeleteColumn(id string, col int) (MutationResult, error) {
	return manager.mutateRecords(id, func(records [][]string) ([][]string, error) {
		if col < 0 || col >= maxRecordWidth(records) {
			return records, errors.New("column is out of range")
		}
		for row := range records {
			if col >= len(records[row]) {
				continue
			}
			records[row] = append(records[row][:col], records[row][col+1:]...)
		}
		return records, nil
	})
}

func (manager *Manager) MoveColumn(id string, col int, delta int) (MutationResult, error) {
	if delta == 0 {
		session, ok := manager.snapshot(id)
		if !ok {
			return MutationResult{}, errors.New("document not found")
		}
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	width := maxRecordWidth(records)
	if col < 0 || col >= width {
		return MutationResult{}, errors.New("column is out of range")
	}
	target := col + delta
	if target < 0 || target >= width {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	records = moveColumnRecords(records, col, target, width)
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: 1}, nil
}

func (manager *Manager) PasteColumn(id string, sourceCol int, targetCol int, cut bool) (MutationResult, error) {
	return manager.PasteColumns(id, []int{sourceCol}, targetCol, cut)
}

func (manager *Manager) PasteColumns(id string, sourceCols []int, targetCol int, cut bool) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	records = cloneRecords(records)
	width := maxRecordWidth(records)
	sourceCols = uniqueIndexesInOrder(sourceCols)
	if len(sourceCols) == 0 {
		return MutationResult{}, errors.New("source columns are required")
	}
	for _, sourceCol := range sourceCols {
		if sourceCol < 0 || sourceCol >= width {
			return MutationResult{}, errors.New("source column is out of range")
		}
	}
	if targetCol < 0 {
		targetCol = 0
	}
	if targetCol > width {
		targetCol = width
	}
	before := cloneRecords(records)
	values := make([][]string, len(records))
	for row := range records {
		ensureRecordWidth(&records[row], width)
		values[row] = make([]string, len(sourceCols))
		for index, sourceCol := range sourceCols {
			values[row][index] = records[row][sourceCol]
		}
	}
	if cut {
		sourceSet := indexSet(sourceCols)
		for row := range records {
			filtered := make([]string, 0, width-len(sourceSet))
			for col, value := range records[row] {
				if sourceSet[col] {
					continue
				}
				filtered = append(filtered, value)
			}
			records[row] = filtered
		}
		targetCol -= countIndexesBefore(sourceCols, targetCol)
		width -= len(sourceCols)
	}
	if targetCol < 0 {
		targetCol = 0
	}
	if targetCol > width {
		targetCol = width
	}
	for row := range records {
		ensureRecordWidth(&records[row], width)
		records[row] = insertRecordValues(records[row], targetCol, values[row])
	}
	if reflect.DeepEqual(before, records) {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: len(sourceCols)}, nil
}

func (manager *Manager) Transpose(id string, maxCells int) (MutationResult, error) {
	if maxCells <= 0 {
		maxCells = defaultTransposeCellLimit
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	width := maxRecordWidth(records)
	cellCount := len(records) * width
	if cellCount > maxCells {
		return MutationResult{}, fmt.Errorf("transpose would touch %d cells; limit is %d", cellCount, maxCells)
	}
	transposed := transposeRecords(records, width)
	metadata := session.Document.Metadata
	metadata.Dialect.HasHeader = false
	metadata.Dialect.HeaderColumns = 0
	metadata.Dialect.EstimatedColumns = len(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, transposed, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty}, nil
}

type TextTransformMode string

const (
	TransformTrim   TextTransformMode = "trim"
	TransformUpper  TextTransformMode = "upper"
	TransformLower  TextTransformMode = "lower"
	TransformSnake  TextTransformMode = "snake"
	TransformKebab  TextTransformMode = "kebab"
	TransformCamel  TextTransformMode = "camel"
	TransformPascal TextTransformMode = "pascal"
	TransformTitle  TextTransformMode = "title"
	TransformWide   TextTransformMode = "wide"
	TransformNarrow TextTransformMode = "narrow"
	TransformNFC    TextTransformMode = "nfc"
	TransformNFD    TextTransformMode = "nfd"
	TransformNFKC   TextTransformMode = "nfkc"
	TransformNFKD   TextTransformMode = "nfkd"
)

func (manager *Manager) DeduplicateRows(id string) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}

	deduped, removed := deduplicateRecords(records, session.Document.Metadata.Dialect.HasHeader)
	if removed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, deduped, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: removed}, nil
}

func (manager *Manager) DeduplicateColumns(id string) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}

	deduped, removed := deduplicateColumns(records)
	if removed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(deduped)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, deduped, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: removed}, nil
}

func (manager *Manager) TransformCells(id string, cells []Cell, mode TextTransformMode) (MutationResult, error) {
	if len(cells) == 0 {
		return MutationResult{}, errors.New("no cells selected")
	}
	transform, err := textTransformFunc(mode)
	if err != nil {
		return MutationResult{}, err
	}
	for _, cell := range cells {
		if cell.Row < 0 || cell.Col < 0 {
			return MutationResult{}, errors.New("row and col must be non-negative")
		}
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}

	changed := 0
	seen := make(map[Cell]bool, len(cells))
	for _, cell := range cells {
		if seen[cell] {
			continue
		}
		seen[cell] = true
		if cell.Row >= len(records) {
			continue
		}
		ensureRecordWidth(&records[cell.Row], cell.Col+1)
		next := transform(records[cell.Row][cell.Col])
		if next != records[cell.Row][cell.Col] {
			changed++
			records[cell.Row][cell.Col] = next
		}
	}
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: changed}, nil
}

func canStreamColumnTransform(session *Session) bool {
	return session != nil &&
		!session.Dirty &&
		session.Document.Metadata.Workbook == nil &&
		session.EditBaseRecords == nil &&
		len(session.Edits) == 0 &&
		session.WorkingPath != "" &&
		csvcore.CanStreamRecords(session.Document.Metadata)
}

func (manager *Manager) transformColumnStreaming(id string, session *Session, col int, transform func(string) string) (MutationResult, error) {
	metadata := session.Document.Metadata
	temp, err := os.CreateTemp("", "opencsv-work-*.csv")
	if err != nil {
		return MutationResult{}, err
	}
	tempPath := temp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tempPath)
		}
	}()

	writer := bufio.NewWriter(temp)
	if metadata.Encoding.Name == csvcore.EncodingUTF8BOM {
		if _, err := writer.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
			_ = temp.Close()
			return MutationResult{}, err
		}
	}
	startRow := 0
	if metadata.Dialect.HasHeader {
		startRow = 1
	}
	changed := 0
	rowCount, err := csvcore.ForEachRecordContext(context.Background(), session.WorkingPath, metadata, func(row int, record []string) error {
		if row >= startRow && col < len(record) {
			next := transform(record[col])
			if next != record[col] {
				record = append([]string(nil), record...)
				record[col] = next
				changed++
			}
		}
		return csvcore.WriteRecordUTF8(writer, metadata, row, record)
	})
	if err != nil {
		_ = temp.Close()
		return MutationResult{}, err
	}
	if err := writer.Flush(); err != nil {
		_ = temp.Close()
		return MutationResult{}, err
	}
	if err := temp.Close(); err != nil {
		return MutationResult{}, err
	}
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty, Streamed: true}, nil
	}
	undoSnapshot, err := snapshotWorkingFile(session)
	if err != nil {
		return MutationResult{}, err
	}
	if err := manager.pushUndoSnapshot(id, undoSnapshot); err != nil {
		removeHistorySnapshots([]historySnapshot{undoSnapshot})
		return MutationResult{}, err
	}
	previewRows := max(160, min(rowCount, 1000))
	refreshed, err := openMaterializedDocument(tempPath, metadata, previewRows)
	if err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.setMaterializedDocument(id, tempPath, refreshed, true)
	if err != nil {
		return MutationResult{}, err
	}
	committed = true
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: changed, Streamed: true}, nil
}

func (manager *Manager) TransformColumn(id string, col int, mode TextTransformMode) (MutationResult, error) {
	if col < 0 {
		return MutationResult{}, errors.New("column must be non-negative")
	}
	transform, err := textTransformFunc(mode)
	if err != nil {
		return MutationResult{}, err
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	if canStreamColumnTransform(session) {
		return manager.transformColumnStreaming(id, session, col, transform)
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	startRow := 0
	if session.Document.Metadata.Dialect.HasHeader {
		startRow = 1
	}
	changed := 0
	for row := startRow; row < len(records); row++ {
		if col >= len(records[row]) {
			continue
		}
		next := transform(records[row][col])
		if next != records[row][col] {
			changed++
			records[row][col] = next
		}
	}
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: changed}, nil
}

func (manager *Manager) SwapCells(id string, cells []Cell) (MutationResult, error) {
	if len(cells) != 2 {
		return MutationResult{}, errors.New("select exactly two cells to swap")
	}
	first := cells[0]
	second := cells[1]
	if first.Row < 0 || first.Col < 0 || second.Row < 0 || second.Col < 0 {
		return MutationResult{}, errors.New("row and col must be non-negative")
	}
	if first == second {
		return MutationResult{}, errors.New("select two different cells to swap")
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	if first.Row >= len(records) || second.Row >= len(records) {
		return MutationResult{}, errors.New("swap row is out of range")
	}
	firstValue := cellValue(records[first.Row], first.Col)
	secondValue := cellValue(records[second.Row], second.Col)
	if firstValue == secondValue {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	ensureRecordWidth(&records[first.Row], first.Col+1)
	ensureRecordWidth(&records[second.Row], second.Col+1)
	records[first.Row][first.Col], records[second.Row][second.Col] = secondValue, firstValue
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = max(metadata.Dialect.EstimatedColumns, maxRecordWidth(records))
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: 2}, nil
}

func (manager *Manager) JoinCells(id string, cells []Cell, separator string) (MutationResult, error) {
	return manager.joinCells(id, cells, separator, "horizontal")
}

func (manager *Manager) JoinCellsVertical(id string, cells []Cell, separator string) (MutationResult, error) {
	return manager.joinCells(id, cells, separator, "vertical")
}

func (manager *Manager) joinCells(id string, cells []Cell, separator string, direction string) (MutationResult, error) {
	if len(cells) == 0 {
		return MutationResult{}, errors.New("no cells selected")
	}
	if separator == "" {
		return MutationResult{}, errors.New("separator is required")
	}
	for _, cell := range cells {
		if cell.Row < 0 || cell.Col < 0 {
			return MutationResult{}, errors.New("row and col must be non-negative")
		}
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}

	changed := joinRecords(records, cells, separator, direction)
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: changed}, nil
}

func (manager *Manager) SplitCells(id string, cells []Cell, separator string) (MutationResult, error) {
	return manager.SplitCellsWithOptions(id, cells, separator, SplitOptions{})
}

func (manager *Manager) SplitCellsVertical(id string, cells []Cell, separator string) (MutationResult, error) {
	return manager.SplitCellsVerticalWithOptions(id, cells, separator, SplitOptions{})
}

func (manager *Manager) SplitCellsWithOptions(id string, cells []Cell, separator string, options SplitOptions) (MutationResult, error) {
	return manager.splitCells(id, cells, separator, "horizontal", options)
}

func (manager *Manager) SplitCellsVerticalWithOptions(id string, cells []Cell, separator string, options SplitOptions) (MutationResult, error) {
	return manager.splitCells(id, cells, separator, "vertical", options)
}

func (manager *Manager) splitCells(id string, cells []Cell, separator string, direction string, options SplitOptions) (MutationResult, error) {
	if len(cells) == 0 {
		return MutationResult{}, errors.New("no cells selected")
	}
	if separator == "" {
		return MutationResult{}, errors.New("separator is required")
	}
	for _, cell := range cells {
		if cell.Row < 0 || cell.Col < 0 {
			return MutationResult{}, errors.New("row and col must be non-negative")
		}
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}

	changed, err := splitRecords(&records, cells, separator, direction, options)
	if err != nil {
		return MutationResult{}, err
	}
	if changed == 0 {
		return MutationResult{Session: session, TotalRows: session.Document.RowIndex.Rows, Dirty: session.Dirty}, nil
	}
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: changed}, nil
}

func (manager *Manager) Save(id string, path string, createBackup bool) (csvcore.SaveResult, error) {
	return manager.SaveWithOptions(id, path, createBackup, SaveOptions{})
}

type SaveOptions struct {
	AllowExternalOverwrite bool
}

func (manager *Manager) SaveWithOptions(id string, path string, createBackup bool, options SaveOptions) (csvcore.SaveResult, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return csvcore.SaveResult{}, errors.New("document not found")
	}
	if session.ReadOnly {
		return csvcore.SaveResult{}, errors.New("document is read-only")
	}
	if path == "" && session.SourceKind != SourceFile {
		return csvcore.SaveResult{}, errors.New("temporary document requires an explicit save destination")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return csvcore.SaveResult{}, err
	}

	outputPath := path
	if outputPath == "" {
		outputPath = session.OriginalPath
	}
	if outputPath == "" {
		outputPath = session.WorkingPath
	}
	if session.Document.Metadata.Workbook == nil || !isXLSXPath(outputPath) {
		if err := manager.CheckMaterializationPaths(outputPath); err != nil {
			return csvcore.SaveResult{}, err
		}
	}
	if !options.AllowExternalOverwrite && session.outputPathChangedExternally(outputPath) {
		return csvcore.SaveResult{}, errors.New("file changed on disk; confirm overwrite or save as a new path")
	}
	if outputPath != session.OriginalPath {
		if _, statErr := os.Stat(outputPath); errors.Is(statErr, os.ErrNotExist) {
			createBackup = false
		} else if statErr != nil {
			return csvcore.SaveResult{}, statErr
		}
	}
	var result csvcore.SaveResult
	if isXLSXPath(outputPath) {
		sourceWorkbookPath := ""
		if isXLSXPath(session.OriginalPath) {
			sourceWorkbookPath = session.OriginalPath
		}
		result, err = saveXLSXRecords(outputPath, records, createBackup, selectedWorkbookSheetPath(session.Document.Metadata), sourceWorkbookPath)
	} else {
		result, err = csvcore.SaveRecords(outputPath, session.Document.Metadata, records, csvcore.SaveOptions{CreateBackup: createBackup})
	}
	if err != nil {
		return csvcore.SaveResult{}, err
	}

	delimiter := session.Document.Metadata.Dialect.Delimiter
	delimiterName := session.Document.Metadata.Dialect.DelimiterName
	hasHeader := session.Document.Metadata.Dialect.HasHeader
	headerColumns := session.Document.Metadata.Dialect.HeaderColumns
	refreshed, refreshedWorkingPath, ownsWorkingPath, openErr := openDocumentForPath(outputPath, csvcore.OpenOptions{
		PreviewRows:        max(1, len(session.Document.Preview)),
		IndexRows:          max(1, len(session.Document.Preview)),
		Delimiter:          &delimiter,
		DelimiterName:      delimiterName,
		HasHeader:          &hasHeader,
		HeaderColumns:      &headerColumns,
		Encoding:           &session.Document.Metadata.Encoding,
		QuoteChar:          &session.Document.Metadata.Dialect.QuoteChar,
		QuoteMode:          session.Document.Metadata.Dialect.QuoteMode,
		QuoteEscape:        session.Document.Metadata.Dialect.QuoteEscape,
		SheetName:          selectedWorkbookSheetName(session.Document.Metadata),
		SheetIndex:         selectedWorkbookSheetIndex(session.Document.Metadata),
		NumberFormatRegion: selectedWorkbookNumberFormatRegion(session.Document.Metadata),
	})
	admitted := false
	defer func() {
		if ownsWorkingPath && !admitted {
			_ = os.Remove(refreshedWorkingPath)
		}
	}()
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if ok {
		// Saving to a former working copy promotes it to a user-owned file.
		if current.ownedWorkingPath != "" && sameFilePath(current.ownedWorkingPath, outputPath) {
			current.ownedWorkingPath = ""
		}
		if openErr == nil {
			if err := current.releaseWorkingCopy(refreshedWorkingPath); err != nil {
				return result, err
			}
		}
		current.Edits = make(map[Cell]string)
		current.EditBaseRecords = nil
		current.Dirty = false
		current.ViewRows = nil
		current.ViewActive = false
		if openErr == nil {
			refreshed.RowIndex.Rows = len(records)
			current.Document = refreshed
			current.WorkingPath = refreshedWorkingPath
			if ownsWorkingPath {
				current.ownedWorkingPath = refreshedWorkingPath
			}
			admitted = true
			current.OriginalPath = outputPath
			current.SourceKind = SourceFile
			current.DisplayName = filepath.Base(outputPath)
		}
		current.recordKnownFileState()
	}
	return result, nil
}

func saveXLSXRecords(path string, records [][]string, createBackup bool, sheetPath string, sourceWorkbookPath string) (csvcore.SaveResult, error) {
	var backupPath string
	if createBackup {
		var err error
		backupPath, err = csvcore.CreateBackup(path, "")
		if err != nil {
			return csvcore.SaveResult{}, err
		}
	}
	var data []byte
	var err error
	if sheetPath != "" {
		var existing []byte
		existing, err = os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) && sourceWorkbookPath != "" && sourceWorkbookPath != path {
			existing, err = os.ReadFile(sourceWorkbookPath)
		}
		if err == nil {
			data, err = xlsx.UpdateWorkbookSheet(existing, sheetPath, records)
			if err != nil {
				return csvcore.SaveResult{}, err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return csvcore.SaveResult{}, err
		}
	}
	if data == nil {
		data, err = xlsx.EncodeWorkbook(records)
		if err != nil {
			return csvcore.SaveResult{}, err
		}
	}
	if err := csvcore.AtomicWriteFile(path, data); err != nil {
		return csvcore.SaveResult{}, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return csvcore.SaveResult{}, err
	}
	return csvcore.SaveResult{Path: path, BackupPath: backupPath, SizeBytes: info.Size()}, nil
}

func selectedWorkbookSheetPath(metadata csvcore.FileMetadata) string {
	if metadata.Workbook == nil {
		return ""
	}
	return metadata.Workbook.SelectedSheetPath
}

func selectedWorkbookSheetName(metadata csvcore.FileMetadata) string {
	if metadata.Workbook == nil {
		return ""
	}
	return metadata.Workbook.SelectedSheetName
}

func selectedWorkbookSheetIndex(metadata csvcore.FileMetadata) int {
	if metadata.Workbook == nil {
		return 0
	}
	return metadata.Workbook.SelectedSheetIndex
}

func selectedWorkbookNumberFormatRegion(metadata csvcore.FileMetadata) string {
	if metadata.Workbook == nil {
		return ""
	}
	return metadata.Workbook.NumberFormatRegion
}

func (manager *Manager) ListBackups(id string) ([]BackupInfo, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return nil, errors.New("document not found")
	}
	path := session.trackedPath()
	if path == "" {
		return nil, errors.New("document has no file path")
	}
	if session.Document.Metadata.Workbook == nil {
		if err := manager.CheckMaterializationPaths(path); err != nil {
			return nil, err
		}
	}
	dir := filepath.Dir(path)
	pattern := backupNamePattern(path)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	backups := make([]BackupInfo, 0)
	for _, entry := range entries {
		if !pattern.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		backups = append(backups, BackupInfo{
			Path:            filepath.Join(dir, entry.Name()),
			Name:            entry.Name(),
			SizeBytes:       info.Size(),
			ModTimeUnixNano: info.ModTime().UnixNano(),
		})
	}
	sort.Slice(backups, func(left, right int) bool {
		if backups[left].ModTimeUnixNano == backups[right].ModTimeUnixNano {
			return backups[left].Name > backups[right].Name
		}
		return backups[left].ModTimeUnixNano > backups[right].ModTimeUnixNano
	})
	return backups, nil
}

func backupNamePattern(path string) *regexp.Regexp {
	ext := filepath.Ext(path)
	stem := strings.TrimSuffix(filepath.Base(path), ext)
	namePattern := fmt.Sprintf(`^%s\.\d{8}T\d{6}Z(?:\.\d+)?%s\.bak$`, regexp.QuoteMeta(stem), regexp.QuoteMeta(ext))
	return regexp.MustCompile(namePattern)
}

func (manager *Manager) RestoreBackup(id string, backupPath string) (MutationResult, error) {
	if strings.TrimSpace(backupPath) == "" {
		return MutationResult{}, errors.New("backup path is required")
	}
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	cleanBackupPath := filepath.Clean(backupPath)
	backups, err := manager.ListBackups(id)
	if err != nil {
		return MutationResult{}, err
	}
	allowed := false
	for _, backup := range backups {
		if filepath.Clean(backup.Path) == cleanBackupPath {
			allowed = true
			break
		}
	}
	if !allowed {
		return MutationResult{}, errors.New("backup does not belong to this document")
	}

	var records [][]string
	if isXLSXPath(session.trackedPath()) {
		records, _, _, err = xlsx.DecodeFileWithOptions(cleanBackupPath, xlsx.DecodeOptions{
			SheetName:          selectedWorkbookSheetName(session.Document.Metadata),
			SheetIndex:         selectedWorkbookSheetIndex(session.Document.Metadata),
			NumberFormatRegion: selectedWorkbookNumberFormatRegion(session.Document.Metadata),
		})
	} else {
		if err := manager.CheckMaterializationPaths(cleanBackupPath); err != nil {
			return MutationResult{}, err
		}
		records, err = csvcore.ReadAllRecords(cleanBackupPath, session.Document.Metadata)
	}
	if err != nil {
		return MutationResult{}, err
	}
	metadata := session.Document.Metadata
	metadata.Dialect.EstimatedColumns = maxRecordWidth(records)
	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty, Changed: len(records)}, nil
}

type SearchScope string

const (
	SearchView   SearchScope = "view"
	SearchSource SearchScope = "source"
)

func normalizeSearchScope(scope SearchScope) (SearchScope, error) {
	if scope == "" || scope == SearchView {
		return SearchView, nil
	}
	if scope == SearchSource {
		return scope, nil
	}
	return "", errors.New("search scope must be view or source")
}

type FindOptions struct {
	Scope         SearchScope `json:"scope,omitempty"`
	Query         string      `json:"query"`
	Column        *int        `json:"column,omitempty"`
	Cells         []Cell      `json:"cells,omitempty"`
	CaseSensitive bool        `json:"caseSensitive"`
	WholeCell     bool        `json:"wholeCell"`
	Regex         bool        `json:"regex"`
	Limit         int         `json:"limit"`
	Offset        int         `json:"offset"`
}

type Match struct {
	ViewRow *int        `json:"viewRow,omitempty"`
	Row     int         `json:"row"`
	Col     int         `json:"col"`
	Value   string      `json:"value"`
	Range   *TextRange  `json:"range,omitempty"`
	Ranges  []TextRange `json:"ranges,omitempty"`
}

type TextRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type FindResult struct {
	Matches   []Match `json:"matches"`
	Total     int     `json:"total"`
	Offset    int     `json:"offset"`
	Truncated bool    `json:"truncated"`
	Streamed  bool    `json:"streamed,omitempty"`
}

const maxFindTextRanges = 20

func (manager *Manager) Find(id string, options FindOptions) ([]Match, error) {
	result, err := manager.FindDetailed(id, options)
	if err != nil {
		return nil, err
	}
	return result.Matches, nil
}

func (manager *Manager) FindDetailed(id string, options FindOptions) (FindResult, error) {
	return manager.FindDetailedContext(context.Background(), id, options)
}

func (manager *Manager) FindDetailedContext(ctx context.Context, id string, options FindOptions) (FindResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return FindResult{}, err
	}
	scopeKind, err := normalizeSearchScope(options.Scope)
	if err != nil {
		return FindResult{}, err
	}
	options.Scope = scopeKind
	session, ok := manager.snapshot(id)
	if !ok {
		return FindResult{}, errors.New("document not found")
	}
	if options.Query == "" {
		return FindResult{}, nil
	}
	if options.Limit <= 0 {
		options.Limit = 100
	}
	if options.Offset < 0 {
		options.Offset = 0
	}
	if options.Scope == SearchSource {
		// The snapshot is private; source search never clears the accepted view.
		session.ViewActive, session.ViewRows = false, nil
	}
	matcher, err := newMatcher(options)
	if err != nil {
		return FindResult{}, err
	}
	if canStreamFind(session) {
		return findDetailedInStream(ctx, session, options, matcher)
	}

	records, err := recordsForSession(session)
	if err != nil {
		return FindResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FindResult{}, err
	}

	var matches []Match
	total := 0
	scope := cellScope(options.Cells)
	rowCount := len(records)
	if session.ViewActive {
		rowCount = len(session.ViewRows)
	}
	for ordinal := 0; ordinal < rowCount; ordinal++ {
		if err := ctx.Err(); err != nil {
			return FindResult{}, err
		}
		row := ordinal
		if session.ViewActive {
			row = session.ViewRows[ordinal]
		}
		if session.Document.Metadata.Dialect.HasHeader && row == 0 {
			continue
		}
		record := records[row]
		for col, value := range record {
			if options.Column != nil && col != *options.Column {
				continue
			}
			if !cellInScope(scope, row, col) {
				continue
			}
			if matched, textRanges := matcher.ranges(value); matched {
				total++
				if total <= options.Offset {
					continue
				}
				if len(matches) < options.Limit {
					match := newFindMatch(row, col, value, textRanges)
					if session.ViewActive {
						viewRow := ordinal
						match.ViewRow = &viewRow
					}
					matches = append(matches, match)
				}
			}
		}
	}
	return FindResult{Matches: matches, Total: total, Offset: options.Offset, Truncated: total > options.Offset+len(matches)}, nil
}

func canStreamFind(session *Session) bool {
	return sessionFullAccessError(session) == nil && session.EditBaseRecords == nil &&
		!session.ViewActive &&
		len(session.Edits) == 0 &&
		csvcore.CanStreamRecords(session.Document.Metadata)
}

func findDetailedInStream(ctx context.Context, session *Session, options FindOptions, matcher matcher) (FindResult, error) {
	var matches []Match
	total := 0
	scope := cellScope(options.Cells)
	_, err := csvcore.ForEachRecordContext(ctx, session.WorkingPath, session.Document.Metadata, func(row int, record []string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if session.Document.Metadata.Dialect.HasHeader && row == 0 {
			return nil
		}
		for col, value := range record {
			if options.Column != nil && col != *options.Column {
				continue
			}
			if !cellInScope(scope, row, col) {
				continue
			}
			if matched, textRanges := matcher.ranges(value); matched {
				total++
				if total <= options.Offset {
					continue
				}
				if len(matches) < options.Limit {
					matches = append(matches, newFindMatch(row, col, value, textRanges))
				}
			}
		}
		return nil
	})
	if err != nil {
		return FindResult{}, err
	}
	return FindResult{Matches: matches, Total: total, Offset: options.Offset, Truncated: total > options.Offset+len(matches), Streamed: true}, nil
}

func newFindMatch(row int, col int, value string, textRanges []TextRange) Match {
	match := Match{Row: row, Col: col, Value: value, Ranges: textRanges}
	if len(match.Ranges) > 0 {
		match.Range = &match.Ranges[0]
	}
	return match
}

type ReplaceOptions struct {
	FindOptions
	Replacement string `json:"replacement"`
	All         bool   `json:"all"`
	Preview     bool   `json:"preview"`
}

type ReplaceResult struct {
	Changes []Match `json:"changes"`
	Count   int     `json:"count"`
	Dirty   bool    `json:"dirty"`
	Preview bool    `json:"preview"`
}

func (manager *Manager) Replace(id string, options ReplaceOptions) (ReplaceResult, error) {
	scopeKind, err := normalizeSearchScope(options.Scope)
	if err != nil {
		return ReplaceResult{}, err
	}
	options.Scope = scopeKind
	if options.Query == "" {
		return ReplaceResult{}, nil
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return ReplaceResult{}, errors.New("document not found")
	}
	if !options.Preview {
		if err := manager.ensureWritable(id); err != nil {
			return ReplaceResult{}, err
		}
	}
	matcher, err := newMatcher(options.FindOptions)
	if err != nil {
		return ReplaceResult{}, err
	}

	records, err := recordsForSession(session)
	if err != nil {
		return ReplaceResult{}, err
	}

	edits := make(map[Cell]string)
	var changes []Match
	scope := cellScope(options.Cells)
	mapped := options.Scope == SearchView && session.ViewActive
	rowCount := len(records)
	if mapped {
		rowCount = len(session.ViewRows)
	}
	for ordinal := 0; ordinal < rowCount; ordinal++ {
		row := ordinal
		if mapped {
			row = session.ViewRows[ordinal]
		}
		if session.Document.Metadata.Dialect.HasHeader && row == 0 {
			continue
		}
		record := records[row]
		for col, value := range record {
			if options.Column != nil && col != *options.Column {
				continue
			}
			if !cellInScope(scope, row, col) {
				continue
			}
			matched, textRanges := matcher.ranges(value)
			if !matched {
				continue
			}
			replaced := matcher.replace(value, options.Replacement, options.All)
			if replaced == value {
				continue
			}
			edits[Cell{Row: row, Col: col}] = replaced
			change := newFindMatch(row, col, replaced, textRanges)
			if mapped {
				viewRow := ordinal
				change.ViewRow = &viewRow
			}
			changes = append(changes, change)
			if !options.All {
				if options.Preview {
					return ReplaceResult{Changes: changes, Count: len(changes), Dirty: session.Dirty, Preview: true}, nil
				}
				return manager.applyReplaceEdits(id, edits, changes)
			}
		}
	}
	if options.Preview {
		return ReplaceResult{Changes: changes, Count: len(changes), Dirty: session.Dirty, Preview: true}, nil
	}
	return manager.applyReplaceEdits(id, edits, changes)
}

func (manager *Manager) applyReplaceEdits(id string, edits map[Cell]string, changes []Match) (ReplaceResult, error) {
	if len(edits) > 0 {
		if err := manager.pushUndo(id); err != nil {
			return ReplaceResult{}, err
		}
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return ReplaceResult{}, errors.New("document not found")
	}
	for key, value := range edits {
		session.Edits[key] = value
	}
	if len(edits) > 0 {
		session.Dirty = true
	}
	return ReplaceResult{Changes: changes, Count: len(changes), Dirty: session.Dirty}, nil
}

func cellScope(cells []Cell) map[Cell]struct{} {
	if len(cells) == 0 {
		return nil
	}
	scope := make(map[Cell]struct{}, len(cells))
	for _, cell := range cells {
		if cell.Row < 0 || cell.Col < 0 {
			continue
		}
		scope[cell] = struct{}{}
	}
	return scope
}

func cellInScope(scope map[Cell]struct{}, row int, col int) bool {
	if scope == nil {
		return true
	}
	_, ok := scope[Cell{Row: row, Col: col}]
	return ok
}

type FilterOptions struct {
	Query         string `json:"query"`
	Column        *int   `json:"column,omitempty"`
	CaseSensitive bool   `json:"caseSensitive"`
}

type FilterResult struct {
	TotalRows int  `json:"totalRows"`
	Streamed  bool `json:"streamed,omitempty"`
}

type ColumnValue struct {
	Value string `json:"value"`
	Count int    `json:"count"`
	Blank bool   `json:"blank"`
}

type ColumnValuesResult struct {
	Values        []ColumnValue `json:"values"`
	TotalDistinct int           `json:"totalDistinct"`
	Streamed      bool          `json:"streamed,omitempty"`
}

type ValueFilterOptions struct {
	Column        int      `json:"column"`
	Values        []string `json:"values"`
	IncludeBlank  bool     `json:"includeBlank"`
	ExcludeValues bool     `json:"excludeValues"`
}

func (manager *Manager) FilterContains(id string, options FilterOptions) (int, error) {
	result, err := manager.FilterContainsDetailedContext(context.Background(), id, options)
	if err != nil {
		return 0, err
	}
	return result.TotalRows, nil
}

func (manager *Manager) FilterContainsDetailedContext(ctx context.Context, id string, options FilterOptions) (FilterResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	if options.Query == "" {
		count, err := manager.ClearView(id)
		return FilterResult{TotalRows: count}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return FilterResult{}, errors.New("document not found")
	}
	query := options.Query
	if !options.CaseSensitive {
		query = strings.ToLower(query)
	}
	if canStreamContainsFilter(session) {
		return manager.filterContainsInStream(ctx, id, session, options, query)
	}
	records, err := recordsForSession(session)
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}

	viewRows := make([]int, 0)
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	for row := start; row < len(records); row++ {
		if err := ctx.Err(); err != nil {
			return FilterResult{}, err
		}
		record := records[row]
		if filterRecordContains(record, options, query) {
			viewRows = append(viewRows, row)
		}
	}
	return manager.applyFilterViewRows(id, viewRows, false)
}

func canStreamContainsFilter(session *Session) bool {
	return canStreamCleanSession(session)
}

func canStreamCleanSession(session *Session) bool {
	return sessionFullAccessError(session) == nil && session.EditBaseRecords == nil &&
		len(session.Edits) == 0 &&
		csvcore.CanStreamRecords(session.Document.Metadata)
}

func (manager *Manager) filterContainsInStream(ctx context.Context, id string, session *Session, options FilterOptions, query string) (FilterResult, error) {
	viewRows := make([]int, 0)
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	_, err := csvcore.ForEachRecordContext(ctx, session.WorkingPath, session.Document.Metadata, func(row int, record []string) error {
		if row < start {
			return nil
		}
		if filterRecordContains(record, options, query) {
			viewRows = append(viewRows, row)
		}
		return nil
	})
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	return manager.applyFilterViewRows(id, viewRows, true)
}

func filterRecordContains(record []string, options FilterOptions, query string) bool {
	for col, value := range record {
		if options.Column != nil && col != *options.Column {
			continue
		}
		haystack := value
		if !options.CaseSensitive {
			haystack = strings.ToLower(haystack)
		}
		if strings.Contains(haystack, query) {
			return true
		}
	}
	return false
}

func (manager *Manager) applyFilterViewRows(id string, viewRows []int, streamed bool) (FilterResult, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return FilterResult{}, errors.New("document not found")
	}
	current.ViewRows = viewRows
	current.ViewActive = true
	return FilterResult{TotalRows: len(viewRows), Streamed: streamed}, nil
}

func naturalCompare(left string, right string) int {
	leftRunes := []rune(strings.ToLower(width.Narrow.String(left)))
	rightRunes := []rune(strings.ToLower(width.Narrow.String(right)))
	leftIndex := 0
	rightIndex := 0
	for leftIndex < len(leftRunes) && rightIndex < len(rightRunes) {
		leftRune := leftRunes[leftIndex]
		rightRune := rightRunes[rightIndex]
		if isASCIIDigit(leftRune) && isASCIIDigit(rightRune) {
			compare, nextLeft, nextRight := compareNaturalNumberRun(leftRunes, leftIndex, rightRunes, rightIndex)
			if compare != 0 {
				return compare
			}
			leftIndex = nextLeft
			rightIndex = nextRight
			continue
		}
		if leftRune < rightRune {
			return -1
		}
		if leftRune > rightRune {
			return 1
		}
		leftIndex++
		rightIndex++
	}
	if leftIndex < len(leftRunes) {
		return 1
	}
	if rightIndex < len(rightRunes) {
		return -1
	}
	return strings.Compare(left, right)
}

func compareNaturalNumberRun(left []rune, leftStart int, right []rune, rightStart int) (int, int, int) {
	leftEnd := scanASCIIDigits(left, leftStart)
	rightEnd := scanASCIIDigits(right, rightStart)
	leftSignificant := trimLeadingZeroRun(left, leftStart, leftEnd)
	rightSignificant := trimLeadingZeroRun(right, rightStart, rightEnd)
	leftLength := leftEnd - leftSignificant
	rightLength := rightEnd - rightSignificant
	if leftLength != rightLength {
		if leftLength < rightLength {
			return -1, leftEnd, rightEnd
		}
		return 1, leftEnd, rightEnd
	}
	for offset := 0; offset < leftLength; offset++ {
		leftDigit := left[leftSignificant+offset]
		rightDigit := right[rightSignificant+offset]
		if leftDigit < rightDigit {
			return -1, leftEnd, rightEnd
		}
		if leftDigit > rightDigit {
			return 1, leftEnd, rightEnd
		}
	}
	if leftEnd-leftStart != rightEnd-rightStart {
		if leftEnd-leftStart < rightEnd-rightStart {
			return -1, leftEnd, rightEnd
		}
		return 1, leftEnd, rightEnd
	}
	return 0, leftEnd, rightEnd
}

func scanASCIIDigits(value []rune, start int) int {
	index := start
	for index < len(value) && isASCIIDigit(value[index]) {
		index++
	}
	return index
}

func trimLeadingZeroRun(value []rune, start int, end int) int {
	index := start
	for index < end-1 && value[index] == '0' {
		index++
	}
	return index
}

func isASCIIDigit(value rune) bool {
	return value >= '0' && value <= '9'
}

func (manager *Manager) ColumnValues(id string, column int, limit int) ([]ColumnValue, int, error) {
	result, err := manager.ColumnValuesContext(context.Background(), id, column, limit)
	if err != nil {
		return nil, 0, err
	}
	return result.Values, result.TotalDistinct, nil
}

func (manager *Manager) ColumnValuesContext(ctx context.Context, id string, column int, limit int) (ColumnValuesResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if column < 0 {
		return ColumnValuesResult{}, errors.New("column must be non-negative")
	}
	if limit <= 0 {
		limit = 50
	}
	if err := ctx.Err(); err != nil {
		return ColumnValuesResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return ColumnValuesResult{}, errors.New("document not found")
	}
	if canStreamCleanSession(session) {
		return columnValuesInStream(ctx, session, column, limit)
	}
	records, err := recordsForSession(session)
	if err != nil {
		return ColumnValuesResult{}, err
	}
	counts, err := columnValueCountsFromRecords(ctx, records, session.Document.Metadata, column)
	if err != nil {
		return ColumnValuesResult{}, err
	}
	return columnValuesResultFromCounts(counts, limit, false), nil
}

func columnValuesInStream(ctx context.Context, session *Session, column int, limit int) (ColumnValuesResult, error) {
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	counts := make(map[string]int)
	_, err := csvcore.ForEachRecordContext(ctx, session.WorkingPath, session.Document.Metadata, func(row int, record []string) error {
		if row < start {
			return nil
		}
		counts[cellValue(record, column)]++
		return nil
	})
	if err != nil {
		return ColumnValuesResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return ColumnValuesResult{}, err
	}
	return columnValuesResultFromCounts(counts, limit, true), nil
}

func columnValueCountsFromRecords(ctx context.Context, records [][]string, metadata csvcore.FileMetadata, column int) (map[string]int, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	start := 0
	if metadata.Dialect.HasHeader {
		start = 1
	}
	counts := make(map[string]int)
	for row := start; row < len(records); row++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		counts[cellValue(records[row], column)]++
	}
	return counts, nil
}

func columnValuesResultFromCounts(counts map[string]int, limit int, streamed bool) ColumnValuesResult {
	values := make([]ColumnValue, 0, len(counts))
	for value, count := range counts {
		values = append(values, ColumnValue{Value: value, Count: count, Blank: value == ""})
	}
	sort.SliceStable(values, func(i, j int) bool {
		if values[i].Blank != values[j].Blank {
			return !values[i].Blank
		}
		return naturalCompare(values[i].Value, values[j].Value) < 0
	})
	totalDistinct := len(values)
	if len(values) > limit {
		values = values[:limit]
	}
	return ColumnValuesResult{Values: values, TotalDistinct: totalDistinct, Streamed: streamed}
}

func (manager *Manager) FilterValues(id string, options ValueFilterOptions) (int, error) {
	result, err := manager.FilterValuesDetailedContext(context.Background(), id, options)
	if err != nil {
		return 0, err
	}
	return result.TotalRows, nil
}

func (manager *Manager) FilterValuesDetailedContext(ctx context.Context, id string, options ValueFilterOptions) (FilterResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if options.Column < 0 {
		return FilterResult{}, errors.New("column must be non-negative")
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return FilterResult{}, errors.New("document not found")
	}
	selected, includeBlank := selectedValueFilterSet(options)
	if canStreamCleanSession(session) {
		return manager.filterValuesInStream(ctx, id, session, options.Column, selected, includeBlank, options.ExcludeValues)
	}
	records, err := recordsForSession(session)
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	viewRows := make([]int, 0)
	for row := start; row < len(records); row++ {
		if err := ctx.Err(); err != nil {
			return FilterResult{}, err
		}
		value := cellValue(records[row], options.Column)
		if valueFilterMatches(value, selected, includeBlank) != options.ExcludeValues {
			viewRows = append(viewRows, row)
		}
	}
	return manager.applyFilterViewRows(id, viewRows, false)
}

func selectedValueFilterSet(options ValueFilterOptions) (map[string]bool, bool) {
	selected := make(map[string]bool, len(options.Values))
	includeBlank := options.IncludeBlank
	for _, value := range options.Values {
		if value == "" {
			includeBlank = true
			continue
		}
		selected[value] = true
	}
	return selected, includeBlank
}

func (manager *Manager) filterValuesInStream(ctx context.Context, id string, session *Session, column int, selected map[string]bool, includeBlank, exclude bool) (FilterResult, error) {
	viewRows := make([]int, 0)
	start := 0
	if session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	_, err := csvcore.ForEachRecordContext(ctx, session.WorkingPath, session.Document.Metadata, func(row int, record []string) error {
		if row < start {
			return nil
		}
		if valueFilterMatches(cellValue(record, column), selected, includeBlank) != exclude {
			viewRows = append(viewRows, row)
		}
		return nil
	})
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	return manager.applyFilterViewRows(id, viewRows, true)
}

func valueFilterMatches(value string, selected map[string]bool, includeBlank bool) bool {
	return (value == "" && includeBlank) || selected[value]
}

func (manager *Manager) FilterSQL(id string, expression string) (int, error) {
	result, err := manager.FilterSQLDetailedContext(context.Background(), id, expression)
	if err != nil {
		return 0, err
	}
	return result.TotalRows, nil
}

func (manager *Manager) FilterSQLDetailedContext(ctx context.Context, id string, expression string) (FilterResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	if strings.TrimSpace(expression) == "" {
		count, err := manager.ClearView(id)
		return FilterResult{TotalRows: count}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return FilterResult{}, errors.New("document not found")
	}
	if canStreamCleanSession(session) {
		return manager.filterSQLInStream(ctx, id, session, expression)
	}
	records, err := recordsForSession(session)
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}

	start := 0
	headers := []string(nil)
	if session.Document.Metadata.Dialect.HasHeader && len(records) > 0 {
		start = 1
		headers = records[0]
	}
	program, err := sqlexpr.Compile(stripWhere(expression), headers)
	if err != nil {
		return FilterResult{}, err
	}

	viewRows := make([]int, 0)
	for row := start; row < len(records); row++ {
		if err := ctx.Err(); err != nil {
			return FilterResult{}, err
		}
		matched, err := program.Eval(records[row])
		if err != nil {
			return FilterResult{}, fmt.Errorf("row %d: %w", row+1, err)
		}
		if matched {
			viewRows = append(viewRows, row)
		}
	}
	return manager.applyFilterViewRows(id, viewRows, false)
}

func (manager *Manager) filterSQLInStream(ctx context.Context, id string, session *Session, expression string) (FilterResult, error) {
	viewRows := make([]int, 0)
	source := stripWhere(expression)
	var program *sqlexpr.Program
	if !session.Document.Metadata.Dialect.HasHeader {
		compiled, err := sqlexpr.Compile(source, nil)
		if err != nil {
			return FilterResult{}, err
		}
		program = compiled
	}
	_, err := csvcore.ForEachRecordContext(ctx, session.WorkingPath, session.Document.Metadata, func(row int, record []string) error {
		if row == 0 && session.Document.Metadata.Dialect.HasHeader {
			compiled, err := sqlexpr.Compile(source, record)
			if err != nil {
				return err
			}
			program = compiled
			return nil
		}
		if program == nil {
			compiled, err := sqlexpr.Compile(source, nil)
			if err != nil {
				return err
			}
			program = compiled
		}
		matched, err := program.Eval(record)
		if err != nil {
			return fmt.Errorf("row %d: %w", row+1, err)
		}
		if matched {
			viewRows = append(viewRows, row)
		}
		return nil
	})
	if err != nil {
		return FilterResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return FilterResult{}, err
	}
	return manager.applyFilterViewRows(id, viewRows, true)
}

type SortOptions struct {
	Column     int       `json:"column"`
	Descending bool      `json:"descending"`
	Numeric    bool      `json:"numeric"`
	Mode       SortMode  `json:"mode,omitempty"`
	HasHeader  bool      `json:"hasHeader"`
	Keys       []SortKey `json:"keys"`
	Stable     *bool     `json:"stable,omitempty"`
}

type SortMode string

const (
	SortAuto   SortMode = "auto"
	SortText   SortMode = "text"
	SortNumber SortMode = "number"
	SortDate   SortMode = "date"
	SortLength SortMode = "length"
)

type SortKey struct {
	Column     int      `json:"column"`
	Descending bool     `json:"descending"`
	Numeric    bool     `json:"numeric"`
	Mode       SortMode `json:"mode,omitempty"`
}

func (manager *Manager) Sort(id string, options SortOptions) (int, error) {
	keys, err := normalizeSortKeys(options)
	if err != nil {
		return 0, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return 0, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return 0, err
	}

	start := 0
	if options.HasHeader || session.Document.Metadata.Dialect.HasHeader {
		start = 1
	}
	var viewRows []int
	if session.ViewActive {
		viewRows = append([]int(nil), session.ViewRows...)
	} else {
		viewRows = make([]int, 0, max(0, len(records)-start))
		for row := start; row < len(records); row++ {
			viewRows = append(viewRows, row)
		}
	}
	// Project once using the same exact, direction-aware keys as the disk engine.
	keyStorage := make([][]byte, len(viewRows)*len(keys))
	keyedRows := make([]struct {
		source int
		keys   [][]byte
	}, len(viewRows))
	for index, row := range viewRows {
		keyedRows[index].source = row
		keyedRows[index].keys = keyStorage[index*len(keys) : (index+1)*len(keys)]
		for k, key := range keys {
			keyedRows[index].keys[k] = queryview.Key(cellValue(records[row], key.Column), queryview.Mode(key.Mode), key.Descending)
		}
	}
	less := func(i, j int) bool {
		for k := range keys {
			if order := bytes.Compare(keyedRows[i].keys[k], keyedRows[j].keys[k]); order != 0 {
				return order < 0
			}
		}
		return false
	}
	if sortStable(options.Stable) {
		sort.SliceStable(keyedRows, less)
	} else {
		sort.Slice(keyedRows, less)
	}
	for index, row := range keyedRows {
		viewRows[index] = row.source
	}

	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return 0, errors.New("document not found")
	}
	current.ViewRows = viewRows
	current.ViewActive = true
	return len(viewRows), nil
}

func sortStable(stable *bool) bool {
	return stable == nil || *stable
}

func normalizeSortKeys(options SortOptions) ([]SortKey, error) {
	keys := options.Keys
	if len(keys) == 0 {
		keys = []SortKey{{
			Column:     options.Column,
			Descending: options.Descending,
			Numeric:    options.Numeric,
			Mode:       options.Mode,
		}}
	}
	return normalizeSortKeyList(keys)
}

func normalizeSortKeyList(input []SortKey) ([]SortKey, error) {
	if len(input) == 0 || len(input) > 64 {
		return nil, errors.New("sort requires 1 to 64 keys")
	}
	keys := append([]SortKey(nil), input...)
	for index, key := range keys {
		if key.Column < 0 {
			return nil, errors.New("column must be non-negative")
		}
		switch key.Mode {
		case "", SortAuto, SortText, SortNumber, SortDate, SortLength:
			keys[index].Mode = normalizeSortMode(key.Mode, key.Numeric)
		default:
			return nil, fmt.Errorf("unsupported sort mode %q", key.Mode)
		}
	}
	return keys, nil
}

func normalizeSortMode(mode SortMode, numeric bool) SortMode {
	if mode == "" {
		if numeric {
			return SortNumber
		}
		return SortAuto
	}
	switch mode {
	case SortAuto, SortText, SortNumber, SortDate, SortLength:
		return mode
	default:
		return SortAuto
	}
}

func textTransformFunc(mode TextTransformMode) (func(string) string, error) {
	switch mode {
	case TransformTrim:
		return strings.TrimSpace, nil
	case TransformUpper:
		return strings.ToUpper, nil
	case TransformLower:
		return strings.ToLower, nil
	case TransformSnake:
		return snakeCase, nil
	case TransformKebab:
		return kebabCase, nil
	case TransformCamel:
		return camelCase, nil
	case TransformPascal:
		return pascalCase, nil
	case TransformTitle:
		return titleCase, nil
	case TransformWide:
		return width.Widen.String, nil
	case TransformNarrow:
		return width.Narrow.String, nil
	case TransformNFC:
		return norm.NFC.String, nil
	case TransformNFD:
		return norm.NFD.String, nil
	case TransformNFKC:
		return norm.NFKC.String, nil
	case TransformNFKD:
		return norm.NFKD.String, nil
	default:
		return nil, fmt.Errorf("unsupported text transform %q", mode)
	}
}

func snakeCase(value string) string {
	return strings.Join(lowerNamingWords(value), "_")
}

func kebabCase(value string) string {
	return strings.Join(lowerNamingWords(value), "-")
}

func camelCase(value string) string {
	words := lowerNamingWords(value)
	if len(words) == 0 {
		return ""
	}
	var builder strings.Builder
	builder.WriteString(words[0])
	for _, word := range words[1:] {
		builder.WriteString(upperFirst(word))
	}
	return builder.String()
}

func pascalCase(value string) string {
	words := lowerNamingWords(value)
	if len(words) == 0 {
		return ""
	}
	var builder strings.Builder
	for _, word := range words {
		builder.WriteString(upperFirst(word))
	}
	return builder.String()
}

func titleCase(value string) string {
	words := lowerNamingWords(value)
	if len(words) == 0 {
		return ""
	}
	for index, word := range words {
		words[index] = upperFirst(word)
	}
	return strings.Join(words, " ")
}

func lowerNamingWords(value string) []string {
	words := splitNamingWords(value)
	for index, word := range words {
		words[index] = strings.ToLower(word)
	}
	return words
}

func splitNamingWords(value string) []string {
	runes := []rune(value)
	words := make([]string, 0, 4)
	current := make([]rune, 0, len(runes))
	flush := func() {
		if len(current) == 0 {
			return
		}
		words = append(words, string(current))
		current = current[:0]
	}

	for index, currentRune := range runes {
		if !unicode.IsLetter(currentRune) && !unicode.IsDigit(currentRune) {
			flush()
			continue
		}
		if len(current) > 0 {
			var next rune
			hasNext := false
			if index+1 < len(runes) {
				next = runes[index+1]
				hasNext = true
			}
			if startsNamingWord(current, currentRune, next, hasNext) {
				flush()
			}
		}
		current = append(current, currentRune)
	}
	flush()
	return words
}

func startsNamingWord(current []rune, next rune, afterNext rune, hasAfterNext bool) bool {
	previous := current[len(current)-1]
	if unicode.IsDigit(previous) && unicode.IsLetter(next) {
		return true
	}
	if unicode.IsLetter(previous) && unicode.IsDigit(next) {
		return true
	}
	if (unicode.IsLower(previous) || unicode.IsDigit(previous)) && unicode.IsUpper(next) {
		return true
	}
	return len(current) > 1 &&
		unicode.IsUpper(previous) &&
		unicode.IsUpper(next) &&
		hasAfterNext &&
		unicode.IsLower(afterNext)
}

func upperFirst(value string) string {
	runes := []rune(value)
	if len(runes) == 0 {
		return ""
	}
	runes[0] = unicode.ToUpper(runes[0])
	return string(runes)
}

func (manager *Manager) ClearView(id string) (int, error) {
	if err := manager.CheckFullDocumentAccess(id); err != nil {
		return 0, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return 0, errors.New("document not found")
	}
	session.ViewRows = nil
	session.ViewActive = false
	return session.Document.RowIndex.Rows, nil
}

func (manager *Manager) SetReadOnly(id string, readOnly bool) (*Session, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return nil, errors.New("document not found")
	}
	if session.LargeRead != nil && !readOnly {
		return nil, ErrLargeReadOnly
	}
	if !readOnly {
		if err := sessionFullAccessError(session); err != nil {
			return nil, err
		}
	}
	session.ReadOnly = readOnly
	return cloneSession(session), nil
}

func (manager *Manager) FileStatus(id string) (FileStatus, error) {
	session, ok := manager.snapshot(id)
	if !ok {
		return FileStatus{}, errors.New("document not found")
	}
	largeStale := false
	if session.LargeRead != nil {
		indexStatus, err := manager.IndexStatus(id)
		if err != nil {
			return FileStatus{}, err
		}
		largeStale = indexStatus.State == "stale"
	}
	status := FileStatus{
		Path:                 session.trackedPath(),
		Dirty:                session.Dirty,
		ReadOnly:             session.ReadOnly,
		SourceKind:           session.SourceKind,
		LastKnownSizeBytes:   session.LastKnownSizeBytes,
		LastKnownModTimeNano: session.LastKnownModTimeUnixNano,
	}
	if status.Path == "" {
		return status, nil
	}
	info, err := os.Stat(status.Path)
	if err != nil {
		if os.IsNotExist(err) {
			status.Missing = true
			status.ChangedExternally = true
			return status, nil
		}
		return FileStatus{}, err
	}
	status.SizeBytes = info.Size()
	status.ModTimeUnixNano = info.ModTime().UnixNano()
	status.ChangedExternally =
		largeStale || status.SizeBytes != session.LastKnownSizeBytes ||
			status.ModTimeUnixNano != session.LastKnownModTimeUnixNano
	return status, nil
}

func (manager *Manager) Refresh(id string, discardDirty bool) (*Session, error) {
	return manager.refreshContext(context.Background(), id, discardDirty, nil)
}

func (manager *Manager) refreshContext(ctx context.Context, id string, discardDirty bool, region *string) (*Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return nil, errors.New("document not found")
	}
	if session.LargeRead != nil {
		return nil, errors.New("large-file sessions require explicit index retry or reopen")
	}
	if err := sessionFullAccessError(session); err != nil {
		return nil, err
	}
	if session.Dirty && !discardDirty {
		return nil, errors.New("document has unsaved edits")
	}
	if region != nil && session.Document.Metadata.Workbook == nil {
		return nil, errors.New("workbook session required")
	}
	path := session.trackedPath()
	if session.Document.Metadata.Workbook != nil {
		path = session.Document.Metadata.Path
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		info, err := file.Stat()
		if err != nil {
			_ = file.Close()
			return nil, err
		}
		stream, err := xlsx.RequiresStreaming(file, info.Size(), LargeFileThreshold)
		_ = file.Close()
		if err != nil {
			return nil, err
		}
		if stream {
			return nil, errors.New("workbook changed size; reopen the file")
		}
	}
	if path == "" {
		return nil, errors.New("document has no file path")
	}
	delimiter := session.Document.Metadata.Dialect.Delimiter
	delimiterName := session.Document.Metadata.Dialect.DelimiterName
	hasHeader := session.Document.Metadata.Dialect.HasHeader
	headerColumns := session.Document.Metadata.Dialect.HeaderColumns
	options := csvcore.OpenOptions{
		PreviewRows:        max(160, len(session.Document.Preview)),
		IndexRows:          -1,
		Delimiter:          &delimiter,
		DelimiterName:      delimiterName,
		HasHeader:          &hasHeader,
		HeaderColumns:      &headerColumns,
		Encoding:           &session.Document.Metadata.Encoding,
		SheetName:          selectedWorkbookSheetName(session.Document.Metadata),
		SheetIndex:         selectedWorkbookSheetIndex(session.Document.Metadata),
		NumberFormatRegion: selectedWorkbookNumberFormatRegion(session.Document.Metadata),
	}
	if region != nil {
		options.NumberFormatRegion = *region
	}
	refreshed, refreshedWorkingPath, ownsWorkingPath, err := openDocumentForPath(path, options)
	if err != nil {
		return nil, err
	}
	admitted := false
	defer func() {
		if ownsWorkingPath && !admitted {
			_ = os.Remove(refreshedWorkingPath)
		}
	}()

	manager.mu.Lock()
	defer manager.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	current, ok := manager.sessions[id]
	if !ok {
		return nil, errors.New("document not found")
	}
	if region != nil && (current.Dirty || current.WorkingPath != session.WorkingPath ||
		!reflect.DeepEqual(current.Document.Metadata, session.Document.Metadata)) {
		return nil, errors.New("document changed while reopening workbook")
	}
	if err := current.releaseWorkingCopy(refreshedWorkingPath); err != nil {
		return nil, err
	}
	admitted = true
	current.WorkingPath = refreshedWorkingPath
	if ownsWorkingPath {
		current.ownedWorkingPath = refreshedWorkingPath
	}
	current.Document = refreshed
	current.Edits = make(map[Cell]string)
	current.EditBaseRecords = nil
	current.ViewRows = nil
	current.ViewActive = false
	removeHistorySnapshots(current.UndoStack)
	removeHistorySnapshots(current.RedoStack)
	current.UndoStack = nil
	current.RedoStack = nil
	current.Dirty = false
	current.recordKnownFileState()
	return cloneSession(current), nil
}

func (manager *Manager) mutateRecords(id string, mutate func(records [][]string) ([][]string, error)) (MutationResult, error) {
	if err := manager.ensureWritable(id); err != nil {
		return MutationResult{}, err
	}
	session, ok := manager.snapshot(id)
	if !ok {
		return MutationResult{}, errors.New("document not found")
	}
	records, err := recordsForSession(session)
	if err != nil {
		return MutationResult{}, err
	}
	records = cloneRecords(records)

	if err := manager.pushUndo(id); err != nil {
		return MutationResult{}, err
	}
	records, err = mutate(records)
	if err != nil {
		return MutationResult{}, err
	}
	updated, err := manager.materializeRecords(id, records, session.Document.Metadata, true)
	if err != nil {
		return MutationResult{}, err
	}
	return MutationResult{Session: updated, TotalRows: updated.Document.RowIndex.Rows, Dirty: updated.Dirty}, nil
}

func (manager *Manager) pushUndo(id string) error {
	session, ok := manager.snapshot(id)
	if !ok {
		return errors.New("document not found")
	}
	snapshot, err := snapshotFromSession(session)
	if err != nil {
		return err
	}
	return manager.pushUndoSnapshot(id, snapshot)
}

func (manager *Manager) pushUndoSnapshot(id string, snapshot historySnapshot) error {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	current, ok := manager.sessions[id]
	if !ok {
		return errors.New("document not found")
	}
	current.UndoStack = append(current.UndoStack, snapshot)
	if len(current.UndoStack) > 100 {
		removeHistorySnapshots(current.UndoStack[:len(current.UndoStack)-100])
		current.UndoStack = current.UndoStack[len(current.UndoStack)-100:]
	}
	removeHistorySnapshots(current.RedoStack)
	current.RedoStack = nil
	return nil
}

func snapshotFromSession(session *Session) (historySnapshot, error) {
	records, err := recordsForSession(session)
	if err != nil {
		return historySnapshot{}, err
	}
	return historySnapshot{
		Records:    cloneRecords(records),
		Metadata:   session.Document.Metadata,
		Dirty:      session.Dirty,
		ViewRows:   append([]int(nil), session.ViewRows...),
		ViewActive: session.ViewActive,
	}, nil
}

func snapshotWorkingFile(session *Session) (historySnapshot, error) {
	temp, err := os.CreateTemp("", "opencsv-history-*.csv")
	if err != nil {
		return historySnapshot{}, err
	}
	tempPath := temp.Name()
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempPath)
		return historySnapshot{}, err
	}
	if err := copyFile(session.WorkingPath, tempPath); err != nil {
		_ = os.Remove(tempPath)
		return historySnapshot{}, err
	}
	return historySnapshot{
		WorkingPath: tempPath,
		Metadata:    session.Document.Metadata,
		Dirty:       session.Dirty,
		ViewRows:    append([]int(nil), session.ViewRows...),
		ViewActive:  session.ViewActive,
	}, nil
}

func (manager *Manager) applySnapshot(id string, snapshot historySnapshot, adjustHistory func(session *Session)) (*Session, error) {
	var updated *Session
	var err error
	if snapshot.WorkingPath != "" {
		refreshed, openErr := openMaterializedDocument(snapshot.WorkingPath, snapshot.Metadata, 1000)
		if openErr != nil {
			return nil, openErr
		}
		updated, err = manager.setMaterializedDocument(id, snapshot.WorkingPath, refreshed, snapshot.Dirty)
	} else {
		updated, err = manager.materializeRecords(id, cloneRecords(snapshot.Records), snapshot.Metadata, snapshot.Dirty)
	}
	if err != nil {
		return nil, err
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return nil, errors.New("document not found")
	}
	session.ViewRows = append([]int(nil), snapshot.ViewRows...)
	session.ViewActive = snapshot.ViewActive
	if adjustHistory != nil {
		adjustHistory(session)
	}
	updated = cloneSession(session)
	return updated, nil
}

func copyFile(sourcePath string, targetPath string) error {
	source, err := os.Open(sourcePath)
	if err != nil {
		return err
	}
	defer source.Close()

	target, err := os.OpenFile(targetPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer target.Close()

	_, err = io.Copy(target, source)
	return err
}

func removeHistorySnapshots(snapshots []historySnapshot) {
	for _, snapshot := range snapshots {
		if snapshot.WorkingPath != "" {
			_ = os.Remove(snapshot.WorkingPath)
		}
	}
}

func (manager *Manager) materializeRecords(id string, records [][]string, metadata csvcore.FileMetadata, dirty bool) (*Session, error) {
	temp, err := os.CreateTemp("", "opencsv-work-*.csv")
	if err != nil {
		return nil, err
	}
	tempPath := temp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tempPath)
		}
	}()
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempPath)
		return nil, err
	}
	if err := os.Remove(tempPath); err != nil {
		return nil, err
	}
	if _, err := csvcore.SaveRecords(tempPath, metadata, records, csvcore.SaveOptions{}); err != nil {
		return nil, err
	}
	refreshed, err := openMaterializedDocument(tempPath, metadata, max(160, min(len(records), 1000)))
	if err != nil {
		return nil, err
	}
	updated, err := manager.setMaterializedDocument(id, tempPath, refreshed, dirty)
	committed = err == nil
	return updated, err
}

func openMaterializedDocument(path string, metadata csvcore.FileMetadata, previewRows int) (csvcore.Document, error) {
	delimiter := metadata.Dialect.Delimiter
	delimiterName := metadata.Dialect.DelimiterName
	hasHeader := metadata.Dialect.HasHeader
	headerColumns := metadata.Dialect.HeaderColumns
	document, err := csvcore.OpenDocument(path, csvcore.OpenOptions{
		PreviewRows:   previewRows,
		IndexRows:     -1,
		Delimiter:     &delimiter,
		DelimiterName: delimiterName,
		HasHeader:     &hasHeader,
		HeaderColumns: &headerColumns,
		Encoding:      &metadata.Encoding,
		QuoteChar:     &metadata.Dialect.QuoteChar,
		QuoteMode:     metadata.Dialect.QuoteMode,
		QuoteEscape:   metadata.Dialect.QuoteEscape,
	})
	if err == nil && metadata.Workbook != nil {
		// CSV is only the working representation; keep the workbook save target.
		workbook := *metadata.Workbook
		workbook.Sheets = append([]csvcore.WorkbookSheetInfo(nil), workbook.Sheets...)
		workbook.MergedSheets = append([]csvcore.WorkbookSheetInfo(nil), workbook.MergedSheets...)
		workbook.MatchingSheets = append([]csvcore.WorkbookSheetInfo(nil), workbook.MatchingSheets...)
		document.Metadata.Workbook = &workbook
		document.Metadata.Path = metadata.Path
		document.Metadata.SizeBytes = metadata.SizeBytes
	}
	return document, err
}

func (manager *Manager) setMaterializedDocument(id string, workingPath string, document csvcore.Document, dirty bool) (*Session, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return nil, errors.New("document not found")
	}
	if err := session.releaseWorkingCopy(workingPath); err != nil {
		return nil, err
	}
	session.WorkingPath = workingPath
	session.ownedWorkingPath = workingPath
	session.Document = document
	session.Edits = make(map[Cell]string)
	session.EditBaseRecords = nil
	session.ViewRows = nil
	session.ViewActive = false
	session.Dirty = dirty
	return cloneSession(session), nil
}

func (manager *Manager) snapshot(id string) (*Session, bool) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return nil, false
	}
	return cloneSession(session), true
}

func (manager *Manager) Snapshot(id string) (*Session, bool) {
	return manager.snapshot(id)
}

func (manager *Manager) Close(id string, force bool) (*Session, error) {
	manager.mu.Lock()
	largeSession := manager.sessions[id]
	if largeSession != nil && largeSession.large != nil {
		large := largeSession.large
		manager.mu.Unlock()
		return manager.closeLarge(id, large)
	}
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return nil, errors.New("document not found")
	}
	if session.Dirty && !force {
		return nil, errors.New("document has unsaved changes")
	}
	if err := session.releaseWorkingCopy(""); err != nil {
		return nil, err
	}
	delete(manager.sessions, id)
	removeHistorySnapshots(session.UndoStack)
	removeHistorySnapshots(session.RedoStack)
	return cloneSession(session), nil
}

// Only paths handed over by import/materialization/history are owned. A filename
// or a difference from OriginalPath is not sufficient evidence of ownership.
func (session *Session) releaseWorkingCopy(keepPath string) error {
	path := session.ownedWorkingPath
	if path != "" && !sameFilePath(path, keepPath) && !sameFilePath(path, session.OriginalPath) {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	session.ownedWorkingPath = ""
	return nil
}

func (manager *Manager) ensureWritable(id string) error {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	session, ok := manager.sessions[id]
	if !ok {
		return errors.New("document not found")
	}
	if err := sessionFullAccessError(session); err != nil {
		return err
	}
	if session.ReadOnly {
		return errors.New("document is read-only")
	}
	return nil
}

func (session *Session) trackedPath() string {
	if session.SourceKind == SourceFile && session.OriginalPath != "" {
		return session.OriginalPath
	}
	return session.WorkingPath
}

func (session *Session) recordKnownFileState() {
	path := session.trackedPath()
	session.LastKnownPath = path
	session.LastKnownSizeBytes = 0
	session.LastKnownModTimeUnixNano = 0
	if path == "" {
		return
	}
	info, err := os.Stat(path)
	if err != nil {
		return
	}
	session.LastKnownSizeBytes = info.Size()
	session.LastKnownModTimeUnixNano = info.ModTime().UnixNano()
}

func (session *Session) outputPathChangedExternally(outputPath string) bool {
	if outputPath == "" || session.LastKnownPath == "" {
		return false
	}
	if !sameFilePath(outputPath, session.LastKnownPath) {
		return false
	}
	info, err := os.Stat(outputPath)
	if err != nil {
		return os.IsNotExist(err)
	}
	return info.Size() != session.LastKnownSizeBytes || info.ModTime().UnixNano() != session.LastKnownModTimeUnixNano
}

func sameFilePath(left string, right string) bool {
	leftAbs, leftErr := filepath.Abs(left)
	rightAbs, rightErr := filepath.Abs(right)
	if leftErr == nil {
		left = leftAbs
	}
	if rightErr == nil {
		right = rightAbs
	}
	return filepath.Clean(left) == filepath.Clean(right)
}

func cloneSession(session *Session) *Session {
	copy := *session
	if session.LargeRead != nil {
		status := *session.LargeRead
		copy.LargeRead = &status
		copy.Document.RowIndex.Offsets = nil
		view := currentLargeViewLocked(session)
		copy.LargeView = &view
	}
	copy.Edits = make(map[Cell]string, len(session.Edits))
	for key, value := range session.Edits {
		copy.Edits[key] = value
	}
	copy.EditBaseRecords = session.EditBaseRecords
	copy.ViewRows = append([]int(nil), session.ViewRows...)
	copy.UndoStack = cloneHistory(session.UndoStack)
	copy.RedoStack = cloneHistory(session.RedoStack)
	return &copy
}

func recordsForSession(session *Session) ([][]string, error) {
	if err := sessionFullAccessError(session); err != nil {
		return nil, err
	}
	if session.EditBaseRecords != nil {
		records := cloneRecords(session.EditBaseRecords)
		applyEdits(records, 0, session.Edits)
		return records, nil
	}
	records, err := csvcore.ReadAllRecords(session.WorkingPath, session.Document.Metadata)
	if err != nil {
		return nil, err
	}
	applyEdits(records, 0, session.Edits)
	return records, nil
}

func cloneHistory(input []historySnapshot) []historySnapshot {
	if len(input) == 0 {
		return nil
	}
	output := make([]historySnapshot, len(input))
	for i, snapshot := range input {
		output[i] = historySnapshot{
			Records:     cloneRecords(snapshot.Records),
			WorkingPath: snapshot.WorkingPath,
			Metadata:    snapshot.Metadata,
			Dirty:       snapshot.Dirty,
			ViewRows:    append([]int(nil), snapshot.ViewRows...),
			ViewActive:  snapshot.ViewActive,
		}
	}
	return output
}

func cloneRecords(records [][]string) [][]string {
	if records == nil {
		return nil
	}
	output := make([][]string, len(records))
	for i, record := range records {
		output[i] = append([]string(nil), record...)
	}
	return output
}

func transposeRecords(records [][]string, width int) [][]string {
	if len(records) == 0 || width == 0 {
		return nil
	}
	output := make([][]string, width)
	for col := 0; col < width; col++ {
		output[col] = make([]string, len(records))
		for row := range records {
			if col < len(records[row]) {
				output[col][row] = records[row][col]
			}
		}
	}
	return output
}

func moveRecord(records [][]string, from int, to int) [][]string {
	record := records[from]
	if from < to {
		copy(records[from:to], records[from+1:to+1])
	} else {
		copy(records[to+1:from+1], records[to:from])
	}
	records[to] = record
	return records
}

func insertRecords(records [][]string, index int, inserted [][]string) [][]string {
	if len(inserted) == 0 {
		return records
	}
	if index < 0 {
		index = 0
	}
	if index > len(records) {
		index = len(records)
	}
	output := make([][]string, 0, len(records)+len(inserted))
	output = append(output, records[:index]...)
	output = append(output, inserted...)
	output = append(output, records[index:]...)
	return output
}

func moveColumnRecords(records [][]string, from int, to int, width int) [][]string {
	order := make([]int, width)
	for i := range order {
		order[i] = i
	}
	moved := order[from]
	if from < to {
		copy(order[from:to], order[from+1:to+1])
	} else {
		copy(order[to+1:from+1], order[to:from])
	}
	order[to] = moved

	output := make([][]string, len(records))
	for row, record := range records {
		padded := append([]string(nil), record...)
		ensureRecordWidth(&padded, width)
		next := make([]string, width)
		for col, sourceCol := range order {
			next[col] = padded[sourceCol]
		}
		output[row] = next
	}
	return output
}

func insertRecordValues(record []string, index int, inserted []string) []string {
	if len(inserted) == 0 {
		return record
	}
	if index < 0 {
		index = 0
	}
	if index > len(record) {
		index = len(record)
	}
	output := make([]string, 0, len(record)+len(inserted))
	output = append(output, record[:index]...)
	output = append(output, inserted...)
	output = append(output, record[index:]...)
	return output
}

func uniqueIndexesInOrder(indexes []int) []int {
	seen := make(map[int]bool, len(indexes))
	output := make([]int, 0, len(indexes))
	for _, index := range indexes {
		if seen[index] {
			continue
		}
		seen[index] = true
		output = append(output, index)
	}
	return output
}

func indexSet(indexes []int) map[int]bool {
	set := make(map[int]bool, len(indexes))
	for _, index := range indexes {
		set[index] = true
	}
	return set
}

func countIndexesBefore(indexes []int, target int) int {
	count := 0
	for _, index := range indexes {
		if index < target {
			count++
		}
	}
	return count
}

func visibleRowCount(session *Session, recordCount int, dataStart int) int {
	if session.ViewActive {
		return len(session.ViewRows)
	}
	return max(0, recordCount-dataStart)
}

func joinRecords(records [][]string, cells []Cell, separator string, direction string) int {
	if direction == "vertical" {
		return joinRecordsVertical(records, cells, separator)
	}
	return joinRecordsHorizontal(records, cells, separator)
}

func joinRecordsHorizontal(records [][]string, cells []Cell, separator string) int {
	grouped := make(map[int][]int)
	seen := make(map[Cell]bool, len(cells))
	for _, cell := range cells {
		if cell.Row < 0 || cell.Row >= len(records) || seen[cell] {
			continue
		}
		seen[cell] = true
		grouped[cell.Row] = append(grouped[cell.Row], cell.Col)
	}
	changed := 0
	for row, cols := range grouped {
		sort.Ints(cols)
		if len(cols) < 2 {
			continue
		}
		ensureRecordWidth(&records[row], cols[len(cols)-1]+1)
		values := make([]string, len(cols))
		for index, col := range cols {
			values[index] = records[row][col]
		}
		joined := strings.Join(values, separator)
		if records[row][cols[0]] != joined {
			records[row][cols[0]] = joined
			changed++
		}
		for _, col := range cols[1:] {
			if records[row][col] != "" {
				records[row][col] = ""
				changed++
			}
		}
	}
	return changed
}

func joinRecordsVertical(records [][]string, cells []Cell, separator string) int {
	grouped := make(map[int][]int)
	seen := make(map[Cell]bool, len(cells))
	for _, cell := range cells {
		if cell.Row < 0 || cell.Row >= len(records) || seen[cell] {
			continue
		}
		seen[cell] = true
		grouped[cell.Col] = append(grouped[cell.Col], cell.Row)
	}
	changed := 0
	for col, rows := range grouped {
		sort.Ints(rows)
		if len(rows) < 2 {
			continue
		}
		values := make([]string, len(rows))
		for index, row := range rows {
			values[index] = cellValue(records[row], col)
		}
		joined := strings.Join(values, separator)
		ensureRecordWidth(&records[rows[0]], col+1)
		if records[rows[0]][col] != joined {
			records[rows[0]][col] = joined
			changed++
		}
		for _, row := range rows[1:] {
			ensureRecordWidth(&records[row], col+1)
			if records[row][col] != "" {
				records[row][col] = ""
				changed++
			}
		}
	}
	return changed
}

type splitOperation struct {
	row   int
	col   int
	parts []string
}

type splitConflict struct {
	row   int
	col   int
	value string
}

type splitConflictError struct {
	conflicts []splitConflict
}

func (err splitConflictError) Error() string {
	if len(err.conflicts) == 0 {
		return "split would overwrite existing cells"
	}
	first := err.conflicts[0]
	suffix := ""
	if len(err.conflicts) > 1 {
		suffix = fmt.Sprintf(" and %d more", len(err.conflicts)-1)
	}
	return fmt.Sprintf("split would overwrite row %d, column %d (%q)%s; clear targets or set allowOverwrite", first.row+1, first.col+1, first.value, suffix)
}

func splitRecords(records *[][]string, cells []Cell, separator string, direction string, options SplitOptions) (int, error) {
	if direction == "vertical" {
		return splitRecordsVertical(records, cells, separator, options)
	}
	return splitRecordsHorizontal(*records, cells, separator, options)
}

func splitRecordsHorizontal(records [][]string, cells []Cell, separator string, options SplitOptions) (int, error) {
	seen := make(map[Cell]bool, len(cells))
	operations := make([]splitOperation, 0, len(cells))
	for _, cell := range cells {
		if cell.Row < 0 || cell.Row >= len(records) || seen[cell] {
			continue
		}
		seen[cell] = true
		value := cellValue(records[cell.Row], cell.Col)
		parts := strings.Split(value, separator)
		if len(parts) < 2 {
			continue
		}
		operations = append(operations, splitOperation{row: cell.Row, col: cell.Col, parts: parts})
	}
	sort.Slice(operations, func(i int, j int) bool {
		if operations[i].row == operations[j].row {
			return operations[i].col > operations[j].col
		}
		return operations[i].row < operations[j].row
	})
	if !options.AllowOverwrite {
		if conflicts := splitHorizontalConflicts(records, operations); len(conflicts) > 0 {
			return 0, splitConflictError{conflicts: conflicts}
		}
	}
	changed := 0
	for _, operation := range operations {
		ensureRecordWidth(&records[operation.row], operation.col+len(operation.parts))
		for offset, part := range operation.parts {
			targetCol := operation.col + offset
			if records[operation.row][targetCol] != part {
				records[operation.row][targetCol] = part
				changed++
			}
		}
	}
	return changed, nil
}

func splitRecordsVertical(records *[][]string, cells []Cell, separator string, options SplitOptions) (int, error) {
	seen := make(map[Cell]bool, len(cells))
	operations := make([]splitOperation, 0, len(cells))
	for _, cell := range cells {
		if cell.Row < 0 || seen[cell] {
			continue
		}
		seen[cell] = true
		value := ""
		if cell.Row < len(*records) {
			value = cellValue((*records)[cell.Row], cell.Col)
		}
		parts := strings.Split(value, separator)
		if len(parts) < 2 {
			continue
		}
		operations = append(operations, splitOperation{row: cell.Row, col: cell.Col, parts: parts})
	}
	sort.Slice(operations, func(i int, j int) bool {
		if operations[i].col == operations[j].col {
			return operations[i].row < operations[j].row
		}
		return operations[i].col < operations[j].col
	})
	if !options.AllowOverwrite {
		if conflicts := splitVerticalConflicts(*records, operations); len(conflicts) > 0 {
			return 0, splitConflictError{conflicts: conflicts}
		}
	}
	changed := 0
	for _, operation := range operations {
		lastRow := operation.row + len(operation.parts) - 1
		for len(*records) <= lastRow {
			*records = append(*records, nil)
		}
		for offset, part := range operation.parts {
			targetRow := operation.row + offset
			ensureRecordWidth(&(*records)[targetRow], operation.col+1)
			if (*records)[targetRow][operation.col] != part {
				(*records)[targetRow][operation.col] = part
				changed++
			}
		}
	}
	return changed, nil
}

func splitHorizontalConflicts(records [][]string, operations []splitOperation) []splitConflict {
	conflicts := make([]splitConflict, 0)
	for _, operation := range operations {
		for offset := 1; offset < len(operation.parts); offset++ {
			targetCol := operation.col + offset
			if operation.row >= len(records) || targetCol >= len(records[operation.row]) {
				continue
			}
			if value := records[operation.row][targetCol]; value != "" {
				conflicts = append(conflicts, splitConflict{row: operation.row, col: targetCol, value: value})
			}
		}
	}
	return conflicts
}

func splitVerticalConflicts(records [][]string, operations []splitOperation) []splitConflict {
	conflicts := make([]splitConflict, 0)
	for _, operation := range operations {
		for offset := 1; offset < len(operation.parts); offset++ {
			targetRow := operation.row + offset
			if targetRow >= len(records) || operation.col >= len(records[targetRow]) {
				continue
			}
			if value := records[targetRow][operation.col]; value != "" {
				conflicts = append(conflicts, splitConflict{row: targetRow, col: operation.col, value: value})
			}
		}
	}
	return conflicts
}

func deduplicateRecords(records [][]string, hasHeader bool) ([][]string, int) {
	if len(records) == 0 {
		return records, 0
	}
	start := 0
	deduped := make([][]string, 0, len(records))
	if hasHeader {
		start = 1
		deduped = append(deduped, append([]string(nil), records[0]...))
	}
	seen := make(map[string]bool, max(0, len(records)-start))
	removed := 0
	for _, record := range records[start:] {
		key := recordKey(record)
		if seen[key] {
			removed++
			continue
		}
		seen[key] = true
		deduped = append(deduped, record)
	}
	return deduped, removed
}

func deduplicateColumns(records [][]string) ([][]string, int) {
	width := maxRecordWidth(records)
	if len(records) == 0 || width == 0 {
		return records, 0
	}
	seen := make(map[string]bool, width)
	keep := make([]bool, width)
	removed := 0
	for col := 0; col < width; col++ {
		key := columnKey(records, col)
		if seen[key] {
			removed++
			continue
		}
		seen[key] = true
		keep[col] = true
	}
	if removed == 0 {
		return records, 0
	}
	deduped := make([][]string, len(records))
	for row, record := range records {
		next := make([]string, 0, len(record))
		for col, value := range record {
			if col < len(keep) && keep[col] {
				next = append(next, value)
			}
		}
		deduped[row] = next
	}
	return deduped, removed
}

func columnKey(records [][]string, col int) string {
	var builder strings.Builder
	builder.WriteString(strconv.Itoa(len(records)))
	builder.WriteByte('|')
	for _, record := range records {
		value := ""
		if col < len(record) {
			value = record[col]
		}
		builder.WriteString(strconv.Itoa(len(value)))
		builder.WriteByte(':')
		builder.WriteString(value)
		builder.WriteByte(0)
	}
	return builder.String()
}

func recordKey(record []string) string {
	var builder strings.Builder
	for _, value := range record {
		builder.WriteString(strconv.Itoa(len(value)))
		builder.WriteByte(':')
		builder.WriteString(value)
		builder.WriteByte(0)
	}
	return builder.String()
}

func maxRecordWidth(records [][]string) int {
	width := 0
	for _, record := range records {
		width = max(width, len(record))
	}
	return width
}

func ensureRecordWidth(record *[]string, width int) {
	for len(*record) < width {
		*record = append(*record, "")
	}
}

func ensureRecordCount(records *[][]string, count int) {
	for len(*records) < count {
		*records = append(*records, []string{})
	}
}

func applyEdits(records [][]string, start int, edits map[Cell]string) {
	for key, value := range edits {
		localRow := key.Row - start
		if localRow < 0 || localRow >= len(records) {
			continue
		}
		for len(records[localRow]) <= key.Col {
			records[localRow] = append(records[localRow], "")
		}
		records[localRow][key.Col] = value
	}
}

func cellValue(record []string, col int) string {
	if col < 0 || col >= len(record) {
		return ""
	}
	return record[col]
}

func projectRecord(record []string, columns []int) []string {
	if len(columns) == 0 {
		return append([]string(nil), record...)
	}
	projected := make([]string, len(columns))
	for index, column := range columns {
		projected[index] = cellValue(record, column)
	}
	return projected
}

func exportColumnCount(records [][]string, columns []int) int {
	if len(columns) > 0 {
		return len(columns)
	}
	return maxRecordWidth(records)
}

func normalizeExportViewFormat(format string) string {
	format = strings.ToLower(strings.TrimSpace(format))
	switch format {
	case "", "csv":
		return "csv"
	case "md":
		return "markdown"
	case "tex":
		return "latex"
	default:
		return format
	}
}

func isRichExportViewFormat(format string) bool {
	switch format {
	case "markdown", "json", "html", "sql", "latex", "raw":
		return true
	default:
		return false
	}
}

func encodeRichExportView(records [][]string, format string) ([]byte, error) {
	switch format {
	case "markdown":
		return []byte(clipboard.ToMarkdown(records)), nil
	case "json":
		text, err := clipboard.ToJSON(records)
		if err != nil {
			return nil, err
		}
		return []byte(text), nil
	case "html":
		return []byte(clipboard.ToHTML(records)), nil
	case "sql":
		return []byte(clipboard.ToSQLValues(records)), nil
	case "latex":
		return []byte(clipboard.ToLaTeX(records)), nil
	case "raw":
		return []byte(clipboard.ToRaw(records)), nil
	default:
		return nil, fmt.Errorf("unsupported export format %q", format)
	}
}

func exportViewRichExtension(format string) string {
	switch format {
	case "markdown":
		return ".md"
	case "json":
		return ".json"
	case "html":
		return ".html"
	case "sql":
		return ".sql"
	case "latex":
		return ".tex"
	default:
		return ".txt"
	}
}

func exportViewRichContentType(format string) string {
	switch format {
	case "markdown":
		return "text/markdown; charset=utf-8"
	case "json":
		return "application/json; charset=utf-8"
	case "html":
		return "text/html; charset=utf-8"
	case "sql":
		return "application/sql; charset=utf-8"
	case "latex":
		return "application/x-latex; charset=utf-8"
	default:
		return "text/plain; charset=utf-8"
	}
}

func exportViewFilename(displayName string, delimiter rune) string {
	targetExt := ".csv"
	if delimiter == '\t' {
		targetExt = ".tsv"
	}
	return exportViewFilenameWithExtension(displayName, targetExt)
}

func exportViewXLSXFilename(displayName string) string {
	return exportViewFilenameWithExtension(displayName, ".xlsx")
}

func exportViewFilenameWithExtension(displayName string, targetExt string) string {
	base := filepath.Base(displayName)
	if base == "." || base == string(filepath.Separator) || base == "" {
		base = "opencsv"
	}
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" {
		stem = "opencsv"
	}
	return stem + ".view" + targetExt
}

func exportViewContentType(delimiter rune) string {
	if delimiter == '\t' {
		return "text/tab-separated-values; charset=utf-8"
	}
	return "text/csv; charset=utf-8"
}

func isXLSXPath(path string) bool {
	return strings.EqualFold(filepath.Ext(path), ".xlsx")
}

type matcher struct {
	options FindOptions
	query   string
	regex   *regexp.Regexp
}

func newMatcher(options FindOptions) (matcher, error) {
	result := matcher{options: options, query: options.Query}
	if !options.CaseSensitive {
		result.query = strings.ToLower(result.query)
	}
	if options.Regex {
		pattern := options.Query
		if !options.CaseSensitive {
			pattern = "(?i:" + pattern + ")"
		}
		if options.WholeCell {
			pattern = "^(?:" + pattern + ")$"
		}
		compiled, err := regexp.Compile(pattern)
		if err != nil {
			return matcher{}, err
		}
		result.regex = compiled
	}
	return result, nil
}

func newQuoteValueMatcher(pattern string, mode string) (func(string) bool, error) {
	raw := strings.TrimSpace(pattern)
	if raw == "" {
		return nil, errors.New("enter a value pattern before applying quote rules")
	}
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "regex":
		compiled, err := regexp.Compile("(?i:" + raw + ")")
		if err != nil {
			return nil, errors.New("enter a valid regular expression for the value pattern")
		}
		return compiled.MatchString, nil
	case "glob":
		compiled, err := regexp.Compile(globQuoteValuePattern(raw))
		if err != nil {
			return nil, err
		}
		return compiled.MatchString, nil
	case "exact":
		needle := strings.ToLower(raw)
		return func(value string) bool {
			return strings.ToLower(value) == needle
		}, nil
	default:
		needle := strings.ToLower(raw)
		return func(value string) bool {
			return strings.Contains(strings.ToLower(value), needle)
		}, nil
	}
}

func globQuoteValuePattern(pattern string) string {
	parts := strings.Split(pattern, "*")
	for index, part := range parts {
		parts[index] = regexp.QuoteMeta(part)
	}
	return "(?i)^" + strings.Join(parts, ".*") + "$"
}

func (matcher matcher) matches(value string) bool {
	if matcher.regex != nil {
		return matcher.regex.MatchString(value)
	}
	haystack := value
	if !matcher.options.CaseSensitive {
		haystack = strings.ToLower(haystack)
	}
	if matcher.options.WholeCell {
		return haystack == matcher.query
	}
	return strings.Contains(haystack, matcher.query)
}

func (matcher matcher) ranges(value string) (bool, []TextRange) {
	if matcher.regex != nil {
		matches := matcher.regex.FindAllStringIndex(value, maxFindTextRanges)
		if len(matches) == 0 {
			return false, nil
		}
		ranges := make([]TextRange, 0, len(matches))
		for _, indexes := range matches {
			if indexes[1] <= indexes[0] {
				continue
			}
			if textRange := byteRangeToTextRange(value, indexes[0], indexes[1]); textRange != nil {
				ranges = append(ranges, *textRange)
			}
		}
		return true, ranges
	}
	haystack := value
	needle := matcher.options.Query
	if !matcher.options.CaseSensitive {
		haystack = strings.ToLower(haystack)
		needle = matcher.query
	}
	if matcher.options.WholeCell {
		if haystack != needle {
			return false, nil
		}
		return true, []TextRange{{Start: 0, End: utf16UnitCount(value)}}
	}
	ranges := make([]TextRange, 0, 1)
	start := 0
	for start <= len(haystack) && len(ranges) < maxFindTextRanges {
		index := strings.Index(haystack[start:], needle)
		if index < 0 {
			break
		}
		matchStart := start + index
		matchEnd := matchStart + len(needle)
		if textRange := byteRangeToTextRange(value, matchStart, matchEnd); textRange != nil {
			ranges = append(ranges, *textRange)
		}
		start = matchStart + max(1, len(needle))
	}
	if len(ranges) == 0 {
		return false, nil
	}
	return true, ranges
}

func byteRangeToTextRange(value string, startByte int, endByte int) *TextRange {
	if startByte < 0 || endByte <= startByte || endByte > len(value) {
		return nil
	}
	return &TextRange{
		Start: utf16UnitCount(value[:startByte]),
		End:   utf16UnitCount(value[:endByte]),
	}
}

func utf16UnitCount(value string) int {
	units := 0
	for _, char := range value {
		if char > 0xFFFF {
			units += 2
		} else {
			units++
		}
	}
	return units
}

func (matcher matcher) replace(value string, replacement string, all bool) string {
	if matcher.regex != nil {
		if !all {
			indexes := matcher.regex.FindStringSubmatchIndex(value)
			if indexes == nil {
				return value
			}
			return string(matcher.regex.ExpandString([]byte{}, replacement, value, indexes))
		}
		return matcher.regex.ReplaceAllString(value, replacement)
	}
	if matcher.options.WholeCell {
		return replacement
	}
	if matcher.options.CaseSensitive {
		limit := 1
		if all {
			limit = -1
		}
		return strings.Replace(value, matcher.options.Query, replacement, limit)
	}
	return replaceInsensitive(value, matcher.options.Query, replacement, all)
}

func replaceInsensitive(value string, query string, replacement string, all bool) string {
	lowerValue := strings.ToLower(value)
	lowerQuery := strings.ToLower(query)
	var builder strings.Builder
	start := 0
	for {
		index := strings.Index(lowerValue[start:], lowerQuery)
		if index < 0 {
			builder.WriteString(value[start:])
			break
		}
		index += start
		builder.WriteString(value[start:index])
		builder.WriteString(replacement)
		start = index + len(query)
		if !all {
			builder.WriteString(value[start:])
			break
		}
	}
	result := builder.String()
	if result == "" && value != "" {
		return value
	}
	return result
}

func stripWhere(expression string) string {
	trimmed := strings.TrimSpace(expression)
	if len(trimmed) >= len("where ") && strings.EqualFold(trimmed[:len("where ")], "where ") {
		return strings.TrimSpace(trimmed[len("where "):])
	}
	return trimmed
}
