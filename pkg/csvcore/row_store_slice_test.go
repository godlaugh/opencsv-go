package csvcore

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestRowStoreSheetSliceAllReadPathsAndOwnership(t *testing.T) {
	ctx := context.Background()
	parent, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	for _, row := range [][]string{{"id", "value"}, {"1", "unused"}, {"2", "a\r\nb"}, {"3", "tail"}} {
		if err := parent.Append(ctx, row); err != nil {
			t.Fatal(err)
		}
	}
	index, err := parent.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	view, err := parent.SheetSlice(index, 2, 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	vi := view.Snapshot()
	w, err := view.Window(ctx, vi, 0, 3)
	if err != nil || !reflect.DeepEqual(w.Rows, [][]string{{"id", "value"}, {"2", "a\r\nb"}, {"3", "tail"}}) || !reflect.DeepEqual(w.SourceRows, []int{0, 1, 2}) {
		t.Fatal(w, err)
	}
	r, err := view.ReadRows(ctx, vi, []int{2, 0, 1})
	if err != nil || r[0][0] != "3" || r[1][0] != "id" {
		t.Fatal(r, err)
	}
	r, _, err = view.ReadSelectedCells(ctx, vi, []int{2, 1}, []int{1}, 100)
	if err != nil || r[1][0] != "a\r\nb" {
		t.Fatal(r, err)
	}
	value, err := view.ReadQueryCell(ctx, vi, 2, 1)
	if err != nil || value != "tail" {
		t.Fatal(value, err)
	}
	page, err := view.ReadCellPage(ctx, vi, 2, 1, 0, 2)
	if err != nil || page.Value != "ta" || !page.More {
		t.Fatal(page, err)
	}
	display, _, err := view.DisplayRows(ctx, vi, []int{0, 1, 2}, 8192)
	if err != nil || len(display.Rows) != 3 {
		t.Fatal(display, err)
	}
	if _, _, err := view.ReadSelectedCells(ctx, vi, []int{1}, []int{1}, 1); err == nil {
		t.Fatal("budget bypassed")
	}
	if _, err := view.ReadRecord(ctx, vi, 3); err == nil {
		t.Fatal("invalid row accepted")
	}
	if _, err := view.ReadRows(ctx, vi, make([]int, MaxProgressiveWindowRows+1)); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal("row limit bypassed", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := view.ReadRows(cancelled, vi, []int{1}); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation ignored", err)
	}
	if _, err := view.ReadCellPage(ctx, vi, -1, 0, 0, 2); !errors.Is(err, ErrCellPage) {
		t.Fatal("invalid page error", err)
	}
	if err := view.Append(ctx, []string{"bad"}); !errors.Is(err, ErrIndexStorage) {
		t.Fatal(err)
	}
	if err := view.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := view.ReadRecord(ctx, vi, 1); err == nil {
		t.Fatal("closed slice readable")
	}
	if row, err := parent.ReadRecord(ctx, index, 2); err != nil || row[0] != "2" {
		t.Fatal("slice closed its parent", row, err)
	}
}
