package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type countedIndexSource struct {
	reader io.Reader
	chunk  int
	reads  int
	bytes  int
	closed atomic.Int32
}

func (r *countedIndexSource) Read(p []byte) (int, error) {
	r.reads++
	if r.chunk > 0 && len(p) > r.chunk {
		p = p[:r.chunk]
	}
	n, err := r.reader.Read(p)
	r.bytes += n
	return n, err
}

func (r *countedIndexSource) Close() error { r.closed.Add(1); return nil }

func progressiveMetadata(data string, delimiter rune) FileMetadata {
	encoding := EncodingUTF8
	if strings.HasPrefix(data, "\ufeff") {
		encoding = EncodingUTF8BOM
	}
	return FileMetadata{SizeBytes: int64(len(data)), Encoding: EncodingInfo{Name: encoding},
		LineEnding: LineEndingInfo{Name: LineEndingLF},
		Dialect:    Dialect{Delimiter: delimiter, QuoteChar: `"`, QuoteEscape: QuoteEscapeDouble}}
}

func TestProgressiveIndexChunkBoundariesAndPartialWindows(t *testing.T) {
	for _, input := range []struct {
		name, data string
		delimiter  rune
	}{
		{"empty", "", ','},
		{"lf", "id,note\n1,\"line\nbreak\"\n2,\"say \"\"yes\"\"\"\n3,last\n", ','},
		{"eof", "id,note\n1,plain\n2,\"last\"", ','},
		{"crlf", "id,note\r\n1,\"line\r\nbreak\"\r\n2,\"x,y\"\r\n", ','},
		{"quoted-cr-data", "id,note\n1,\"a\rb\"\n", ','},
		{"bom", "\ufeff\"id\",note\r\n1,\"\u4e2d\u6587\"\r\n2,last", ','},
		{"ragged", "id,note\n1\n2,second,extra\n3,\n", ','},
		{"no-header-tsv", "1\t\"x\ty\"\n2\t\"\u4e2d\u6587\"\n", '\t'},
		{"blank-lines", "\n\r\nid,name\n\n1,Ada\n\n2,Bob\n\n", ','},
	} {
		t.Run(input.name, func(t *testing.T) {
			oracle := csv.NewReader(strings.NewReader(strings.TrimPrefix(input.data, "\ufeff")))
			oracle.Comma, oracle.FieldsPerRecord = input.delimiter, -1
			want, err := oracle.ReadAll()
			if err != nil {
				t.Fatal(err)
			}
			for chunk := 1; chunk <= max(1, len(input.data)); chunk++ {
				source := &countedIndexSource{reader: strings.NewReader(input.data), chunk: chunk}
				metadata := progressiveMetadata(input.data, input.delimiter)
				var previous ProgressiveIndex
				var saved []ProgressiveIndex
				index, err := BuildProgressiveIndex(context.Background(), source, metadata,
					ProgressiveIndexOptions{PublishBytes: 1}, func(index ProgressiveIndex) error {
						if index.Rows < previous.Rows || index.ProcessedBytes < previous.ProcessedBytes ||
							index.IndexedBytes < previous.IndexedBytes || index.IndexedBytes > index.ProcessedBytes ||
							index.ProcessedBytes > metadata.SizeBytes {
							t.Fatalf("non-monotonic index: %+v -> %+v", previous, index)
						}
						previous = index
						saved = append(saved, index)
						assertProgressiveWindows(t, input.data, metadata, index, want)
						return nil
					})
				if err != nil {
					t.Fatalf("chunk=%d: %v", chunk, err)
				}
				if !index.Complete || index.Rows != len(want) || index.ProcessedBytes != int64(len(input.data)) || source.closed.Load() != 1 {
					t.Fatalf("chunk=%d index=%+v closes=%d", chunk, index, source.closed.Load())
				}
				// Published snapshots stay readable after later appends, without copying offsets.
				for _, snapshot := range saved {
					assertProgressiveWindows(t, input.data, metadata, snapshot, want)
				}
			}
		})
	}
}

type boundedReaderAt struct {
	reader *strings.Reader
	end    int64
	bytes  int
}

func (r *boundedReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	if offset < 0 || offset+int64(len(p)) > r.end {
		return 0, errors.New("read past published boundary")
	}
	n, err := r.reader.ReadAt(p, offset)
	r.bytes += n
	return n, err
}

