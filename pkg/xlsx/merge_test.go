package xlsx

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestMatchingSheetsAndMergedWalk(t *testing.T) {
	data, err := EncodeWorkbookSheets([]WorkbookSheet{
		{Name: "First", Records: [][]string{{"id", "value"}, {"1", "a"}}},
		{Name: "Different", Records: [][]string{{"value", "id"}, {"b", "2"}}},
		{Name: "Second", Records: [][]string{{"id", "value", ""}, {"3", "c"}, {"4", "d"}}},
		{Name: "Case", Records: [][]string{{"ID", "value"}}},
		{Name: "Interior", Records: [][]string{{"id", "", "value"}}},
		{Name: "Empty", Records: [][]string{{"", ""}}},
		{Name: "HeaderOnly", Records: [][]string{{"id", "value"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	sheets, err := book.MatchingSheets(context.Background(), DecodeOptions{SheetIndex: 3})
	if err != nil || len(sheets) != 3 || sheets[0].Index != 1 || sheets[1].Index != 3 || sheets[2].Index != 7 {
		t.Fatal(sheets, err)
	}
	var rows []StreamRow
	err = book.WalkSheets(context.Background(), sheets, "raw", func(row StreamRow) error { rows = append(rows, row); return nil })
	if err != nil || len(rows) != 4 {
		t.Fatal(rows, err)
	}
	for i, want := range []string{"id", "1", "3", "4"} {
		if rows[i].Index != i || rows[i].Values[0] != want {
			t.Fatal(rows)
		}
		if i > 0 && rows[i].ProcessedBytes < rows[i-1].ProcessedBytes {
			t.Fatal("progress regressed")
		}
	}
	size, err := book.SheetsBytes(sheets)
	if err != nil || size <= rows[len(rows)-1].ProcessedBytes {
		t.Fatal(size, err)
	}
	for _, count := range []int{1, 2, 3} {
		seen := 0
		err = book.WalkSheets(context.Background(), sheets, "raw", func(StreamRow) error {
			seen++
			if seen == count {
				return ErrStopRows
			}
			return nil
		})
		if err != nil || seen != count {
			t.Fatal("stop continued to next sheet", seen, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := book.MatchingSheets(ctx, DecodeOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err := book.WalkSheets(ctx, sheets, "raw", func(StreamRow) error { t.Fatal("cancelled callback"); return nil }); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for _, index := range []int{2, 4, 5, 6} {
		got, err := book.MatchingSheets(context.Background(), DecodeOptions{SheetIndex: index})
		if err != nil || len(got) != 1 || got[0].Index != index {
			t.Fatal(got, err)
		}
	}
}

func TestMergedWalkSparseCoordinatesAndErrors(t *testing.T) {
	parts := streamTestParts()
	parts["xl/worksheets/sheet2.xml"] = `<worksheet><sheetData><row r="1"><c r="B1" t="s"><v>0</v></c></row><row r="4"><c r="A4"><v>99</v></c></row></sheetData></worksheet>`
	data := zippedWorkbook(t, parts)
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	sheets, err := book.MatchingSheets(context.Background(), DecodeOptions{})
	if err != nil || len(sheets) != 2 {
		t.Fatal(sheets, err)
	}
	var indices []int
	err = book.WalkSheets(context.Background(), sheets, "raw", func(row StreamRow) error { indices = append(indices, row.Index); return nil })
	if err != nil || !reflect.DeepEqual(indices, []int{0, 2, 5}) {
		t.Fatal(indices, err)
	}
	sentinel := errors.New("consumer failed")
	if err := book.WalkSheets(context.Background(), sheets, "raw", func(StreamRow) error { return sentinel }); !errors.Is(err, sentinel) {
		t.Fatal(err)
	}
}
