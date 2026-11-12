package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

type csvFragmentReader struct {
	io.Reader
	size int
}

func (input csvFragmentReader) Read(p []byte) (int, error) {
	return input.Reader.Read(p[:min(len(p), input.size)])
}

func TestDecodedCSVEncodingAndSeparatorMatrix(t *testing.T) {
	for _, sample := range []struct {
		encoding EncodingInfo
		text     string
	}{
		{EncodingInfo{Name: EncodingUTF8}, "\u4e2d\u6587\U0001f680\ufffd"},
		{EncodingInfo{Name: EncodingUTF8BOM}, "\u4e2d\u6587"},
		{EncodingInfo{Name: EncodingUTF16LE, HasBOM: true}, "\u4e2d\u6587\U0001f680\ufffd"},
		{EncodingInfo{Name: EncodingUTF16BE, HasBOM: true}, "\u4e2d\u6587\U0001f680\ufffd"},
		{EncodingInfo{Name: EncodingUTF16LE}, "\u4e2d\u6587"},
		{EncodingInfo{Name: EncodingUTF16BE}, "\u4e2d\u6587"},
		{EncodingInfo{Name: EncodingGBK}, "\u4e2d\u6587"},
		{EncodingInfo{Name: EncodingShiftJIS}, "\u65e5\u672c\u8a9e"},
		{EncodingInfo{Name: EncodingWindows1252}, "caf\u00e9 \u20ac"},
		{EncodingInfo{Name: EncodingLegacySingleByte}, "caf\u00e9"},
	} {
		for _, ending := range []string{"\n", "\r\n", "\r"} {
			for _, delimiter := range []rune{',', '\t'} {
				inputRows := [][]string{{"id", "value", "note"}, {"1", sample.text, "a\r\nb\rc\nd"}, {"2", "comma, tab\t quote\"\"", ""}, {"ragged"}, {"", ""}}
				var raw bytes.Buffer
				for i, row := range inputRows {
					var record bytes.Buffer
					writer := csv.NewWriter(&record)
					writer.Comma = delimiter
					if err := writer.Write(row); err != nil {
						t.Fatal(err)
					}
					writer.Flush()
					raw.Write(bytes.TrimSuffix(record.Bytes(), []byte("\n")))
					if i < len(inputRows)-1 {
						raw.WriteString(ending)
					}
				}
				encoded, err := EncodeFromUTF8(raw.Bytes(), sample.encoding)
				if err != nil {
					t.Fatal(err)
				}
				want := append([][]string(nil), inputRows...)
				want[1] = []string{"1", sample.text, "a\nb\rc\nd"}
				for _, chunk := range []int{1, 2, 3, 7, 4096} {
					t.Run(fmt.Sprintf("%s/bom=%v/%q/%q/chunk%d", sample.encoding.Name, sample.encoding.HasBOM, ending, delimiter, chunk), func(t *testing.T) {
						stream, err := NewDecodedCSV(context.Background(), csvFragmentReader{bytes.NewReader(encoded), chunk}, FileMetadata{Encoding: sample.encoding, Dialect: Dialect{Delimiter: delimiter}})
						if err != nil {
							t.Fatal(err)
						}
						var got [][]string
						for {
							row, err := stream.Read()
							if errors.Is(err, io.EOF) {
								break
							}
							if err != nil {
								t.Fatal(err)
							}
							got = append(got, append([]string(nil), row...))
						}
						if !reflect.DeepEqual(got, want) || stream.SourceBytesRead() != int64(len(encoded)) {
							t.Fatal(got, want, stream.SourceBytesRead())
						}
					})
				}
			}
		}
	}
}

