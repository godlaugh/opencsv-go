package csvcore

import (
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"
)

const (
	MaxProgressiveOffsetBytes int64 = 128 << 20
	MaxProgressiveRecordBytes int64 = 1 << 20
	MaxProgressiveWindowBytes int64 = 4 << 20
	MaxProgressiveWindowRows        = 4096
	indexBlockRows                  = 8192
)

var (
	ErrProgressiveFormat  = errors.New("large-file reading requires UTF-8, comma/tab, LF/CRLF and standard double quotes")
	ErrIndexOffsetLimit   = errors.New("large-file row-offset storage limit exceeded")
	ErrIndexRecordLimit   = errors.New("large-file record byte limit exceeded")
	ErrIndexWindowLimit   = errors.New("large-file window limit exceeded; request a smaller range")
	ErrIndexSourceChanged = errors.New("large-file source size changed; reopen the file")
)

// ProgressiveIndex is an immutable published prefix. Rows include the header;
// ProcessedBytes is parser-consumed input, not speculative buffered reads.
// The private append-only blocks are shared by snapshots, never serialized or
// copied per window. Readers may only access slots below this snapshot's Rows.
type ProgressiveIndex struct {
	SizeBytes      int64 `json:"sizeBytes"`
	ProcessedBytes int64 `json:"processedBytes"`
	IndexedBytes   int64 `json:"indexedBytes"`
	Rows           int   `json:"rows"`
	Complete       bool  `json:"complete"`
	OffsetBytes    int64 `json:"offsetBytes"`
	blocks         [][]int64
}

type ProgressiveIndexOptions struct {
	MaxRows        int
	MaxOffsetBytes int64
	MaxRecordBytes int64
	PublishBytes   int64
}

func ValidateProgressiveMetadata(metadata FileMetadata) error {
	if !CanStreamRecords(metadata) || (metadata.Dialect.Delimiter != ',' && metadata.Dialect.Delimiter != '\t') {
		return ErrProgressiveFormat
	}
	switch metadata.LineEnding.Name {
	case "", LineEndingLF, LineEndingCRLF:
		return nil
	default:
		return ErrProgressiveFormat
	}
}

