package csvcore

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"sort"
	"strings"
	"unicode/utf8"
)

const MaxSelectedCellBytes = 1 << 20
const MaxSelectedCells = 5000

var ErrSelectedCellLimit = errors.New("selected cells exceed the copy budget")

func ValidateCellSelection(rows int, columns []int, budget int64) error {
	if rows < 1 || rows > MaxProgressiveWindowRows || len(columns) == 0 || len(columns) > MaxSelectedCells/rows || budget < 0 || budget > MaxSelectedCellBytes {
		return ErrSelectedCellLimit
	}
	seen := make(map[int]bool, len(columns))
	for _, column := range columns {
		if column < 0 || seen[column] {
			return ErrSelectedCellLimit
		}
		seen[column] = true
	}
	return nil
}

// ReadSelectedCells skips stored values outside the requested columns. The
// selected bytes are complete values, never the grid's display fragments.
func (store *RowStore) ReadSelectedCells(ctx context.Context, index ProgressiveIndex, rows, columns []int, budget int64) ([][]string, int64, error) {
	if err := ValidateCellSelection(len(rows), columns, budget); err != nil {
		return nil, 0, err
	}
	return store.readSelectedCells(ctx, index, rows, columns, budget)
}

// ReadQueryCell is internal query preparation, not copy/display transport.
// It retains one complete value and skips unselected stored cells.
func (store *RowStore) ReadQueryCell(ctx context.Context, index ProgressiveIndex, row, column int) (string, error) {
	if column < 0 {
		return "", ErrIndexStorage
	}
	values, _, err := store.readSelectedCells(ctx, index, []int{row}, []int{column}, math.MaxInt64)
	if err != nil {
		return "", err
	}
	return values[0][0], nil
}

func (store *RowStore) readSelectedCells(ctx context.Context, index ProgressiveIndex, rows, columns []int, budget int64) ([][]string, int64, error) {
	if store.slice != nil {
		mapped, err := store.slice.mapRows(index, rows)
		if err != nil {
			return nil, 0, err
		}
		return store.slice.parent.readSelectedCells(ctx, store.slice.index, mapped, columns, budget)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	order := make([]int, len(columns))
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(i, j int) bool { return columns[order[i]] < columns[order[j]] })
	result := make([][]string, len(rows))
	var used int64
	for i, row := range rows {
		if row < 0 || row >= index.Rows {
			return nil, 0, ErrIndexStorage
		}
		begin, err := index.offset(row)
		if err != nil {
			return nil, 0, err
		}
		end := index.IndexedBytes
		if row+1 < index.Rows {
			end, err = index.offset(row + 1)
			if err != nil {
				return nil, 0, err
			}
		}
		if begin < 0 || end < begin || end > index.SizeBytes {
			return nil, 0, ErrIndexStorage
		}
		values, bytes, err := readStoredSelection(ctx, store.reader, begin, end, columns, order, budget-used)
		if err != nil {
			return nil, 0, err
		}
		result[i], used = values, used+bytes
	}
	return result, used, ctx.Err()
}

func readStoredSelection(ctx context.Context, source io.ReaderAt, begin, end int64, columns, order []int, budget int64) ([]string, int64, error) {
	input := contextReaderAt{ctx: ctx, source: source}
	position := begin
	readLength := func() (int64, error) {
		if position < begin || end-position < 4 {
			return 0, ErrIndexStorage
		}
		var data [4]byte
		if _, err := io.ReadFull(io.NewSectionReader(input, position, 4), data[:]); err != nil {
			return 0, err
		}
		position += 4
		return int64(binary.LittleEndian.Uint32(data[:])), nil
	}
	count, err := readLength()
	if err != nil {
		return nil, 0, err
	}
	if count > (end-position)/4 {
		return nil, 0, ErrIndexStorage
	}
	values := make([]string, len(columns))
	var used int64
	selected := 0
	for column := int64(0); column < count && selected < len(order); column++ {
		length, err := readLength()
		if err != nil {
			return nil, 0, err
		}
		if length > end-position {
			return nil, 0, ErrIndexStorage
		}
		if column == int64(columns[order[selected]]) {
			if length > budget-used {
				return nil, 0, ErrSelectedCellLimit
			}
			data := make([]byte, int(length))
			if _, err := io.ReadFull(io.NewSectionReader(input, position, length), data); err != nil {
				return nil, 0, err
			}
			if !utf8.Valid(data) {
				return nil, 0, ErrStreamEncoding
			}
			values[order[selected]] = string(data)
			used += length
			selected++
		}
		position += length
	}
	return values, used, ctx.Err()
}

// ReadProgressiveCells retains only selected strings from bounded CSV pages.
// Oversized source records are consumed individually by the standard parser;
// only complete selected values inside the copy budget survive the read.
func ReadProgressiveCells(ctx context.Context, source io.ReaderAt, metadata FileMetadata, index ProgressiveIndex, rows, columns []int, budget int64) ([][]string, int64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ValidateCellSelection(len(rows), columns, budget); err != nil {
		return nil, 0, err
	}
	result := make([][]string, 0, len(rows))
	var used int64
	for position := 0; position < len(rows); {
		count := len(rows) - position
		var records [][]string
		var err error
		for {
			records, err = ReadProgressiveRows(ctx, source, metadata, index, rows[position:position+count])
			if errors.Is(err, ErrIndexWindowLimit) && count == 1 {
				var record []string
				record, err = ReadProgressiveRecord(ctx, source, metadata, index, rows[position])
				records = [][]string{record}
			}
			if !errors.Is(err, ErrIndexWindowLimit) || count == 1 {
				break
			}
			count = max(1, count/2)
		}
		if err != nil {
			return nil, 0, err
		}
		if len(records) != count {
			return nil, 0, ErrIndexSourceChanged
		}
		for _, record := range records {
			values := make([]string, len(columns))
			for i, column := range columns {
				if column >= len(record) {
					continue
				}
				value := record[column]
				if int64(len(value)) > budget-used {
					return nil, 0, ErrSelectedCellLimit
				}
				used += int64(len(value))
				values[i] = strings.Clone(value)
			}
			result = append(result, values)
		}
		position += len(records)
	}
	return result, used, ctx.Err()
}