func TestDecodedCSVRejectsMalformedEncodingAndCSV(t *testing.T) {
	for _, sample := range []struct {
		encoding EncodingInfo
		data     []byte
	}{
		{EncodingInfo{Name: EncodingUTF8}, []byte("id\n\xff\n")},
		{EncodingInfo{Name: EncodingUTF8BOM}, []byte("not a BOM")},
		{EncodingInfo{Name: EncodingUTF16LE}, []byte{'i', 0, '\n', 0, 'x'}},
		{EncodingInfo{Name: EncodingUTF16LE}, []byte{0, 0xd8}},
		{EncodingInfo{Name: EncodingUTF16BE}, []byte{0xdc, 0}},
		{EncodingInfo{Name: EncodingUTF16LE}, []byte{0, 0xd8, 'a', 0}},
		{EncodingInfo{Name: EncodingUTF16LE, HasBOM: true}, []byte{0xfe, 0xff, 0, 'a'}},
		{EncodingInfo{Name: EncodingGBK}, []byte{0x81}},
		{EncodingInfo{Name: EncodingShiftJIS}, []byte{0x82}},
		{EncodingInfo{Name: EncodingWindows1252}, []byte{0x81}},
		{EncodingInfo{Name: EncodingUTF8}, []byte("id\r\"unterminated")},
	} {
		for _, chunk := range []int{1, 4096} {
			stream, err := NewDecodedCSV(context.Background(), csvFragmentReader{bytes.NewReader(sample.data), chunk}, FileMetadata{Encoding: sample.encoding, Dialect: Dialect{Delimiter: ','}})
			if err == nil {
				for {
					_, err = stream.Read()
					if err != nil {
						break
					}
				}
			}
			if err == nil || errors.Is(err, io.EOF) {
				t.Fatal("invalid input accepted", sample, chunk, err)
			}
		}
	}
}

