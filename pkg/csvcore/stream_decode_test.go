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
