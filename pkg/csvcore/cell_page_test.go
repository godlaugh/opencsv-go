package csvcore

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestCellPageUTF16OffsetsAndCompleteRoundtrip(t *testing.T) {
	for _, value := range []string{"", "plain", "a\U0001f600\u4e2d\u6587\ufffd\r\n\x00z", strings.Repeat("\u4e2d\U0001f680<&>\u2028", 1000)} {
		units := utf16.Encode([]rune(value))
		for _, limit := range []int{2, 3, 7, 512, MaxCellPageUnits} {
			var joined strings.Builder
			for offset := 0; ; {
				page, err := ReadCellPage(context.Background(), strings.NewReader(value), int64(len(value)), offset, limit)
				if err != nil || page.Offset != offset || page.TotalBytes != int64(len(value)) || len(utf16.Encode([]rune(page.Value))) > limit {
					t.Fatal(page, err)
				}
				joined.WriteString(page.Value)
				if !page.More {
					if page.NextOffset != len(units) {
						t.Fatal("premature EOF", page, len(units))
					}
					break
				}
				if page.NextOffset <= offset {
					t.Fatal("pagination did not advance", page)
				}
				offset = page.NextOffset
			}
			if joined.String() != value {
				t.Fatal("paged value changed")
			}
		}
		for offset := 0; offset <= min(32, len(units)); offset++ {
			page, err := ReadCellPage(context.Background(), strings.NewReader(value), int64(len(value)), offset, 7)
			start := offset
			if start < len(units) && units[start] >= 0xdc00 && units[start] <= 0xdfff {
				start--
			}
			end := min(start+7, len(units))
			if end < len(units) && units[end] >= 0xdc00 && units[end] <= 0xdfff {
				end--
			}
			if err != nil || page.Offset != start || page.NextOffset != end || page.Value != string(utf16.Decode(units[start:end])) || page.More != (end < len(units)) {
				t.Fatal(offset, page, err)
			}
		}
	}
}

type cellReadProbe struct {
	io.ReaderAt
	bytes, max int
}

func (probe *cellReadProbe) ReadAt(data []byte, offset int64) (int, error) {
	probe.max = max(probe.max, len(data))
	n, err := probe.ReaderAt.ReadAt(data, offset)
	probe.bytes += n
	return n, err
}

func TestStoredCellPageSkipsLargeNeighboursAndBoundsReads(t *testing.T) {
	var data bytes.Buffer
	fields := []string{strings.Repeat("x", 12<<20), strings.Repeat("\u4e2d\U0001f600", 2<<20), "tail"}
	_ = binary.Write(&data, binary.LittleEndian, uint32(len(fields)))
	for _, value := range fields {
		_ = binary.Write(&data, binary.LittleEndian, uint32(len(value)))
		data.WriteString(value)
	}
	probe := &cellReadProbe{ReaderAt: bytes.NewReader(data.Bytes())}
	page, err := readStoredCellPage(context.Background(), probe, 0, int64(data.Len()), 1, 0, 7)
	if err != nil || page.Value != "\u4e2d\U0001f600\u4e2d\U0001f600\u4e2d" || !page.More || page.TotalBytes != int64(len(fields[1])) {
		t.Fatal(page, err)
	}
	if probe.bytes > (32<<10)+12 || probe.max > 32<<10 {
		t.Fatal("page materialized large values", probe.bytes, probe.max)
	}
	probe.bytes = 0
	page, err = readStoredCellPage(context.Background(), probe, 0, int64(data.Len()), 2, 0, 7)
	if err != nil || page.Value != "tail" || page.More || probe.bytes > 20 {
		t.Fatal("unrequested values were read", page, probe.bytes, err)
	}
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err = store.Append(context.Background(), fields); err != nil {
		t.Fatal(err)
	}
	index, err := store.Publish(context.Background(), true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.Window(context.Background(), index, 0, 1); !errors.Is(err, ErrIndexWindowLimit) {
		t.Fatal("fixture must exceed the whole-row window budget", err)
	}
	page, err = store.ReadCellPage(context.Background(), index, 0, 2, 0, 7)
	if err != nil || page.Value != "tail" {
		t.Fatal(page, err)
	}
}

func TestCellPageErrorsAndCancellation(t *testing.T) {
	for _, request := range [][2]int{{-1, 2}, {0, 0}, {0, 1}, {0, MaxCellPageUnits + 1}, {5, 2}} {
		if _, err := ReadCellPage(context.Background(), strings.NewReader("test"), 4, request[0], request[1]); !errors.Is(err, ErrCellPage) {
			t.Fatal(request, err)
		}
	}
	for _, value := range []string{"\xff", "\xe4\xb8"} {
		if _, err := ReadCellPage(context.Background(), strings.NewReader(value), int64(len(value)), 0, 7); !errors.Is(err, ErrStreamEncoding) {
			t.Fatal(err)
		}
	}
	if _, err := ReadCellPage(context.Background(), strings.NewReader("a"), 2, 0, 7); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := ReadCellPage(ctx, strings.NewReader("a"), 1, 0, 2); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for _, raw := range [][]byte{{}, {1, 0, 0, 0}, {1, 0, 0, 0, 10, 0, 0, 0, 'a'}} {
		if _, err := readStoredCellPage(context.Background(), bytes.NewReader(raw), 0, int64(len(raw)), 0, 0, 7); !errors.Is(err, ErrIndexStorage) {
			t.Fatal(raw, err)
		}
	}
}