func TestDecodedCSVPreviewIsBoundedAndCancellationIsObserved(t *testing.T) {
	data, err := EncodeFromUTF8([]byte("id,value\r1,first\r"+strings.Repeat("2,later\r", 100000)), EncodingInfo{Name: EncodingUTF16LE, HasBOM: true})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stream, err := NewDecodedCSV(ctx, bytes.NewReader(data), FileMetadata{Encoding: EncodingInfo{Name: EncodingUTF16LE, HasBOM: true}, Dialect: Dialect{Delimiter: ','}})
	if err != nil {
		t.Fatal(err)
	}
	if row, err := stream.Read(); err != nil || !reflect.DeepEqual(row, []string{"id", "value"}) {
		t.Fatal(row, err)
	}
	if stream.SourceBytesRead() > 8192 {
		t.Fatal("preview consumed whole source", stream.SourceBytesRead())
	}
	cancel()
	if _, err := stream.Read(); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestStreamMetadataIgnoresQuotedNewlinesForRecordSeparator(t *testing.T) {
	for _, test := range []struct {
		data string
		want LineEndingName
	}{
		{"id,note\r1,\"a\nb\nc\nd\"\r2,tail", LineEndingCR},
		{"id,note\n1,\"a\r\nb\r\nc\r\nd\"\n2,tail", LineEndingLF},
		{"id,note\r\n1,\"a\rb\rc\rd\"\r\n2,tail", LineEndingCRLF},
	} {
		metadata, err := SniffStreamMetadata(context.Background(), strings.NewReader(test.data), "test.csv", int64(len(test.data)), OpenOptions{})
		if err != nil || metadata.LineEnding.Name != test.want {
			t.Fatal(metadata, err)
		}
	}
}

func TestDecodedCSVQuoteDialectBoundaries(t *testing.T) {
	for _, sample := range []struct {
		name, quote, escape, input string
		delimiter                  rune
		want                       [][]string
	}{
		{"single-double", "'", QuoteEscapeDouble, "id;note;extra\r1;'O''Brien \"hi\"; x\r\ny';C:\\tmp\r2;unquoted \"literal\";tail", ';',
			[][]string{{"id", "note", "extra"}, {"1", "O'Brien \"hi\"; x\ny", `C:\tmp`}, {"2", `unquoted "literal"`, "tail"}}},
		{"single-backslash", "'", QuoteEscapeBackslash, "id,note\r\n1,'O\\'Brien \"hi\" \\\\ path \\q'\r\n2,''\r\n3,", ',',
			[][]string{{"id", "note"}, {"1", `O'Brien "hi" \ path \q`}, {"2", ""}, {"3", ""}}},
		{"double-backslash", `"`, QuoteEscapeBackslash, "id,note\n1,\"a \\\"quote\\\" \\\\ path\"\n\n2,\"line\rreturn\nend\"", ',',
			[][]string{{"id", "note"}, {"1", `a "quote" \ path`}, {"2", "line\rreturn\nend"}}},
		{"custom-double", "^", QuoteEscapeDouble, "id\tnote\r1\t^two ^^ marks \"and\" a\tb^\r2\t^x^", '\t',
			[][]string{{"id", "note"}, {"1", "two ^ marks \"and\" a\tb"}, {"2", "x"}}},
		{"unicode-delimiter", "'", QuoteEscapeDouble, "id\u00a7note\r1\u00a7'\u4e2d\u6587\u00a7O''Brien'\r2\u00a7\"literal\"", '\u00a7',
			[][]string{{"id", "note"}, {"1", "\u4e2d\u6587\u00a7O'Brien"}, {"2", `"literal"`}}},
	} {
		t.Run(sample.name+"/small-parser-parity", func(t *testing.T) {
			got, err := ParseRecordsFromUTF8([]byte(sample.input), Dialect{Delimiter: sample.delimiter, QuoteChar: sample.quote, QuoteEscape: sample.escape})
			if err != nil || !reflect.DeepEqual(got, sample.want) {
				t.Fatal("small/streaming dialect values differ", got, sample.want, err)
			}
		})
		for _, encoding := range []EncodingInfo{{Name: EncodingUTF8}, {Name: EncodingUTF16LE, HasBOM: true}, {Name: EncodingUTF16BE}} {
			data, err := EncodeFromUTF8([]byte(sample.input), encoding)
			if err != nil {
				t.Fatal(err)
			}
			for _, chunk := range []int{1, 2, 3, 7, 4096} {
				t.Run(fmt.Sprintf("%s/%s/chunk%d", sample.name, encoding.Name, chunk), func(t *testing.T) {
					stream, err := NewDecodedCSV(context.Background(), csvFragmentReader{bytes.NewReader(data), chunk}, FileMetadata{
						Encoding: encoding, Dialect: Dialect{Delimiter: sample.delimiter, QuoteChar: sample.quote, QuoteEscape: sample.escape}})
					if err != nil {
						t.Fatal(err)
					}
					var got [][]string
					for {
						row, err := stream.Read()
						if errors.Is(err, io.EOF) {
							break
						}
						if err != nil {
							t.Fatal(err)
						}
						got = append(got, append([]string(nil), row...))
					}
					if !reflect.DeepEqual(got, sample.want) || stream.SourceBytesRead() != int64(len(data)) {
						t.Fatal(got, sample.want, stream.SourceBytesRead())
					}
				})
			}
		}
	}
}

func TestDecodedCSVQuoteDialectRejectsBrokenSuffix(t *testing.T) {
	for _, sample := range []struct{ quote, escape, suffix string }{
		{"'", QuoteEscapeDouble, "2,'unfinished"},
		{"'", QuoteEscapeDouble, "2,'closed'x"},
		{"'", QuoteEscapeBackslash, "2,'escaped\\'"},
		{"'", QuoteEscapeBackslash, "2,'tail\\"},
		{`"`, QuoteEscapeBackslash, `2,bare"quote`},
		{`"`, QuoteEscapeBackslash, `2,"closed""not escaped"`},
	} {
		for _, chunk := range []int{1, 4096} {
			stream, err := NewDecodedCSV(context.Background(), csvFragmentReader{strings.NewReader("id,note\n1,valid\n" + sample.suffix), chunk}, FileMetadata{
				Encoding: EncodingInfo{Name: EncodingUTF8}, Dialect: Dialect{Delimiter: ',', QuoteChar: sample.quote, QuoteEscape: sample.escape}})
			if err != nil {
				t.Fatal("dialect rejected before parsing", sample, err)
			}
			for _, want := range [][]string{{"id", "note"}, {"1", "valid"}} {
				row, err := stream.Read()
				if err != nil || !reflect.DeepEqual(row, want) {
					t.Fatal("valid prefix lost", sample, chunk, row, err)
				}
			}
			if row, err := stream.Read(); err == nil || errors.Is(err, io.EOF) || row != nil {
				t.Fatal("malformed suffix became valid data or EOF", sample, chunk, row, err)
			}
		}
	}
}

func TestDecodedCSVQuoteDialectReadAheadAndCancellation(t *testing.T) {
	data := "id,note\r1,'first'\r" + strings.Repeat(`2,'later \'quoted\''`+"\r", 100000)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream, err := NewDecodedCSV(ctx, strings.NewReader(data), FileMetadata{Encoding: EncodingInfo{Name: EncodingUTF8},
		Dialect: Dialect{Delimiter: ',', QuoteChar: "'", QuoteEscape: QuoteEscapeBackslash}})
	if err != nil {
		t.Fatal(err)
	}
	if row, err := stream.Read(); err != nil || !reflect.DeepEqual(row, []string{"id", "note"}) || stream.SourceBytesRead() > 8192 {
		t.Fatal("unbounded dialect preview", row, err, stream.SourceBytesRead())
	}
	cancel()
	if _, err := stream.Read(); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestDecodedCSVQuoteDialectLongRecord(t *testing.T) {
	value := strings.Repeat("O'Brien \"q\" \\ \r\n", 1<<19)
	for _, dialect := range []Dialect{
		{Delimiter: ',', QuoteChar: "'", QuoteEscape: QuoteEscapeDouble},
		{Delimiter: '\t', QuoteChar: "'", QuoteEscape: QuoteEscapeBackslash},
		{Delimiter: ',', QuoteChar: `"`, QuoteEscape: QuoteEscapeBackslash},
	} {
		escaped := value
		if dialect.QuoteEscape == QuoteEscapeBackslash {
			escaped = strings.ReplaceAll(strings.ReplaceAll(escaped, `\`, `\\`), dialect.QuoteChar, `\`+dialect.QuoteChar)
		} else {
			escaped = strings.ReplaceAll(escaped, dialect.QuoteChar, dialect.QuoteChar+dialect.QuoteChar)
		}
		data := dialect.QuoteChar + escaped + dialect.QuoteChar + "\r\ntail"
		stream, err := NewDecodedCSV(context.Background(), strings.NewReader(data), FileMetadata{Encoding: EncodingInfo{Name: EncodingUTF8}, Dialect: dialect})
		if err != nil {
			t.Fatal(err)
		}
		if row, err := stream.Read(); err != nil || len(row) != 1 || row[0] != strings.ReplaceAll(value, "\r\n", "\n") {
			t.Fatal("long dialect value differs", dialect, err)
		}
		if row, err := stream.Read(); err != nil || !reflect.DeepEqual(row, []string{"tail"}) {
			t.Fatal(row, err)
		}
		if _, err := stream.Read(); !errors.Is(err, io.EOF) || stream.SourceBytesRead() != int64(len(data)) {
			t.Fatal("wrong terminal state", err, stream.SourceBytesRead())
		}
	}
}

func FuzzDecodedCSVQuoteRoundTrip(f *testing.F) {
	for _, seed := range []string{"", "O'Brien", "\"quoted\"", "\\\"'", "a,b\t\r\nc\rd\ne", "\u4e2d\u6587\U0001f680"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, value string) {
		if len(value) > 65536 || !utf8.ValidString(value) {
			t.Skip()
		}
		for _, dialect := range []Dialect{
			{Delimiter: ',', QuoteChar: "'", QuoteEscape: QuoteEscapeDouble},
			{Delimiter: '\t', QuoteChar: "'", QuoteEscape: QuoteEscapeBackslash},
			{Delimiter: ',', QuoteChar: `"`, QuoteEscape: QuoteEscapeBackslash},
		} {
			escaped := value
			if dialect.QuoteEscape == QuoteEscapeBackslash {
				escaped = strings.ReplaceAll(strings.ReplaceAll(escaped, `\`, `\\`), dialect.QuoteChar, `\`+dialect.QuoteChar)
			} else {
				escaped = strings.ReplaceAll(escaped, dialect.QuoteChar, dialect.QuoteChar+dialect.QuoteChar)
			}
			data := dialect.QuoteChar + escaped + dialect.QuoteChar + string(dialect.Delimiter) + "tail"
			stream, err := NewDecodedCSV(context.Background(), csvFragmentReader{strings.NewReader(data), 3}, FileMetadata{Encoding: EncodingInfo{Name: EncodingUTF8}, Dialect: dialect})
			if err != nil {
				t.Fatal(err)
			}
			if row, err := stream.Read(); err != nil || !reflect.DeepEqual(row, []string{strings.ReplaceAll(value, "\r\n", "\n"), "tail"}) {
				t.Fatal(dialect, row, err)
			}
			if _, err := stream.Read(); !errors.Is(err, io.EOF) || stream.SourceBytesRead() != int64(len(data)) {
				t.Fatal(err, stream.SourceBytesRead())
			}
		}
	})
}
