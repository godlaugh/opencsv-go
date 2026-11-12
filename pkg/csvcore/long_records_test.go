package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestLongRecordsSeparateScanAndTransportBudgets(t *testing.T) {
	ctx := context.Background()
	long := "\u4e2d\U0001f680,\"quoted\"\n" + strings.Repeat("value", 1<<20) + "-tail"
	want := [][]string{{"id", "note", "tag"}, {"1", long, "keep"}, {"2", "short", "last"}}
	var data bytes.Buffer
	writer := csv.NewWriter(&data)
	if err := writer.WriteAll(want); err != nil {
		t.Fatal(err)
	}
	metadata := progressiveMetadata(data.String(), ',')
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(bytes.NewReader(data.Bytes())), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil || !index.Complete || index.Rows != len(want) {
		t.Fatal(index, err)
	}
	if _, err := ReadProgressiveWindow(ctx, bytes.NewReader(data.Bytes()), metadata, index, 1, 1); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal("transport budget changed", err)
	}
	count, err := ScanProgressiveWindow(ctx, bytes.NewReader(data.Bytes()), metadata, index, 0, 3, func(row int, record []string) error {
		if !reflect.DeepEqual(record, want[row]) {
			t.Fatalf("full scan differs at row %d", row)
		}
		return nil
	})
	if err != nil || count != 3 {
		t.Fatal(count, err)
	}
	record, err := ReadProgressiveRecord(ctx, bytes.NewReader(data.Bytes()), metadata, index, 1)
	if err != nil || !reflect.DeepEqual(record, want[1]) {
		t.Fatal("complete record differs", err)
	}
	values, used, err := ReadProgressiveCells(ctx, bytes.NewReader(data.Bytes()), metadata, index, []int{2, 1}, []int{2, 0}, 10)
	if err != nil || used != 10 || !reflect.DeepEqual(values, [][]string{{"last", "2"}, {"keep", "1"}}) {
		t.Fatal(values, used, err)
	}
	if _, _, err := ReadProgressiveCells(ctx, bytes.NewReader(data.Bytes()), metadata, index, []int{1}, []int{1}, MaxSelectedCellBytes); !errors.Is(err, ErrSelectedCellLimit) {
		t.Fatal("oversized copied value was accepted", err)
	}
	for _, limit := range []int64{1 << 20, 8 << 20} {
		_, err := BuildProgressiveIndex(ctx, io.NopCloser(bytes.NewReader(data.Bytes())), metadata, ProgressiveIndexOptions{MaxRecordBytes: limit}, nil)
		if limit < int64(len(long)) && !errors.Is(err, ErrIndexRecordLimit) || limit > int64(len(long)) && err != nil {
			t.Fatal("explicit caller budget", limit, err)
		}
	}
	malformed := "id,value\n1,\"" + strings.Repeat("x", 5<<20)
	partial, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(malformed)), progressiveMetadata(malformed, ','), ProgressiveIndexOptions{}, nil)
	var parseError *csv.ParseError
	if !errors.As(err, &parseError) || partial.Complete || partial.Rows != 1 {
		t.Fatal("malformed long record was published or reported as a size cap", partial, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	input := &cancelLongReader{Reader: bytes.NewReader(data.Bytes()), cancel: cancel}
	if _, err := ReadProgressiveRecord(cancelled, input, metadata, index, 1); !errors.Is(err, context.Canceled) || input.read > 2<<20 {
		t.Fatal("long record cancellation did not interrupt buffered parsing", input.read, err)
	}
}

type cancelLongReader struct {
	*bytes.Reader
	cancel context.CancelFunc
	read   int
}

func (reader *cancelLongReader) ReadAt(data []byte, offset int64) (int, error) {
	n, err := reader.Reader.ReadAt(data, offset)
	reader.read += n
	if reader.read >= 1<<20 {
		reader.cancel()
	}
	return n, err
}

func TestLongStoredRecordAndDecodedCSV(t *testing.T) {
	ctx := context.Background()
	want := []string{"first", strings.Repeat("\u4e2d,\"x\"\n", 1<<20), "last"}
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Append(ctx, want); err != nil {
		t.Fatal(err)
	}
	index, err := store.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Window(ctx, index, 0, 1); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal(err)
	}
	record, err := store.ReadRecord(ctx, index, 0)
	if err != nil || !reflect.DeepEqual(record, want) {
		t.Fatal("stored long record differs", err)
	}
	var input bytes.Buffer
	if err := csv.NewWriter(&input).WriteAll([][]string{want, {"tail"}}); err != nil {
		t.Fatal(err)
	}
	for _, encoding := range []EncodingInfo{{Name: EncodingUTF8}, {Name: EncodingUTF16LE, HasBOM: true}} {
		encoded, err := EncodeFromUTF8(input.Bytes(), encoding)
		if err != nil {
			t.Fatal(err)
		}
		stream, err := NewDecodedCSV(ctx, bytes.NewReader(encoded), FileMetadata{Encoding: encoding, Dialect: Dialect{Delimiter: ','}})
		if err != nil {
			t.Fatal(err)
		}
		record, err := stream.Read()
		if err != nil || !reflect.DeepEqual(record, want) {
			t.Fatal("decoded long record differs", encoding.Name, err)
		}
		record, err = stream.Read()
		if err != nil || !reflect.DeepEqual(record, []string{"tail"}) {
			t.Fatal(record, err)
		}
		if _, err = stream.Read(); !errors.Is(err, io.EOF) || stream.SourceBytesRead() != int64(len(encoded)) {
			t.Fatal("decoder did not consume exact source", err)
		}
	}
}