func assertProgressiveWindows(t *testing.T, data string, metadata FileMetadata, index ProgressiveIndex, want [][]string) {
	t.Helper()
	for _, start := range []int{0, index.Rows / 2, max(0, index.Rows-1), index.Rows, index.Rows + 1} {
		reader := &boundedReaderAt{reader: strings.NewReader(data), end: index.IndexedBytes}
		window, err := ReadProgressiveWindow(context.Background(), reader, metadata, index, start, 2)
		if err != nil {
			t.Fatalf("start=%d index=%+v: %v", start, index, err)
		}
		end := min(index.Rows, start+2)
		if start < index.Rows {
			if !reflect.DeepEqual(window.Rows, want[start:end]) {
				t.Fatalf("rows=%#v want=%#v", window.Rows, want[start:end])
			}
			for n, row := range window.SourceRows {
				if row != start+n {
					t.Fatalf("source rows=%v", window.SourceRows)
				}
			}
		} else if len(window.Rows) != 0 || reader.bytes != 0 {
			t.Fatalf("unpublished range read data: %+v", window)
		}
		if window.TotalRows != index.Rows || window.TotalRowsFinal != index.Complete || window.Pending != (!index.Complete && start+2 > index.Rows) {
			t.Fatalf("window=%+v index=%+v", window, index)
		}
		var scanned [][]string
		n, err := ScanProgressiveWindow(context.Background(), reader, metadata, index, start, 2, func(row int, record []string) error {
			if row != start+len(scanned) {
				t.Fatalf("scan source row %d", row)
			}
			scanned = append(scanned, append([]string(nil), record...))
			return nil
		})
		if err != nil || n != len(window.Rows) || (n > 0 && !reflect.DeepEqual(scanned, window.Rows)) {
			t.Fatalf("scan=%v rows=%d window=%v error=%v", scanned, n, window.Rows, err)
		}
	}
}

