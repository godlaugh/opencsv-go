package csvcore

import (
	"context"
	"encoding/csv"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

type mappedTestReader struct {
	reader io.ReaderAt
	reads  int
	bytes  int
	cancel context.CancelFunc
}

func (reader *mappedTestReader) ReadAt(data []byte, offset int64) (int, error) {
	reader.reads++
	n, err := reader.reader.ReadAt(data, offset)
	reader.bytes += n
	if reader.cancel != nil {
		reader.cancel()
	}
	return n, err
}

func TestProgressiveMappedRowsPreserveOrderAndPublishedBounds(t *testing.T) {
	for _, input := range []struct {
		data string
		sep  rune
	}{
		{"id,note\n1,\"x,y\"\n2,\"line\nbreak\"\n3,\"say \"\"yes\"\"\"\n4,last", ','},
		{"\ufeffid,note\r\n\r\n1,\"a\rb\"\r\n2,\"line\r\nbreak\"\r\n3\r\n4,\"\u4e2d\u6587\"", ','},
		{"\n1\t\"x\ty\"\n2\t\n\n3\tlast", '\t'},
	} {
		oracle := csv.NewReader(strings.NewReader(strings.TrimPrefix(input.data, "\ufeff")))
		oracle.Comma, oracle.FieldsPerRecord = input.sep, -1
		want, err := oracle.ReadAll()
		if err != nil {
			t.Fatal(err)
		}
		metadata := progressiveMetadata(input.data, input.sep)
		offsets, err := NewPagedOffsets(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = offsets.Close() })
		verify := func(index ProgressiveIndex) error {
			if index.Rows == 0 {
				return nil
			}
			ids := []int{index.Rows - 1, 0, index.Rows / 2, index.Rows - 1}
			bounded := &boundedReaderAt{reader: strings.NewReader(input.data), end: index.IndexedBytes}
			actual, err := ReadProgressiveRows(context.Background(), bounded, metadata, index, ids)
			if err != nil {
				t.Fatalf("prefix=%+v ids=%v: %v", index, ids, err)
			}
			for position, id := range ids {
				if !reflect.DeepEqual(actual[position], want[id]) {
					t.Fatalf("mapped row %d = %q, want %q", id, actual[position], want[id])
				}
			}
			return nil
		}
		index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(input.data)), metadata,
			ProgressiveIndexOptions{PublishBytes: 1, OffsetStore: offsets}, verify)
		if err != nil {
			t.Fatal(err)
		}
		_ = verify(index)
		ids := make([]int, index.Rows)
		for i := range ids {
			ids[i] = index.Rows - i - 1
		}
		reader := &mappedTestReader{reader: strings.NewReader(input.data)}
		actual, err := ReadProgressiveRows(context.Background(), reader, metadata, index, ids)
		if err != nil || len(actual) != len(ids) || reader.bytes != len(input.data) || reader.reads > 2 {
			t.Fatalf("reverse contiguous page was not coalesced: reads=%d bytes=%d err=%v", reader.reads, reader.bytes, err)
		}
		for position, id := range ids {
			if !reflect.DeepEqual(actual[position], want[id]) {
				t.Fatal("coalescing changed visible order")
			}
		}
	}
}

func TestProgressiveMappedRowsLimitsCancellationAndTruncation(t *testing.T) {
	data := "id,note\n1,first\n2,last"
	metadata := progressiveMetadata(data, ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, ids := range [][]int{{-1}, {index.Rows}, make([]int, MaxProgressiveWindowRows+1)} {
		reader := &mappedTestReader{reader: strings.NewReader(data)}
		if _, err := ReadProgressiveRows(context.Background(), reader, metadata, index, ids); err == nil || reader.reads != 0 {
			t.Fatal("invalid mapping read source bytes", ids, err)
		}
	}
	for _, during := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		reader := &mappedTestReader{reader: strings.NewReader(data)}
		if during {
			reader.cancel = cancel
		} else {
			cancel()
		}
		actual, err := ReadProgressiveRows(ctx, reader, metadata, index, []int{2, 0})
		cancel()
		if !errors.Is(err, context.Canceled) || actual != nil || (!during && reader.reads != 0) {
			t.Fatal("cancelled mapping published data", actual, err)
		}
	}
	if actual, err := ReadProgressiveRows(context.Background(), strings.NewReader(data[:len(data)-1]), metadata, index, []int{2}); !errors.Is(err, ErrIndexSourceChanged) || actual != nil {
		t.Fatal("truncation returned a plausible shortened cell", actual, err)
	}
	badUTF8 := strings.Replace(data, "first", "f\xffrst", 1)
	if _, err := ReadProgressiveRows(context.Background(), strings.NewReader(badUTF8), metadata, index, []int{1}); !errors.Is(err, ErrProgressiveFormat) {
		t.Fatal("invalid UTF-8 admitted", err)
	}
	large := strings.Repeat(strings.Repeat("x", 900000)+"\n", 5)
	metadata = progressiveMetadata(large, ',')
	index, err = BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(large)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reader := &mappedTestReader{reader: strings.NewReader(large)}
	if _, err := ReadProgressiveRows(context.Background(), reader, metadata, index, []int{4, 2, 0, 3, 1}); !errors.Is(err, ErrIndexWindowLimit) || reader.reads != 0 {
		t.Fatal("over-budget mapped page read source", reader.reads, err)
	}
	if actual, err := ReadProgressiveRows(context.Background(), reader, metadata, index, []int{4}); err != nil || len(actual[0][0]) != 900000 {
		t.Fatal("smaller page cannot retry byte budget", err)
	}
	bytesBefore := reader.bytes
	if actual, err := ReadProgressiveRows(context.Background(), reader, metadata, index, []int{4, 0}); err != nil || len(actual) != 2 || reader.bytes-bytesBefore != 1800002 {
		t.Fatal("sparse mapped page read its unselected gap", reader.bytes-bytesBefore, err)
	}
}

func TestRowStoreMappedRowsPreserveSparseCellsAndSnapshots(t *testing.T) {
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx := context.Background()
	want := [][]string{{"id", "value"}, {}, {"", ""}, {"3", "a\r\nb\r\"\t\u4e2d\u6587"}}
	for _, record := range want {
		if err := store.Append(ctx, record); err != nil {
			t.Fatal(err)
		}
	}
	prefix, err := store.Publish(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Append(ctx, []string{"not in old snapshot"}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Publish(ctx, true); err != nil {
		t.Fatal(err)
	}
	ids := []int{3, 1, 0, 2, 1}
	actual, err := store.ReadRows(ctx, prefix, ids)
	if err != nil {
		t.Fatal(err)
	}
	for position, id := range ids {
		if !reflect.DeepEqual(actual[position], want[id]) {
			t.Fatalf("worksheet row %d = %q, want %q", id, actual[position], want[id])
		}
	}
	if _, err := store.ReadRows(ctx, prefix, []int{4}); err == nil {
		t.Fatal("old snapshot exposed new row")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := store.ReadRows(cancelled, prefix, ids); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
