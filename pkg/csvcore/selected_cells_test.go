package csvcore

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/csv"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestStoredSelectionSkipsLargeNeighboursAndPreservesColumnOrder(t *testing.T) {
	fields := []string{"\u4e2d\U0001f600\r\n<&>\x00", strings.Repeat("unselected", 1<<20), "tail"}
	var data bytes.Buffer
	_ = binary.Write(&data, binary.LittleEndian, uint32(len(fields)))
	for _, value := range fields {
		_ = binary.Write(&data, binary.LittleEndian, uint32(len(value)))
		data.WriteString(value)
	}
	probe := &cellReadProbe{ReaderAt: bytes.NewReader(data.Bytes())}
	want := []string{fields[2], fields[0], ""}
	budget := int64(len(fields[0]) + len(fields[2]))
	values, used, err := readStoredSelection(context.Background(), probe, 0, int64(data.Len()), []int{2, 0, 9}, []int{1, 0, 2}, budget)
	if err != nil || !reflect.DeepEqual(values, want) || used != budget || int64(probe.bytes) != budget+16 {
		t.Fatal(values, used, probe.bytes, err)
	}
	probe.bytes = 0
	if values, _, err = readStoredSelection(context.Background(), probe, 0, int64(data.Len()), []int{1}, []int{0}, MaxSelectedCellBytes); !errors.Is(err, ErrSelectedCellLimit) || values != nil || probe.bytes != 12 {
		t.Fatal("oversized selected field read before budget check", probe.bytes, err)
	}
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx := context.Background()
	for _, row := range [][]string{fields, nil, {"other", "", "end"}} {
		if err := store.Append(ctx, row); err != nil {
			t.Fatal(err)
		}
	}
	index, err := store.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.Window(ctx, index, 0, 1); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal("fixture must exceed the whole-row window budget", err)
	}
	rows, used, err := store.ReadSelectedCells(ctx, index, []int{2, 0, 1, 0}, []int{2, 0, 9}, budget*2+8)
	if err != nil || used != budget*2+8 || !reflect.DeepEqual(rows, [][]string{{"end", "other", ""}, want, {"", "", ""}, want}) {
		t.Fatal(rows, used, err)
	}
	if rows, _, err = store.ReadSelectedCells(ctx, index, []int{0, 0}, []int{0, 2}, budget*2-1); !errors.Is(err, ErrSelectedCellLimit) || rows != nil {
		t.Fatal("partial or over-budget result escaped", rows, err)
	}
	for _, row := range []int{-1, index.Rows} {
		if _, _, err := store.ReadSelectedCells(ctx, index, []int{row}, []int{0}, 10); err == nil {
			t.Fatal("unpublished row accepted", row)
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := store.ReadSelectedCells(ctx, index, []int{1}, []int{9}, 0); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestStoredQueryCellDoesNotInheritCopyBudget(t *testing.T) {
	ctx := context.Background()
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	value := strings.Repeat("x", 5<<20) + "\u4e2d\U0001f680\x00\n"
	if err := store.Append(ctx, []string{strings.Repeat("unselected", 1<<20), value, "tail"}); err != nil {
		t.Fatal(err)
	}
	index, err := store.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	got, err := store.ReadQueryCell(nil, index, 0, 1)
	if err != nil || got != value {
		t.Fatal("query value truncated", len(got), err)
	}
	if _, _, err := store.ReadSelectedCells(ctx, index, []int{0}, []int{1}, MaxSelectedCellBytes); !errors.Is(err, ErrSelectedCellLimit) {
		t.Fatal("copy guard weakened", err)
	}
	if got, err := store.ReadQueryCell(ctx, index, 0, 8); err != nil || got != "" {
		t.Fatal(got, err)
	}
	for _, cell := range [][2]int{{-1, 1}, {1, 1}, {0, -1}} {
		if _, err := store.ReadQueryCell(ctx, index, cell[0], cell[1]); err == nil {
			t.Fatal("invalid query cell", cell)
		}
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := store.ReadQueryCell(cancelled, index, 0, 1); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestSelectedCellValidationAndCorruptFraming(t *testing.T) {
	for _, test := range []struct {
		rows  int
		cols  []int
		bytes int64
	}{{0, []int{0}, 1}, {4097, []int{0}, 1}, {1, nil, 1}, {1, []int{-1}, 1}, {1, []int{1, 1}, 1},
		{1, []int{0}, -1}, {1, []int{0}, MaxSelectedCellBytes + 1}, {2501, []int{0, 1}, 1}} {
		if !errors.Is(ValidateCellSelection(test.rows, test.cols, test.bytes), ErrSelectedCellLimit) {
			t.Fatal(test)
		}
	}
	for _, data := range [][]byte{
		{}, {1, 0, 0, 0}, {2, 0, 0, 0, 0, 0, 0, 0}, {1, 0, 0, 0, 2, 0, 0, 0, 'x'},
		{1, 0, 0, 0, 1, 0, 0, 0, 0xff},
	} {
		if values, _, err := readStoredSelection(context.Background(), bytes.NewReader(data), 0, int64(len(data)), []int{0}, []int{0}, 100); err == nil || values != nil {
			t.Fatal("corrupt stored field returned", data, values, err)
		}
	}
}

func TestProgressiveSelectedCellsAcrossMappedWideRows(t *testing.T) {
	var data bytes.Buffer
	writer := csv.NewWriter(&data)
	for _, record := range [][]string{{"id", "ignored", "value"}, {"1", strings.Repeat("q", 900000), "\u4e2d\U0001f680\r\n\"quoted\""}, {"2"}} {
		if err := writer.Write(record); err != nil {
			t.Fatal(err)
		}
	}
	writer.Flush()
	metadata := FileMetadata{SizeBytes: int64(data.Len()), Encoding: EncodingInfo{Name: EncodingUTF8}, Dialect: Dialect{Delimiter: ','}}
	ctx := context.Background()
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(bytes.NewReader(data.Bytes())), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"", "2"}, {"\u4e2d\U0001f680\n\"quoted\"", "1"}, {"value", "id"}}
	budget := int64(0)
	for _, row := range want {
		for _, value := range row {
			budget += int64(len(value))
		}
	}
	values, used, err := ReadProgressiveCells(ctx, bytes.NewReader(data.Bytes()), metadata, index, []int{2, 1, 0}, []int{2, 0}, budget)
	if err != nil || used != budget || !reflect.DeepEqual(values, want) {
		t.Fatal(values, used, err)
	}
	if values, _, err = ReadProgressiveCells(ctx, bytes.NewReader(data.Bytes()), metadata, index, []int{2, 1, 0}, []int{2, 0}, budget-1); !errors.Is(err, ErrSelectedCellLimit) || values != nil {
		t.Fatal(values, err)
	}
}