func TestProgressiveScanStopsAtCallbackErrorAndCancellation(t *testing.T) {
	data := "id,value\n1,first\n2,last\n"
	metadata := progressiveMetadata(data, ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := errors.New("stop visitor")
	n, err := ScanProgressiveWindow(context.Background(), strings.NewReader(data), metadata, index, 0, 3, func(row int, record []string) error {
		if row == 1 {
			return want
		}
		return nil
	})
	if n != 1 || !errors.Is(err, want) {
		t.Fatal(n, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n, err = ScanProgressiveWindow(ctx, strings.NewReader(data), metadata, index, 0, 3, func(int, []string) error {
		cancel()
		return nil
	})
	if n != 1 || !errors.Is(err, context.Canceled) {
		t.Fatal(n, err)
	}
}

func TestProgressiveIndexResourceAndParseFailuresRetainOnlyValidPrefix(t *testing.T) {
	for _, input := range []struct {
		name, data string
		options    ProgressiveIndexOptions
		wantRows   int
		wantErr    error
	}{
		{"offset-budget", "a\nb\nc\nd\n", ProgressiveIndexOptions{MaxOffsetBytes: 24}, 3, ErrIndexOffsetLimit},
		{"long-record", "a\n" + strings.Repeat("x", 1000), ProgressiveIndexOptions{MaxRecordBytes: 16}, 1, ErrIndexRecordLimit},
		{"long-quoted-record", "a\n\"" + strings.Repeat("x\n", 500), ProgressiveIndexOptions{MaxRecordBytes: 16}, 1, ErrIndexRecordLimit},
		{"bad-quote", "a\n\"unterminated", ProgressiveIndexOptions{}, 1, csv.ErrQuote},
		{"bare-quote", "a\nb\"c\n", ProgressiveIndexOptions{}, 1, csv.ErrBareQuote},
		{"invalid-utf8", "a\n\xff\n", ProgressiveIndexOptions{}, 1, ErrProgressiveFormat},
	} {
		t.Run(input.name, func(t *testing.T) {
			source := &countedIndexSource{reader: strings.NewReader(input.data), chunk: 1}
			index, err := BuildProgressiveIndex(context.Background(), source, progressiveMetadata(input.data, ','), input.options, nil)
			if !errors.Is(err, input.wantErr) || index.Rows != input.wantRows || index.Complete || source.closed.Load() != 1 {
				t.Fatalf("index=%+v err=%v closes=%d", index, err, source.closed.Load())
			}
			if input.options.MaxOffsetBytes > 0 && index.OffsetBytes > input.options.MaxOffsetBytes {
				t.Fatal("offset allocation exceeded budget")
			}
			if input.options.MaxRecordBytes > 0 && int64(source.bytes) > index.IndexedBytes+input.options.MaxRecordBytes+1 {
				t.Fatal("read entire oversized record")
			}
		})
	}
}

func TestProgressiveIndexRejectsUnsupportedMetadataBeforeReading(t *testing.T) {
	base := progressiveMetadata("a\nb\n", ',')
	for _, change := range []func(*FileMetadata){
		func(m *FileMetadata) { m.Encoding.Name = EncodingUTF16LE },
		func(m *FileMetadata) { m.Dialect.Delimiter = ';' },
		func(m *FileMetadata) { m.Dialect.QuoteChar = "'" },
		func(m *FileMetadata) { m.Dialect.QuoteEscape = QuoteEscapeBackslash },
		func(m *FileMetadata) { m.LineEnding.Name = LineEndingCR },
	} {
		metadata := base
		change(&metadata)
		source := &countedIndexSource{reader: strings.NewReader("a\nb\n")}
		_, err := BuildProgressiveIndex(context.Background(), source, metadata, ProgressiveIndexOptions{}, nil)
		if !errors.Is(err, ErrProgressiveFormat) || source.reads != 0 || source.closed.Load() != 1 {
			t.Fatalf("reads=%d err=%v", source.reads, err)
		}
	}
}

type blockedIndexSource struct {
	prefix  []byte
	blocked chan struct{}
	closed  chan struct{}
	once    sync.Once
	closes  atomic.Int32
}

func (r *blockedIndexSource) Read(p []byte) (int, error) {
	if len(r.prefix) > 0 {
		n := copy(p, r.prefix)
		r.prefix = r.prefix[n:]
		return n, nil
	}
	r.once.Do(func() { close(r.blocked) })
	<-r.closed
	return 0, io.ErrClosedPipe
}
func (r *blockedIndexSource) Close() error {
	if r.closes.Add(1) == 1 {
		close(r.closed)
	}
	return nil
}

func TestProgressiveIndexCancellationClosesBlockedOwnedReader(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	source := &blockedIndexSource{prefix: []byte("id,name\n1,Ada\n"), blocked: make(chan struct{}), closed: make(chan struct{})}
	metadata := progressiveMetadata("id,name\n1,Ada\n2,Bob\n", ',')
	done := make(chan struct{})
	var index ProgressiveIndex
	var err error
	go func() {
		defer close(done)
		index, err = BuildProgressiveIndex(ctx, source, metadata, ProgressiveIndexOptions{PublishBytes: 1}, nil)
	}()
	select {
	case <-source.blocked:
	case <-time.After(time.Second):
		t.Fatal("reader did not reach barrier")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancel did not terminate worker")
	}
	if !errors.Is(err, context.Canceled) || index.Rows != 2 || index.Complete || source.closes.Load() != 1 {
		t.Fatalf("index=%+v err=%v closes=%d", index, err, source.closes.Load())
	}
}

func TestProgressiveIndexPreviewLimitAndSnapshotStorage(t *testing.T) {
	data := strings.Repeat("1,value\n", 20000)
	metadata := progressiveMetadata(data, ',')
	source := &countedIndexSource{reader: strings.NewReader(data)}
	index, err := BuildProgressiveIndex(context.Background(), source, metadata, ProgressiveIndexOptions{MaxRows: 3}, nil)
	if err != nil || index.Complete || index.Rows != 3 || source.bytes >= len(data) {
		t.Fatalf("index=%+v reads=%d err=%v", index, source.bytes, err)
	}
	encoded, err := json.Marshal(index)
	if err != nil || bytes.Contains(encoded, []byte("offsets")) || len(encoded) > 1024 {
		t.Fatalf("non-compact status=%s err=%v", encoded, err)
	}
	window, err := ReadProgressiveWindow(context.Background(), strings.NewReader(data), metadata, index, 2, 5)
	if err != nil || !window.Pending || len(window.Rows) != 1 || window.TotalRowsFinal {
		t.Fatalf("window=%+v err=%v", window, err)
	}
}

func TestProgressiveIndexSourceLengthMustMatch(t *testing.T) {
	for _, size := range []int64{2, 10} {
		metadata := progressiveMetadata("a\nb\n", ',')
		metadata.SizeBytes = size
		index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader("a\nb\n")), metadata, ProgressiveIndexOptions{}, nil)
		if !errors.Is(err, ErrIndexSourceChanged) || index.Complete {
			t.Fatalf("size=%d index=%+v err=%v", size, index, err)
		}
	}
}

func TestProgressiveWindowCancellationAndLimitsDoNotRead(t *testing.T) {
	data := "id,name\n1,Ada\n"
	metadata := progressiveMetadata(data, ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reader := &boundedReaderAt{reader: strings.NewReader(data), end: int64(len(data))}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := ReadProgressiveWindow(ctx, reader, metadata, index, 0, 1); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := ReadProgressiveWindow(context.Background(), reader, metadata, index, 0, MaxProgressiveWindowRows+1); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal(err)
	}
	if reader.bytes != 0 {
		t.Fatal("rejected window performed I/O")
	}
}

func TestProgressiveIndexConcurrentSnapshotsShareAppendOnlyBlocks(t *testing.T) {
	data := strings.Repeat("1,value\n", 40000)
	metadata := progressiveMetadata(data, ',')
	snapshots := make(chan ProgressiveIndex, 4)
	done := make(chan error, 1)
	var firstBlock *int64
	go func() {
		for index := range snapshots {
			if index.Rows == 0 {
				continue
			}
			if firstBlock == nil {
				firstBlock = &index.blocks[0][0]
			}
			if firstBlock != &index.blocks[0][0] {
				done <- errors.New("published offsets were copied")
				return
			}
			window, err := ReadProgressiveWindow(context.Background(), strings.NewReader(data), metadata, index, index.Rows-1, 1)
			if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != "value" {
				done <- errors.New("concurrent window lost its published row")
				return
			}
		}
		done <- nil
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{PublishBytes: 4096}, func(index ProgressiveIndex) error {
		select {
		case snapshots <- index:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	close(snapshots)
	if readErr := <-done; readErr != nil {
		t.Fatal(readErr)
	}
	if err != nil || !index.Complete || index.Rows != 40000 {
		t.Fatalf("index=%+v err=%v", index, err)
	}
}

func TestProgressiveIndexCallbackFailureDoesNotReturnComplete(t *testing.T) {
	sentinel := errors.New("source version changed at final publication")
	metadata := progressiveMetadata("a\n", ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader("a\n")), metadata, ProgressiveIndexOptions{}, func(index ProgressiveIndex) error {
		if index.Complete {
			return sentinel
		}
		return nil
	})
	if !errors.Is(err, sentinel) || index.Complete {
		t.Fatalf("index=%+v err=%v", index, err)
	}
}

func TestProgressiveIndexExactRecordAndBlockBudgets(t *testing.T) {
	for _, data := range []string{"1234567\n", "12345678", "\"12345\"\n"} {
		metadata := progressiveMetadata(data, ',')
		index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{MaxRecordBytes: 8, MaxOffsetBytes: 8}, nil)
		if err != nil || !index.Complete || index.Rows != 1 || index.OffsetBytes != 8 {
			t.Fatalf("index=%+v err=%v", index, err)
		}
	}
	data := strings.Repeat("x\n", indexBlockRows+3)
	budget := int64(indexBlockRows+2) * 8
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), progressiveMetadata(data, ','), ProgressiveIndexOptions{MaxOffsetBytes: budget}, nil)
	if !errors.Is(err, ErrIndexOffsetLimit) || index.Rows != indexBlockRows+2 || index.OffsetBytes != budget {
		t.Fatalf("index=%+v err=%v", index, err)
	}
}

