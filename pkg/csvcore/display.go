package csvcore

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

// DisplayCell identifies a shortened value by its position in the returned rows.
// Display fragments must never be used as query keys or clipboard values.
type DisplayCell struct {
	Row    int `json:"row"`
	Column int `json:"column"`
}

func displayRecord(record []string, row int) ([]string, []DisplayCell) {
	limit := min(4096, (16<<10)/max(1, len(record)))
	values := make([]string, len(record))
	var shortened []DisplayCell
	for column, value := range record {
		end := min(len(value), limit)
		for end > 0 && end < len(value) && !utf8.RuneStart(value[end]) {
			end--
		}
		if end < len(value) {
			values[column] = value[:end] + "..."
			shortened = append(shortened, DisplayCell{Row: row, Column: column})
		} else {
			// A short cell can otherwise retain the backing string of a huge CSV row.
			values[column] = strings.Clone(value)
		}
	}
	return values, shortened
}

func readDisplayRows(ctx context.Context, rows []int, budget int, read func([]int) ([][]string, error), readRecord func(int) ([]string, error)) (RecordWindow, []string, error) {
	window := RecordWindow{Rows: [][]string{}, SourceRows: []int{}}
	if len(rows) > MaxProgressiveWindowRows || budget <= 4096 {
		return window, nil, ErrIndexWindowLimit
	}
	used := 4096 // Reserve envelope, row coordinates and status metadata.
	var first []string
	for position := 0; position < len(rows); {
		if err := ctx.Err(); err != nil {
			return RecordWindow{}, nil, err
		}
		count := len(rows) - position
		var records [][]string
		var err error
		for {
			records, err = read(rows[position : position+count])
			if !errors.Is(err, ErrIndexWindowLimit) || count == 1 {
				break
			}
			count = max(1, count/2)
		}
		if errors.Is(err, ErrIndexWindowLimit) && count == 1 {
			var record []string
			record, err = readRecord(rows[position])
			records = [][]string{record}
		}
		if err != nil {
			return RecordWindow{}, nil, err
		}
		if len(records) != count {
			return RecordWindow{}, nil, ErrIndexSourceChanged
		}
		for _, record := range records {
			values, shortened := displayRecord(record, len(window.Rows))
			encoded, err := json.Marshal(values)
			if err != nil {
				return RecordWindow{}, nil, err
			}
			cost := len(encoded) + len(shortened)*64 + 32
			if used+cost > budget {
				if len(window.Rows) == 0 {
					return RecordWindow{}, nil, ErrIndexWindowLimit
				}
				return window, first, nil
			}
			if len(window.Rows) == 0 && rows[0] == 0 {
				first = append([]string(nil), record...)
			}
			if position == 1 && rows[0] == 0 && rows[1] == 1 {
				window.DetectedHeader = inferHeaderRecords([][]string{first, record})
			}
			used += cost
			window.Rows = append(window.Rows, values)
			window.SourceRows = append(window.SourceRows, rows[position])
			window.TruncatedCells = append(window.TruncatedCells, shortened...)
			position++
		}
	}
	return window, first, ctx.Err()
}

func ReadProgressiveDisplayRows(ctx context.Context, source io.ReaderAt, metadata FileMetadata, index ProgressiveIndex, rows []int, budget int) (RecordWindow, []string, error) {
	return readDisplayRows(ctx, rows, budget, func(ids []int) ([][]string, error) {
		return ReadProgressiveRows(ctx, source, metadata, index, ids)
	}, func(row int) ([]string, error) {
		return ReadProgressiveRecord(ctx, source, metadata, index, row)
	})
}

func (store *RowStore) DisplayRows(ctx context.Context, index ProgressiveIndex, rows []int, budget int) (RecordWindow, []string, error) {
	return readDisplayRows(ctx, rows, budget, func(ids []int) ([][]string, error) {
		return store.ReadRows(ctx, index, ids)
	}, func(row int) ([]string, error) {
		return store.ReadRecord(ctx, index, row)
	})
}

func DisplayRowRange(index ProgressiveIndex, start, count int) []int {
	rows := make([]int, 0, max(0, min(count, index.Rows-start)))
	for row := max(0, start); row < index.Rows && len(rows) < count; row++ {
		rows = append(rows, row)
	}
	return rows
}
