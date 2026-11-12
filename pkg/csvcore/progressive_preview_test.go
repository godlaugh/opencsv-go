package csvcore

import (
	"context"
	"errors"
	"strings"
	"testing"
)

type previewReaderAt struct {
	source *strings.Reader
	bytes  int
	maxEnd int64
}

func (r *previewReaderAt) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.source.ReadAt(p, off)
	r.bytes += n
	r.maxEnd = max(r.maxEnd, off+int64(n))
	return n, err
}

func TestProgressivePreviewIgnoresFullScanOptions(t *testing.T) {
	data := "id,note\n" + strings.Repeat("1,hello\n", 2_000_000)
	source := &previewReaderAt{source: strings.NewReader(data)}
	doc, index, err := ReadProgressivePreview(context.Background(), source, "generated.csv", int64(len(data)), OpenOptions{PreviewRows: 1_000_000, IndexRows: -1, SampleBytes: len(data)})
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Preview) != 160 || index.Rows != 160 || index.Complete || len(doc.RowIndex.Offsets) != 0 {
		t.Fatalf("preview rows=%d index rows=%d complete=%t", len(doc.Preview), index.Rows, index.Complete)
	}
	if source.bytes > 2*DefaultSampleBytes || source.maxEnd > DefaultSampleBytes {
		t.Fatalf("unbounded preview I/O: bytes=%d maxEnd=%d", source.bytes, source.maxEnd)
	}
	if doc.Preview[159][1] != "hello" || doc.RowsScanned != 160 {
		t.Fatal("preview not populated")
	}
}

func TestProgressivePreviewFinishesRecordAcrossSampleAndUTF8Boundary(t *testing.T) {
	prefix := "id,note\n1,\""
	value := strings.Repeat("x", DefaultSampleBytes-len(prefix)-1) + "\u4e2d\u6587\nend"
	data := prefix + value + "\"\n2,last\n"
	doc, index, err := ReadProgressivePreview(context.Background(), strings.NewReader(data), "boundary.csv", int64(len(data)), OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Preview) != 2 || doc.Preview[1][1] != value[:4096]+"..." || len(doc.PreviewTruncated) != 1 || index.Rows != 2 || index.Complete {
		t.Fatalf("preview rows=%d index rows=%d complete=%t", len(doc.Preview), index.Rows, index.Complete)
	}
	record, err := ReadProgressiveRecord(context.Background(), strings.NewReader(data), doc.Metadata, index, 1)
	if err != nil || record[1] != value {
		t.Fatal("display changed source value", err)
	}
}

func TestProgressivePreviewRejectsUnsupportedFormats(t *testing.T) {
	for _, test := range []struct {
		data    string
		options OpenOptions
		want    error
	}{
		{"\xff\xfei\x00d\x00,\x00n\x00\n\x00", OpenOptions{}, ErrProgressiveFormat},
		{"i\x00d\x00,\x00n\x00\n\x00", OpenOptions{}, ErrProgressiveFormat},
		{"id;note\n1;hello\n", OpenOptions{}, ErrProgressiveFormat},
		{"id,note\r1,hello\r", OpenOptions{}, ErrProgressiveFormat},
	} {
		_, _, err := ReadProgressivePreview(context.Background(), strings.NewReader(test.data), "input.csv", int64(len(test.data)), test.options)
		if !errors.Is(err, test.want) {
			t.Fatalf("err=%v want=%v", err, test.want)
		}
	}
}
