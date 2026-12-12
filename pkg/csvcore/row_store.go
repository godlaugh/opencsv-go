package csvcore

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
)

// RowStore holds normalized records on disk. One producer appends/publishes;
// concurrent readers use immutable snapshots. The owner joins users before Close.
type RowStore struct {
	slice          *rowStoreSlice
	dir            string
	writer, reader *os.File
	buffer         *bufio.Writer
	count          *rowCountingWriter
	offsets        *PagedOffsets
	index          ProgressiveIndex
	columns        int
	writerOnce     sync.Once
	writerErr      error
	closeOnce      sync.Once
	closeErr       error
	readOnly       bool
	onClose        func()
}

type rowCountingWriter struct {
	writer io.Writer
	bytes  int64
}

func (writer *rowCountingWriter) Write(data []byte) (int, error) {
	n, err := writer.writer.Write(data)
	writer.bytes += int64(n)
	return n, err
}

func (writer *rowCountingWriter) WriteString(value string) (int, error) {
	n, err := io.WriteString(writer.writer, value)
	writer.bytes += int64(n)
	return n, err
}

func NewRowStore(root string) (store *RowStore, err error) {
	defer func() { err = rowStorageError(err) }()
	dir, err := os.MkdirTemp(root, "opencsv-rows-*")
	if err != nil {
		return nil, err
	}
	store = &RowStore{dir: dir}
	owned := store
	defer func() {
		if err != nil {
			_ = owned.Close()
		}
	}()
	store.writer, err = os.OpenFile(filepath.Join(dir, "rows.bin"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	store.reader, err = os.Open(store.writer.Name())
	if err != nil {
		return nil, err
	}
	store.offsets, err = NewPagedOffsets(dir)
	if err != nil {
		return nil, err
	}
	store.buffer = bufio.NewWriterSize(store.writer, 64<<10)
	store.count = &rowCountingWriter{writer: store.buffer}
	store.index.offsets = store.offsets
	return store, nil
}

// OpenRowStore opens an immutable persisted row store read-only without owning its directory.
func OpenRowStore(rowsPath, offsetsPath string, index ProgressiveIndex, columns int, onClose func()) (*RowStore, error) {
	reader, err := os.Open(rowsPath)
	if err != nil {
		return nil, rowStorageError(err)
	}
	info, err := reader.Stat()
	if err != nil {
		_ = reader.Close()
		return nil, rowStorageError(err)
	}
	if !info.Mode().IsRegular() || info.Size() < index.IndexedBytes {
		_ = reader.Close()
		return nil, ErrIndexStorage
	}
	offsets, err := OpenPagedOffsets(offsetsPath, int64(index.Rows), nil)
	if err != nil {
		_ = reader.Close()
		return nil, rowStorageError(err)
	}
	index.offsets = offsets
	index.publishedRows = index.Rows
	index.publishedBytes = index.IndexedBytes
	index.Complete = true
	index.OffsetBytes = int64(index.Rows) * 8
	return &RowStore{
		reader:   reader,
		offsets:  offsets,
		index:    index,
		columns:  columns,
		readOnly: true,
		onClose:  onClose,
	}, nil
}

func (store *RowStore) SourcePaths() (string, string) {
	if store == nil || store.slice != nil || store.reader == nil || store.offsets == nil {
		return "", ""
	}
	return store.reader.Name(), store.offsets.SourcePath()
}

func (store *RowStore) Append(ctx context.Context, record []string) error {
	if store.slice != nil || store.readOnly {
		return ErrIndexStorage
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	start := store.count.bytes
	// Length-prefixed values preserve worksheet CR/LF and empty coordinate rows;
	// a CSV round trip would normalize embedded CRLF and skip empty lines.
	writeLength := func(length int) error {
		if uint64(length) > uint64(^uint32(0)) {
			return ErrIndexRecordLimit
		}
		if store.buffer.Available() < 4 {
			if err := store.buffer.Flush(); err != nil {
				return rowStorageError(err)
			}
		}
		data := binary.LittleEndian.AppendUint32(store.buffer.AvailableBuffer(), uint32(length))
		_, err := store.count.Write(data)
		return rowStorageError(err)
	}
	if err := writeLength(len(record)); err != nil {
		return err
	}
	for _, value := range record {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := writeLength(len(value)); err != nil {
			return err
		}
		if _, err := io.WriteString(store.count, value); err != nil {
			return rowStorageError(err)
		}
	}
	if err := store.offsets.append(start); err != nil {
		return err
	}
	store.index.Rows++
	store.index.IndexedBytes = store.count.bytes
	store.index.ProcessedBytes = store.count.bytes
	store.index.SizeBytes = store.count.bytes
	store.columns = max(store.columns, len(record))
	return ctx.Err()
}

func (store *RowStore) Publish(ctx context.Context, complete bool) (ProgressiveIndex, error) {
	if store.slice != nil || store.readOnly {
		return store.Snapshot(), ErrIndexStorage
	}
	if err := ctx.Err(); err != nil {
		return store.Snapshot(), err
	}
	if err := store.buffer.Flush(); err != nil {
		return store.Snapshot(), rowStorageError(err)
	}
	if err := store.offsets.flush(); err != nil {
		return store.Snapshot(), err
	}
	store.index.publishedRows, store.index.publishedBytes = store.index.Rows, store.index.IndexedBytes
	store.index.Complete = complete
	if err := ctx.Err(); err != nil {
		store.index.Complete = false
		return store.Snapshot(), err
	}
	return store.Snapshot(), nil
}

// Snapshot and Columns are producer-only; transfer a returned snapshot under the
// session lock, rather than reading mutable producer state from window handlers.
func (store *RowStore) Snapshot() ProgressiveIndex { return store.index.snapshot() }
func (store *RowStore) Rows() int                  { return store.index.Rows }
func (store *RowStore) Columns() int               { return store.columns }

func (store *RowStore) Preview(ctx context.Context, name string, options OpenOptions) (Document, error) {
	count := options.PreviewRows
	if count <= 0 {
		count = 160
	}
	count = min(count, 160)
	index := store.Snapshot()
	window, headers, err := store.DisplayRows(ctx, index, DisplayRowRange(index, 0, count), MaxProgressivePreviewJSONBytes-(16<<10))
	if err != nil {
		return Document{}, err
	}
	var sample bytes.Buffer
	writer := csv.NewWriter(&sample)
	if err := writer.WriteAll(window.Rows); err != nil {
		return Document{}, err
	}
	dialect := Dialect{Delimiter: ',', DelimiterName: "comma", QuoteChar: `"`, QuoteMode: QuoteModeMinimal,
		QuoteEscape: QuoteEscapeDouble, EstimatedColumns: store.columns,
		HasHeader: inferHeader(sample.Bytes(), ',', `"`, QuoteEscapeDouble, false)}
	if options.HasHeader != nil {
		dialect.HasHeader = *options.HasHeader
	} else if len(window.TruncatedCells) > 0 {
		dialect.HasHeader = window.DetectedHeader
	}
	if options.HeaderColumns != nil {
		dialect.HeaderColumns = max(0, *options.HeaderColumns)
	}
	doc := Document{Metadata: FileMetadata{Path: name, SizeBytes: store.index.publishedBytes, Dialect: dialect,
		Encoding: EncodingInfo{Name: EncodingUTF8}, LineEnding: LineEndingInfo{Name: LineEndingLF}},
		Preview: window.Rows, RowsScanned: len(window.Rows),
		PreviewTruncated: window.TruncatedCells, QueryHeaders: headers,
		RowIndex: RowIndex{Path: name, SizeBytes: store.index.publishedBytes, Rows: store.index.publishedRows, Complete: store.index.Complete}}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return Document{}, err
	}
	if len(encoded) > MaxProgressivePreviewJSONBytes {
		return Document{}, ErrProgressivePreviewLimit
	}
	return doc, ctx.Err()
}

func (store *RowStore) Window(ctx context.Context, index ProgressiveIndex, start, count int) (ProgressiveWindow, error) {
	return store.readWindow(ctx, index, start, count, false)
}

// ReadRecord separates full-value query work from the bounded transport window.
// The allocation is limited to this record, not an entire batch of long rows.
func (store *RowStore) ReadRecord(ctx context.Context, index ProgressiveIndex, row int) ([]string, error) {
	if row < 0 || row >= index.Rows {
		return nil, ErrIndexStorage
	}
	window, err := store.readWindow(ctx, index, row, 1, true)
	if err != nil {
		return nil, err
	}
	if len(window.Rows) != 1 {
		return nil, ErrIndexStorage
	}
	return window.Rows[0], nil
}

func (store *RowStore) readWindow(ctx context.Context, index ProgressiveIndex, start, count int, fullRecord bool) (ProgressiveWindow, error) {
	if err := ctx.Err(); err != nil {
		return ProgressiveWindow{}, err
	}
	start = max(0, start)
	if count <= 0 {
		count = 50
	}
	if count > MaxProgressiveWindowRows {
		return ProgressiveWindow{}, ErrIndexWindowLimit
	}
	available := max(0, min(count, index.Rows-start))
	window := ProgressiveWindow{RecordWindow: RecordWindow{Start: start, TotalRows: index.Rows,
		Rows: make([][]string, 0, available), SourceRows: make([]int, 0, available)},
		TotalRowsFinal: index.Complete, Pending: !index.Complete && available < count}
	if available == 0 {
		return window, nil
	}
	if store.slice != nil {
		ids := DisplayRowRange(index, start, available)
		mapped, err := store.slice.mapRows(index, ids)
		if err != nil {
			return window, err
		}
		if fullRecord {
			record, err := store.slice.parent.ReadRecord(ctx, store.slice.index, mapped[0])
			window.Rows, window.SourceRows = [][]string{record}, ids
			return window, err
		}
		window.Rows, err = store.slice.parent.ReadRows(ctx, store.slice.index, mapped)
		window.SourceRows = ids
		return window, err
	}
	begin, err := index.offset(start)
	if err != nil {
		return window, err
	}
	end := index.IndexedBytes
	if start+available < index.Rows {
		end, err = index.offset(start + available)
		if err != nil {
			return window, err
		}
	}
	if begin < 0 || end < begin || end > index.SizeBytes {
		return window, ErrIndexStorage
	}
	if end-begin > MaxProgressiveWindowBytes && !(fullRecord && available == 1) {
		return window, ErrIndexWindowLimit
	}
	data := make([]byte, end-begin)
	if _, err = (contextReaderAt{ctx: ctx, source: store.reader}).ReadAt(data, begin); err != nil {
		return window, err
	}
	window.Rows, err = decodeStoredRows(ctx, data, available)
	if err != nil {
		return window, err
	}
	for row := range window.Rows {
		window.SourceRows = append(window.SourceRows, start+row)
	}
	return window, ctx.Err()
}

func decodeStoredRows(ctx context.Context, data []byte, count int) ([][]string, error) {
	rows := make([][]string, 0, count)
	for row := 0; row < count; row++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(data) < 4 {
			return nil, ErrIndexStorage
		}
		columns := int(binary.LittleEndian.Uint32(data))
		data = data[4:]
		if columns > len(data)/4 {
			return nil, ErrIndexStorage
		}
		record := make([]string, columns)
		for column := range record {
			if len(data) < 4 {
				return nil, ErrIndexStorage
			}
			length := int(binary.LittleEndian.Uint32(data))
			data = data[4:]
			if length > len(data) {
				return nil, ErrIndexStorage
			}
			record[column], data = string(data[:length]), data[length:]
		}
		rows = append(rows, record)
	}
	if len(data) != 0 {
		return nil, ErrIndexStorage
	}
	return rows, ctx.Err()
}

func (store *RowStore) CloseWriter() error {
	store.writerOnce.Do(func() {
		if store.writer != nil {
			store.writerErr = store.writer.Close()
		}
		if store.offsets != nil {
			store.writerErr = errors.Join(store.writerErr, store.offsets.CloseWriter())
		}
	})
	return rowStorageError(store.writerErr)
}

func (store *RowStore) Close() error {
	store.closeOnce.Do(func() {
		if store.slice != nil {
			store.slice.closed = true
			return
		}
		store.closeErr = store.CloseWriter()
		if store.reader != nil {
			store.closeErr = errors.Join(store.closeErr, store.reader.Close())
		}
		if store.offsets != nil {
			store.closeErr = errors.Join(store.closeErr, store.offsets.Close())
		}
		if !store.readOnly {
			store.closeErr = errors.Join(store.closeErr, os.RemoveAll(store.dir))
		}
		if store.onClose != nil {
			onClose := store.onClose
			store.onClose = nil
			onClose()
		}
	})
	return rowStorageError(store.closeErr)
}

func rowStorageError(err error) error {
	if err == nil || errors.Is(err, ErrIndexStorage) {
		return err
	}
	return fmt.Errorf("%w: %w", ErrIndexStorage, err)
}
