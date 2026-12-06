package csvcore

import (
	"bufio"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
)

type mappedSpan struct {
	first      int
	begin, end int64
}

type mappedPlan struct {
	order []int
	spans []mappedSpan
	bytes int64
}

// Plan only a bounded page, coalescing physical neighbours without changing the
// requested order. Neither gaps nor unpublished source bytes are read.
func planMappedRows(ctx context.Context, index ProgressiveIndex, rows []int) (mappedPlan, error) {
	plan := mappedPlan{}
	if err := ctx.Err(); err != nil {
		return plan, err
	}
	if len(rows) > MaxProgressiveWindowRows {
		return plan, ErrIndexWindowLimit
	}
	plan.order = make([]int, len(rows))
	for i, row := range rows {
		if row < 0 || row >= index.Rows {
			return mappedPlan{}, errors.New("mapped row is outside the published prefix")
		}
		plan.order[i] = i
	}
	sort.SliceStable(plan.order, func(i, j int) bool { return rows[plan.order[i]] < rows[plan.order[j]] })
	for pos := 0; pos < len(rows); {
		end := pos + 1
		for end < len(rows) && rows[plan.order[end]] == rows[plan.order[end-1]]+1 {
			end++
		}
		first, last := rows[plan.order[pos]], rows[plan.order[end-1]]
		begin, err := index.offset(first)
		if err != nil {
			return mappedPlan{}, err
		}
		finish := index.IndexedBytes
		if last+1 < index.Rows {
			finish, err = index.offset(last + 1)
			if err != nil {
				return mappedPlan{}, err
			}
		}
		if begin < 0 || finish < begin || finish > index.IndexedBytes || finish > index.SizeBytes {
			return mappedPlan{}, ErrIndexStorage
		}
		if finish-begin > MaxProgressiveWindowBytes-plan.bytes {
			return mappedPlan{}, ErrIndexWindowLimit
		}
		plan.bytes += finish - begin
		plan.spans = append(plan.spans, mappedSpan{first: first, begin: begin, end: finish})
		pos = end
	}
	return plan, ctx.Err()
}

type exactMappedReader struct{ contextReaderAt }

func (reader exactMappedReader) ReadAt(data []byte, offset int64) (int, error) {
	n, err := reader.contextReaderAt.ReadAt(data, offset)
	if n != len(data) && (err == nil || errors.Is(err, io.EOF)) {
		return n, ErrIndexSourceChanged
	}
	if n == len(data) && errors.Is(err, io.EOF) {
		err = nil
	}
	return n, err
}

func mappedRowsReader(ctx context.Context, source io.ReaderAt, plan mappedPlan, metadata *FileMetadata) (io.Reader, error) {
	var parts []io.Reader
	for _, span := range plan.spans {
		section := io.NewSectionReader(exactMappedReader{contextReaderAt{ctx: ctx, source: source}}, span.begin, span.end-span.begin)
		if metadata != nil && span.first == 0 {
			if _, err := skipProgressiveBOM(section, *metadata); err != nil {
				return nil, err
			}
		}
		parts = append(parts, section)
		if metadata != nil {
			// The source's last record may have no terminator. An empty line is
			// ignored by encoding/csv and keeps separately fetched spans apart.
			parts = append(parts, strings.NewReader("\n"))
		}
	}
	return io.MultiReader(parts...), nil
}

// ReadProgressiveRows decodes a bounded mapped page with one standard CSV parser.
// Records are returned in the requested order; the caller owns source and checks
// source identity before publishing them, just as for ReadProgressiveWindow.
func ReadProgressiveRows(ctx context.Context, source io.ReaderAt, metadata FileMetadata, index ProgressiveIndex, rows []int) ([][]string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ValidateProgressiveMetadata(metadata); err != nil {
		return nil, err
	}
	if index.SizeBytes != metadata.SizeBytes {
		return nil, ErrIndexSourceChanged
	}
	plan, err := planMappedRows(ctx, index, rows)
	if err != nil {
		return nil, err
	}
	input, err := mappedRowsReader(ctx, source, plan, &metadata)
	if err != nil {
		return nil, err
	}
	reader := csv.NewReader(bufio.NewReaderSize(input, 64<<10))
	reader.Comma, reader.FieldsPerRecord = metadata.Dialect.Delimiter, -1
	reader.ReuseRecord = true
	records := make([][]string, len(rows))
	// One field arena per page avoids a separate slice allocation for every row.
	fields := make([]string, 0, len(rows)*max(1, min(256, metadata.Dialect.EstimatedColumns)))
	for _, position := range plan.order {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			return nil, ErrIndexSourceChanged
		}
		if err != nil {
			return nil, fmt.Errorf("source row %d: %w", rows[position], err)
		}
		if err := validateProgressiveRecord(record); err != nil {
			return nil, err
		}
		start := len(fields)
		fields = append(fields, record...)
		records[position] = fields[start:len(fields):len(fields)]
	}
	if _, err := reader.Read(); !errors.Is(err, io.EOF) {
		if err == nil {
			err = ErrIndexSourceChanged
		}
		return nil, err
	}
	return records, ctx.Err()
}

// ReadRows uses the workbook's normalized store with the same bounded physical
// read plan. No worksheet XML is decoded again, and empty coordinate rows survive.
func (store *RowStore) ReadRows(ctx context.Context, index ProgressiveIndex, rows []int) ([][]string, error) {
	if store.slice != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(rows) > MaxProgressiveWindowRows {
			return nil, ErrIndexWindowLimit
		}
		mapped, err := store.slice.mapRows(index, rows)
		if err != nil {
			return nil, err
		}
		return store.slice.parent.ReadRows(ctx, store.slice.index, mapped)
	}
	plan, err := planMappedRows(ctx, index, rows)
	if err != nil {
		return nil, err
	}
	input, err := mappedRowsReader(ctx, store.reader, plan, nil)
	if err != nil {
		return nil, err
	}
	data := make([]byte, plan.bytes)
	if _, err := io.ReadFull(input, data); err != nil {
		return nil, err
	}
	decoded, err := decodeStoredRows(ctx, data, len(rows))
	if err != nil {
		return nil, err
	}
	records := make([][]string, len(rows))
	for i, position := range plan.order {
		records[position] = decoded[i]
	}
	return records, ctx.Err()
}
