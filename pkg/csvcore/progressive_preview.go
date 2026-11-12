package csvcore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

const MaxProgressivePreviewJSONBytes = 256 << 10

var ErrProgressivePreviewLimit = errors.New("large-file preview exceeds its response budget")

// ReadProgressivePreview borrows a source whose owner checks file identity and
// closes it on cancellation. Sampling, parsing and serialization are bounded;
// no supplied IndexRows/SampleBytes option can request full-file preprocessing.
func ReadProgressivePreview(ctx context.Context, source io.ReaderAt, path string, size int64, options OpenOptions) (Document, ProgressiveIndex, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	input := contextReaderAt{ctx: ctx, source: source}
	sample, err := readProgressiveSample(ctx, source, size)
	if err != nil {
		return Document{}, ProgressiveIndex{}, err
	}
	encoding := DetectEncoding(sample)
	if options.Encoding != nil {
		encoding = *options.Encoding
	}
	if encoding.Name != EncodingUTF8 && encoding.Name != EncodingUTF8BOM {
		return Document{}, ProgressiveIndex{}, ErrProgressiveFormat
	}
	if !utf8.Valid(sample) {
		return Document{}, ProgressiveIndex{}, ErrProgressiveFormat
	}
	if bytes.IndexByte(sample, 0) >= 0 {
		return Document{}, ProgressiveIndex{}, ErrProgressiveFormat
	}
	metadata, _, err := metadataFromSample(path, size, sample, options, false)
	if err != nil {
		return Document{}, ProgressiveIndex{}, err
	}
	if err := ValidateProgressiveMetadata(metadata); err != nil {
		return Document{}, ProgressiveIndex{}, err
	}
	previewRows := options.PreviewRows
	if previewRows <= 0 {
		previewRows = 160
	}
	previewRows = min(previewRows, 160)
	boundary := errors.New("preview boundary reached")
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(io.NewSectionReader(input, 0, size)), metadata,
		ProgressiveIndexOptions{MaxRows: previewRows, PublishBytes: 1}, func(index ProgressiveIndex) error {
			if index.IndexedBytes >= DefaultSampleBytes && index.Rows >= 2 && !index.Complete {
				return boundary
			}
			return nil
		})
	if err != nil && !errors.Is(err, boundary) {
		return Document{}, index, err
	}
	window, headers, err := ReadProgressiveDisplayRows(ctx, source, metadata, index, DisplayRowRange(index, 0, previewRows), MaxProgressivePreviewJSONBytes-(16<<10))
	if err != nil {
		return Document{}, index, err
	}
	if options.HasHeader == nil && len(window.Rows) >= 2 && len(window.TruncatedCells) > 0 {
		metadata.Dialect.HasHeader = window.DetectedHeader
	}
	doc := Document{Metadata: metadata, Preview: window.Rows, RowsScanned: len(window.Rows),
		PreviewTruncated: window.TruncatedCells, QueryHeaders: headers,
		RowIndex: RowIndex{Path: path, SizeBytes: size, Rows: index.Rows, Complete: index.Complete}}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return Document{}, index, err
	}
	if len(encoded) > MaxProgressivePreviewJSONBytes {
		return Document{}, index, ErrProgressivePreviewLimit
	}
	return doc, index, nil
}

func readProgressiveSample(ctx context.Context, source io.ReaderAt, size int64) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if size < 0 {
		return nil, ErrIndexSourceChanged
	}
	sample := make([]byte, min(int64(DefaultSampleBytes), size))
	input := contextReaderAt{ctx: ctx, source: source}
	if _, err := io.ReadFull(io.NewSectionReader(input, 0, int64(len(sample))), sample); err != nil {
		return nil, err
	}
	// A sample boundary can split a valid UTF-8 rune; do not misclassify the file.
	if int64(len(sample)) < size && !utf8.Valid(sample) {
		for trim := 1; trim <= 3 && trim < len(sample); trim++ {
			if utf8.Valid(sample[:len(sample)-trim]) {
				sample = sample[:len(sample)-trim]
				break
			}
		}
	}
	return sample, nil
}
