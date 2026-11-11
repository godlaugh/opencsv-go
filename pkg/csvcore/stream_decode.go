package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"

	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

var ErrStreamEncoding = errors.New("invalid encoded CSV input")

// SniffStreamMetadata reads only the bounded sample, without indexing or
// requiring the original encoding to support direct byte-offset windows.
func SniffStreamMetadata(ctx context.Context, source io.ReaderAt, path string, size int64, options OpenOptions) (FileMetadata, error) {
	sample, err := readProgressiveSample(ctx, source, size)
	if err != nil {
		return FileMetadata{}, err
	}
	metadata, _, err := metadataFromSample(path, size, sample, options, false)
	return metadata, err
}

// DecodedCSV borrows its source. The owner must close it to interrupt blocked
// reads on cancellation. Records are reused; retained values must be copied.
type DecodedCSV struct {
	raw     *countedCSVInput
	limited *recordLimitedReader
	reader  *csv.Reader
}

func NewDecodedCSV(ctx context.Context, source io.Reader, metadata FileMetadata) (*DecodedCSV, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if DialectQuoteChar(metadata.Dialect) != `"` || DialectQuoteEscape(metadata.Dialect) == QuoteEscapeBackslash {
		return nil, ErrProgressiveFormat
	}
	raw := &countedCSVInput{ctx: ctx, reader: source}
	var decoded io.Reader = raw
	switch metadata.Encoding.Name {
	case "", EncodingUTF8:
	case EncodingUTF8BOM:
		if _, err := skipProgressiveBOM(raw, metadata); err != nil {
			return nil, err
		}
	case EncodingUTF16LE, EncodingUTF16BE:
		little := metadata.Encoding.Name == EncodingUTF16LE
		if metadata.Encoding.HasBOM {
			var bom [2]byte
			if _, err := io.ReadFull(raw, bom[:]); err != nil {
				return nil, err
			}
			if (little && bom != [2]byte{0xff, 0xfe}) || (!little && bom != [2]byte{0xfe, 0xff}) {
				return nil, fmt.Errorf("%w: UTF-16 BOM differs from encoding", ErrStreamEncoding)
			}
		}
		endian := unicode.BigEndian
		if little {
			endian = unicode.LittleEndian
		}
		decoded = transform.NewReader(&checkedUTF16Input{reader: raw, little: little}, unicode.UTF16(endian, unicode.IgnoreBOM).NewDecoder())
	case EncodingShiftJIS, EncodingGBK, EncodingWindows1252:
		codec, _ := textEncoding(metadata.Encoding.Name)
		decoded = transform.NewReader(raw, strictLegacyDecoder{codec.NewDecoder()})
	case EncodingLegacySingleByte:
		decoded = transform.NewReader(raw, charmap.ISO8859_1.NewDecoder())
	default:
		return nil, ErrStreamingUnsupported
	}
	limited := &recordLimitedReader{ctx: ctx, source: &csvRecordSeparators{source: decoded}, limit: MaxProgressiveRecordBytes + 1}
	reader := csv.NewReader(limited)
	reader.Comma, reader.FieldsPerRecord, reader.ReuseRecord = metadata.Dialect.Delimiter, -1, true
	return &DecodedCSV{raw: raw, limited: limited, reader: reader}, nil
}

func (stream *DecodedCSV) Read() ([]string, error) {
	start := stream.reader.InputOffset()
	stream.limited.limit = start + MaxProgressiveRecordBytes + 1
	row, err := stream.reader.Read()
	if stream.reader.InputOffset()-start > MaxProgressiveRecordBytes {
		return nil, ErrIndexRecordLimit
	}
	if err != nil {
		return nil, err
	}
	if err = validateProgressiveRecord(row); err != nil {
		return nil, err
	}
	return row, stream.raw.ctx.Err()
}

// SourceBytesRead includes the decoder's bounded read-ahead, not parsed rows.
// EOF/final row counts are published separately by the owning preparation job.
func (stream *DecodedCSV) SourceBytesRead() int64 { return stream.raw.bytes }

type countedCSVInput struct {
	ctx    context.Context
	reader io.Reader
	bytes  int64
}

func (input *countedCSVInput) Read(p []byte) (int, error) {
	if err := input.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := input.reader.Read(p)
	input.bytes += int64(n)
	if ctxErr := input.ctx.Err(); ctxErr != nil {
		return 0, ctxErr
	}
	return n, err
}

// The codec replaces malformed legacy sequences with U+FFFD. Reject those
// replacements instead of publishing silently repaired source values.
type strictLegacyDecoder struct{ transform.Transformer }

func (decoder strictLegacyDecoder) Transform(dst, src []byte, atEOF bool) (int, int, error) {
	nDst, nSrc, err := decoder.Transformer.Transform(dst, src, atEOF)
	if bytes.Contains(dst[:nDst], []byte("\xef\xbf\xbd")) {
		return 0, 0, ErrStreamEncoding
	}
	return nDst, nSrc, err
}

// Validate code-unit boundaries while leaving actual decoding to x/text.
// An explicit U+FFFD is valid; unmatched surrogates and odd EOF bytes are not.
type checkedUTF16Input struct {
	reader             io.Reader
	little, half, high bool
	first              byte
}

func (input *checkedUTF16Input) Read(p []byte) (int, error) {
	n, err := input.reader.Read(p)
	for _, b := range p[:n] {
		if !input.half {
			input.first, input.half = b, true
			continue
		}
		unit := uint16(input.first)<<8 | uint16(b)
		if input.little {
			unit = uint16(b)<<8 | uint16(input.first)
		}
		input.half = false
		if input.high {
			if unit < 0xdc00 || unit > 0xdfff {
				return 0, ErrStreamEncoding
			}
			input.high = false
		} else if unit >= 0xd800 && unit <= 0xdbff {
			input.high = true
		} else if unit >= 0xdc00 && unit <= 0xdfff {
			return 0, ErrStreamEncoding
		}
	}
	if errors.Is(err, io.EOF) && (input.half || input.high) {
		return 0, ErrStreamEncoding
	}
	return n, err
}

// Only record separators are normalized. Quoted CR/CRLF bytes and escaped
// double quotes reach encoding/csv unchanged, including across chunk edges.
type csvRecordSeparators struct {
	source         io.Reader
	quoted, skipLF bool
}

func (input *csvRecordSeparators) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		n, err := input.source.Read(p)
		written := 0
		for _, b := range p[:n] {
			if input.skipLF {
				input.skipLF = false
				if b == '\n' {
					continue
				}
			}
			if b == '"' {
				input.quoted = !input.quoted
			}
			if b == '\r' && !input.quoted {
				b, input.skipLF = '\n', true
			}
			p[written] = b
			written++
		}
		if written > 0 || err != nil || n == 0 {
			return written, err
		}
	}
}