func TestProgressiveWindowByteBudgetAndTruncatedSource(t *testing.T) {
	data := strings.Repeat(strings.Repeat("x", int(MaxProgressiveRecordBytes)-1)+"\n", 5)
	metadata := progressiveMetadata(data, ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reader := &boundedReaderAt{reader: strings.NewReader(data), end: int64(len(data))}
	if _, err := ReadProgressiveWindow(context.Background(), reader, metadata, index, 0, 5); !errors.Is(err, ErrIndexWindowLimit) || reader.bytes != 0 {
		t.Fatalf("bytes=%d err=%v", reader.bytes, err)
	}
	if _, err := ReadProgressiveWindow(context.Background(), strings.NewReader(""), metadata, index, 1, 1); !errors.Is(err, ErrIndexSourceChanged) {
		t.Fatal(err)
	}
}

func TestProgressiveIndexCancellationAtPublicationIsNotCompletion(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	data := "a\n"
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(data)), progressiveMetadata(data, ','), ProgressiveIndexOptions{}, func(index ProgressiveIndex) error {
		if index.Complete {
			cancel()
		}
		return nil
	})
	if !errors.Is(err, context.Canceled) || index.Complete || index.Rows != 1 {
		t.Fatalf("index=%+v err=%v", index, err)
	}
}

func TestProgressiveIndexClosesRealFileAndRejectsInvalidLimits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "owned.csv")
	data := "id,name\n1,Ada\n"
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := BuildProgressiveIndex(context.Background(), file, progressiveMetadata(data, ','), ProgressiveIndexOptions{}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("owned descriptor remained open: %v", err)
	}
	for _, options := range []ProgressiveIndexOptions{
		{MaxRows: -1}, {MaxOffsetBytes: -1}, {MaxOffsetBytes: MaxProgressiveOffsetBytes + 1},
		{MaxRecordBytes: -1}, {MaxRecordBytes: MaxProgressiveRecordBytes + 1}, {PublishBytes: -1},
	} {
		source := &countedIndexSource{reader: strings.NewReader(data)}
		if _, err := BuildProgressiveIndex(context.Background(), source, progressiveMetadata(data, ','), options, nil); err == nil || source.reads != 0 || source.closed.Load() != 1 {
			t.Fatalf("options=%+v err=%v", options, err)
		}
	}
}
