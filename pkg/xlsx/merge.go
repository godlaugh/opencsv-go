package xlsx

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
)

// MatchingSheets compares complete first-row values, in column order. Empty
// trailing cells are formatting artifacts; interior blanks remain significant.
func (book *StreamWorkbook) MatchingSheets(ctx context.Context, options DecodeOptions) ([]WorksheetInfo, error) {
	selected, err := book.SelectSheet(options)
	if err != nil {
		return nil, err
	}
	header := func(sheet WorksheetInfo) ([]string, error) {
		var values []string
		err := book.WalkSheet(ctx, DecodeOptions{SheetIndex: sheet.Index, NumberFormatRegion: options.NumberFormatRegion}, func(row StreamRow) error {
			if row.Index == 0 {
				values = row.Values
			}
			return ErrStopRows
		})
		for len(values) > 0 && values[len(values)-1] == "" {
			values = values[:len(values)-1]
		}
		return values, err
	}
	want, err := header(selected)
	if err != nil {
		return nil, err
	}
	if len(want) == 0 {
		return []WorksheetInfo{selected}, nil
	}
	var matched []WorksheetInfo
	for _, sheet := range book.Sheets {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if sheet.Index == selected.Index {
			matched = append(matched, sheet)
			continue
		}
		values, err := header(sheet)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", sheet.Name, err)
		}
		if slices.Equal(want, values) {
			matched = append(matched, sheet)
		}
	}
	return matched, nil
}

func (book *StreamWorkbook) SheetsBytes(sheets []WorksheetInfo) (int64, error) {
	var total int64
	for _, sheet := range sheets {
		size, err := book.SheetBytes(DecodeOptions{SheetIndex: sheet.Index})
		if err != nil {
			return 0, err
		}
		if size > math.MaxInt64-total {
			return 0, errors.New("worksheet sizes overflow")
		}
		total += size
	}
	return total, nil
}

// WalkSheets streams a logical source with one header and contiguous sheet
// ranges. Sparse rows within each sheet retain their positions; values are never
// accumulated for the full workbook. ErrStopRows stops the entire merged walk.
func (book *StreamWorkbook) WalkSheets(ctx context.Context, sheets []WorksheetInfo, region string, visit func(StreamRow) error) error {
	return book.WalkSheetRanges(ctx, sheets, region, visit, nil)
}

type SheetRange struct {
	Sheet                                                   WorksheetInfo
	Start, Rows, Columns                                    int
	MissingFormulaCaches, AmbiguousNumberFormats, WorkBytes int64
}

// finished is called only after the entire sheet has been decoded successfully.
func (book *StreamWorkbook) WalkSheetRanges(ctx context.Context, sheets []WorksheetInfo, region string, visit func(StreamRow) error, finished func(SheetRange)) error {
	var rowOffset int
	var byteOffset int64
	for i, sheet := range sheets {
		span := SheetRange{Sheet: sheet, Start: rowOffset}
		rows, stopped := 0, false
		err := book.WalkSheet(ctx, DecodeOptions{SheetIndex: sheet.Index, NumberFormatRegion: region}, func(row StreamRow) error {
			rows = row.Index + 1
			span.Columns = max(span.Columns, len(row.Values))
			span.MissingFormulaCaches += int64(len(row.MissingFormulaCache))
			span.AmbiguousNumberFormats += row.AmbiguousNumberFormats
			if i > 0 && row.Index == 0 {
				return nil
			}
			local := row.Index
			if i > 0 {
				local--
			}
			if local > math.MaxInt-rowOffset {
				return errors.New("merged row count overflow")
			}
			row.Index = rowOffset + local
			row.ProcessedBytes += byteOffset
			err := visit(row)
			stopped = errors.Is(err, ErrStopRows)
			return err
		})
		if err != nil || stopped {
			return err
		}
		span.Rows = rows
		if i > 0 {
			rows = max(0, rows-1)
		}
		if rows > math.MaxInt-rowOffset {
			return errors.New("merged row count overflow")
		}
		rowOffset += rows
		size, err := book.SheetBytes(DecodeOptions{SheetIndex: sheet.Index})
		if err != nil {
			return err
		}
		if size > math.MaxInt64-byteOffset {
			return errors.New("worksheet sizes overflow")
		}
		byteOffset += size
		span.WorkBytes = size
		if finished != nil {
			finished(span)
		}
	}
	return nil
}