// BuildProgressiveIndex owns source and closes it on success, failure or
// cancellation. Close must unblock Read. A callback is synchronous and must
// honor ctx if it waits; publishing a snapshot does not transfer ownership.
// MaxRows permits a bounded preview index without a whole-file quote scan.
func BuildProgressiveIndex(ctx context.Context, source io.ReadCloser, metadata FileMetadata, options ProgressiveIndexOptions, publish func(ProgressiveIndex) error) (ProgressiveIndex, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var closeOnce sync.Once
	closeSource := func() { closeOnce.Do(func() { _ = source.Close() }) }
	stopClose := context.AfterFunc(ctx, closeSource)
	defer func() { stopClose(); closeSource() }()
	index := ProgressiveIndex{SizeBytes: metadata.SizeBytes}
	if err := ctx.Err(); err != nil {
		return index, err
	}
	if err := ValidateProgressiveMetadata(metadata); err != nil {
		return index, err
	}
	if options.MaxOffsetBytes == 0 {
		options.MaxOffsetBytes = MaxProgressiveOffsetBytes
	}
	if options.MaxRecordBytes == 0 {
		options.MaxRecordBytes = MaxProgressiveRecordBytes
	}
	if options.PublishBytes == 0 {
		options.PublishBytes = 256 << 10
	}
	if metadata.SizeBytes < 0 || options.MaxRows < 0 || options.MaxOffsetBytes < 0 || options.MaxOffsetBytes > MaxProgressiveOffsetBytes ||
		options.MaxRecordBytes < 0 || options.MaxRecordBytes > MaxProgressiveRecordBytes || options.PublishBytes < 0 {
		return index, errors.New("invalid progressive index limits")
	}
	var lastPublished int64
	notify := func() error {
		if err := ctx.Err(); err != nil {
			index.Complete = false
			return err
		}
		if publish != nil {
			if err := publish(index.snapshot()); err != nil {
				index.Complete = false
				return err
			}
		}
		if err := ctx.Err(); err != nil {
			index.Complete = false
			return err
		}
		lastPublished = index.ProcessedBytes
		return nil
	}
	if err := notify(); err != nil {
		return index.snapshot(), err
	}
	input := &recordLimitedReader{ctx: ctx, source: source, limit: options.MaxRecordBytes + 1}
	bomBytes, err := skipProgressiveBOM(input, metadata)
	if err != nil {
		return index.snapshot(), err
	}
	reader := csv.NewReader(input)
	reader.Comma = metadata.Dialect.Delimiter
	reader.FieldsPerRecord = -1
	reader.ReuseRecord = true
	for {
		if err := ctx.Err(); err != nil {
			return index.snapshot(), err
		}
		start := bomBytes + reader.InputOffset()
		input.limit = start + options.MaxRecordBytes + 1
		record, readErr := reader.Read()
		end := bomBytes + reader.InputOffset()
		index.ProcessedBytes = min(metadata.SizeBytes, end)
		if err := ctx.Err(); err != nil {
			return index.snapshot(), err
		}
		if end > metadata.SizeBytes {
			return index.snapshot(), ErrIndexSourceChanged
		}
		if end-start > options.MaxRecordBytes {
			return index.snapshot(), ErrIndexRecordLimit
		}
		if errors.Is(readErr, io.EOF) {
			if end != metadata.SizeBytes {
				return index.snapshot(), ErrIndexSourceChanged
			}
			index.IndexedBytes = end
			index.Complete = true
			err := notify()
			return index.snapshot(), err
		}
		if readErr != nil {
			return index.snapshot(), readErr
		}
		if err := validateProgressiveRecord(record); err != nil {
			return index.snapshot(), err
		}
		if err := index.appendOffset(index.IndexedBytes, options.MaxOffsetBytes); err != nil {
			return index.snapshot(), err
		}
		index.IndexedBytes = end
		if index.ProcessedBytes-lastPublished >= options.PublishBytes {
			if err := notify(); err != nil {
				return index.snapshot(), err
			}
		}
		if options.MaxRows > 0 && index.Rows >= options.MaxRows {
			err := notify()
			return index.snapshot(), err
		}
	}
}

func (index ProgressiveIndex) snapshot() ProgressiveIndex {
	index.blocks = index.blocks[:len(index.blocks):len(index.blocks)]
	return index
}

func (index *ProgressiveIndex) appendOffset(offset, budget int64) error {
	if int64(index.Rows) >= budget/8 {
		return ErrIndexOffsetLimit
	}
	if index.Rows%indexBlockRows == 0 {
		count := min(int64(indexBlockRows), (budget-index.OffsetBytes)/8)
		if count <= 0 {
			return ErrIndexOffsetLimit
		}
		index.blocks = append(index.blocks, make([]int64, int(count)))
		index.OffsetBytes += count * 8
	}
	index.blocks[index.Rows/indexBlockRows][index.Rows%indexBlockRows] = offset
	index.Rows++
	return nil
}

func (index ProgressiveIndex) offset(row int) (int64, bool) {
	block, slot := row/indexBlockRows, row%indexBlockRows
	if row < 0 || row >= index.Rows || block >= len(index.blocks) || slot >= len(index.blocks[block]) {
		return 0, false
	}
	return index.blocks[block][slot], true
}

type recordLimitedReader struct {
	ctx         context.Context
	source      io.Reader
	read, limit int64
}

func (reader *recordLimitedReader) Read(p []byte) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	remaining := reader.limit - reader.read
	if remaining <= 0 {
		return 0, ErrIndexRecordLimit
	}
	if int64(len(p)) > remaining {
		p = p[:remaining]
	}
	n, err := reader.source.Read(p)
	reader.read += int64(n)
	if ctxErr := reader.ctx.Err(); ctxErr != nil {
		return 0, ctxErr
	}
	return n, err
}

