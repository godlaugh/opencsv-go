package csvcore

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

const MaxCellPageUnits = 4096

var ErrCellPage = errors.New("cell pages require a nonnegative UTF-16 offset and 2 to 4096 units")

// Offsets use UTF-16 units, matching browser selections and search ranges.
// An offset inside a surrogate pair moves back one unit; no rune is split.
type CellPage struct {
	Value      string `json:"value"`
	Offset     int    `json:"offset"`
	NextOffset int    `json:"nextOffset"`
	TotalBytes int64  `json:"totalBytes"`
	More       bool   `json:"more"`
}

// ReadCellPage retains only a bounded fragment. Its caller owns the reader and
// must close it on cancellation if reads can block.
func ReadCellPage(ctx context.Context, source io.Reader, size int64, offset, limit int) (CellPage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	page := CellPage{Offset: offset, NextOffset: offset, TotalBytes: size}
	if size < 0 || offset < 0 || int64(offset) > size || limit < 2 || limit > MaxCellPageUnits {
		return page, ErrCellPage
	}
	reader := bufio.NewReaderSize(source, 32<<10)
	var output strings.Builder
	units, shown, consumed := 0, 0, int64(0)
	started := false
	for consumed < size {
		if err := ctx.Err(); err != nil {
			return CellPage{}, err
		}
		r, width, err := reader.ReadRune()
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return CellPage{}, err
		}
		if int64(width) > size-consumed || (r == utf8.RuneError && width == 1) {
			return CellPage{}, ErrStreamEncoding
		}
		nextUnits := 1
		if r > 0xffff {
			nextUnits = 2
		}
		if !started && units+nextUnits > offset {
			page.Offset, page.NextOffset, started = units, units, true
		}
		if started {
			if shown+nextUnits > limit {
				page.More = true
				break
			}
			output.WriteRune(r)
			shown += nextUnits
			page.NextOffset += nextUnits
		}
		units += nextUnits
		consumed += int64(width)
		if started && shown == limit {
			page.More = consumed < size
			break
		}
	}
	if !started && units < offset {
		return CellPage{}, ErrCellPage
	}
	page.Value = output.String()
	return page, ctx.Err()
}

// ReadCellPage skips unrequested length-prefixed values without loading them.
// The owner pins the store and published index until this read completes.
func (store *RowStore) ReadCellPage(ctx context.Context, index ProgressiveIndex, row, column, offset, limit int) (CellPage, error) {
	if row < 0 || row >= index.Rows || column < 0 {
		return CellPage{}, ErrCellPage
	}
	if store.slice != nil {
		mapped, err := store.slice.mapRows(index, []int{row})
		if err != nil {
			return CellPage{}, err
		}
		return store.slice.parent.ReadCellPage(ctx, store.slice.index, mapped[0], column, offset, limit)
	}
	begin, err := index.offset(row)
	if err != nil {
		return CellPage{}, err
	}
	end := index.IndexedBytes
	if row+1 < index.Rows {
		end, err = index.offset(row + 1)
		if err != nil {
			return CellPage{}, err
		}
	}
	if begin < 0 || end < begin || end > index.SizeBytes {
		return CellPage{}, ErrIndexStorage
	}
	return readStoredCellPage(ctx, store.reader, begin, end, column, offset, limit)
}

func readStoredCellPage(ctx context.Context, source io.ReaderAt, begin, end int64, column, offset, limit int) (CellPage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if column < 0 || offset < 0 || limit < 2 || limit > MaxCellPageUnits {
		return CellPage{}, ErrCellPage
	}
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
	columns, err := readLength()
	if err != nil {
		return CellPage{}, err
	}
	if columns > (end-position)/4 {
		return CellPage{}, ErrIndexStorage
	}
	if int64(column) >= columns {
		return ReadCellPage(ctx, strings.NewReader(""), 0, offset, limit)
	}
	for col := 0; col <= column; col++ {
		length, err := readLength()
		if err != nil {
			return CellPage{}, err
		}
		if length > end-position {
			return CellPage{}, ErrIndexStorage
		}
		if col == column {
			return ReadCellPage(ctx, io.NewSectionReader(input, position, length), length, offset, limit)
		}
		position += length
	}
	return CellPage{}, ErrIndexStorage
}