func skipProgressiveBOM(reader io.Reader, metadata FileMetadata) (int64, error) {
	if metadata.Encoding.Name != EncodingUTF8BOM && !metadata.Dialect.UTF8BOM {
		return 0, nil
	}
	var bom [3]byte
	if _, err := io.ReadFull(reader, bom[:]); err != nil {
		return 0, err
	}
	if string(bom[:]) != "\xef\xbb\xbf" {
		return 0, fmt.Errorf("%w: missing UTF-8 BOM", ErrProgressiveFormat)
	}
	return 3, nil
}

func validateProgressiveRecord(record []string) error {
	for _, value := range record {
		if !utf8.ValidString(value) {
			return fmt.Errorf("%w: invalid UTF-8 input", ErrProgressiveFormat)
		}
	}
	return nil
}

type ProgressiveWindow struct {
	RecordWindow
	TotalRowsFinal bool `json:"totalRowsFinal"`
	Pending        bool `json:"pending"`
}

// ReadProgressiveWindow never falls back to materialization. The caller owns
// source and must verify its file identity before and after this read.
func ReadProgressiveWindow(ctx context.Context, source io.ReaderAt, metadata FileMetadata, index ProgressiveIndex, start, count int) (ProgressiveWindow, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return ProgressiveWindow{}, err
	}
	if err := ValidateProgressiveMetadata(metadata); err != nil {
		return ProgressiveWindow{}, err
	}
	if index.SizeBytes != metadata.SizeBytes {
		return ProgressiveWindow{}, ErrIndexSourceChanged
	}
	if start < 0 {
		start = 0
	}
	if count <= 0 {
		count = 50
	}
	if count > MaxProgressiveWindowRows {
		return ProgressiveWindow{}, ErrIndexWindowLimit
	}
	available := max(0, min(count, index.Rows-start))
	window := ProgressiveWindow{
		RecordWindow:   RecordWindow{Start: start, TotalRows: index.Rows, Rows: make([][]string, 0, available), SourceRows: make([]int, 0, available)},
		TotalRowsFinal: index.Complete,
		Pending:        !index.Complete && available < count,
	}
	if available == 0 {
		return window, nil
	}
	begin, ok := index.offset(start)
	if !ok {
		return window, errors.New("invalid published row offset")
	}
	end := index.IndexedBytes
	if start+available < index.Rows {
		end, ok = index.offset(start + available)
		if !ok {
			return window, errors.New("invalid published row offset")
		}
	}
	if begin < 0 || end < begin || end > index.SizeBytes {
		return window, errors.New("invalid published byte range")
	}
	if end-begin > MaxProgressiveWindowBytes {
		return window, ErrIndexWindowLimit
	}
	input := io.NewSectionReader(contextReaderAt{ctx: ctx, source: source}, begin, end-begin)
	if start == 0 {
		if _, err := skipProgressiveBOM(input, metadata); err != nil {
			return window, err
		}
	}
	reader := csv.NewReader(input)
	reader.Comma = metadata.Dialect.Delimiter
	reader.FieldsPerRecord = -1
	for len(window.Rows) < available {
		if err := ctx.Err(); err != nil {
			return window, err
		}
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			return window, ErrIndexSourceChanged
		}
		if err != nil {
			return window, err
		}
		if err := validateProgressiveRecord(record); err != nil {
			return window, err
		}
		window.SourceRows = append(window.SourceRows, start+len(window.Rows))
		window.Rows = append(window.Rows, record)
	}
	return window, ctx.Err()
}

type contextReaderAt struct {
	ctx    context.Context
	source io.ReaderAt
}

func (reader contextReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := reader.source.ReadAt(p, offset)
	if ctxErr := reader.ctx.Err(); ctxErr != nil {
		return 0, ctxErr
	}
	return n, err
}
