package xlsx

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

func streamTestParts() map[string]string {
	return map[string]string{
		"xl/workbook.xml":            `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
		"xl/styles.xml":              `<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`,
		"xl/sharedStrings.xml":       `<sst><si><t>header</t></si><si><r><t>Ada</t></r><r><t> Lovelace</t></r><rPh><t>not part of the value</t></rPh></si></sst>`,
		"xl/worksheets/sheet1.xml":   `<worksheet><sheetData><row r="1"><c r="B1" t="s"><v>0</v></c></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="b"><v>1</v></c><c r="C3" s="1"><v>0</v></c><c r="D3"><f>2+3</f><v>5</v></c><c r="E3"><f>1+1</f></c></row></sheetData></worksheet>`,
		"xl/worksheets/sheet2.xml":   `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>other</t></r><r><t> sheet</t></r></is></c></row></sheetData></worksheet>`,
	}
}

func TestStreamWorkbookSparseStringsDatesAndFormulaCache(t *testing.T) {
	data := zippedWorkbook(t, streamTestParts())
	root := t.TempDir()
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = book.Close() })
	var rows []StreamRow
	err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error { rows = append(rows, row); return nil })
	want := []StreamRow{{Index: 0, Values: []string{"", "header"}, ProcessedBytes: 67}, {Index: 2, Values: []string{"Ada Lovelace", "TRUE", "1904-01-01", "5", ""}, MissingFormulaCache: []int{4}, ProcessedBytes: 224}}
	if err != nil || !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows=%#v, want %#v; %v", rows, want, err)
	}
	rows = nil
	err = book.WalkSheet(context.Background(), DecodeOptions{SheetName: "Other"}, func(row StreamRow) error { rows = append(rows, row); return nil })
	if err != nil || len(rows) != 1 || rows[0].Values[0] != "other sheet" {
		t.Fatalf("wrong sheet: %#v %v", rows, err)
	}
	if stats := book.SharedStrings(); stats.Count != 2 || stats.DiskBytes <= 32 {
		t.Fatalf("missing disk dictionary: %+v", stats)
	}
	if err := book.Close(); err != nil {
		t.Fatal(err)
	}
	if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); err == nil {
		t.Fatal("closed workbook still accepts readers")
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatalf("owned dictionary leaked: %v %v", entries, err)
	}
}

func TestRequiresStreamingUsesExpandedBudget(t *testing.T) {
	parts := streamTestParts()
	data := zippedWorkbook(t, parts)
	var expanded int64
	for _, part := range parts {
		expanded += int64(len(part))
	}
	for _, test := range []struct {
		budget int64
		want   bool
	}{{0, true}, {int64(len(data)) - 1, true}, {max(expanded, int64(len(data))), false}} {
		got, err := RequiresStreaming(bytes.NewReader(data), int64(len(data)), test.budget)
		if err != nil || got != test.want {
			t.Fatal(test, got, err)
		}
	}
	parts["xl/media/unrelated"] = strings.Repeat("x", 100_000)
	data = zippedWorkbook(t, parts)
	if got, err := RequiresStreaming(bytes.NewReader(data), int64(len(data)), 10_000); err != nil || !got {
		t.Fatal(got, err)
	}
	if _, err := RequiresStreaming(bytes.NewReader(data), int64(len(data)), -1); err == nil {
		t.Fatal("negative budget accepted")
	}
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	if size, err := book.SheetBytes(DecodeOptions{SheetName: "Other"}); err != nil || size != int64(len(parts["xl/worksheets/sheet2.xml"])) {
		t.Fatal(size, err)
	}
	if _, err := book.SheetBytes(DecodeOptions{SheetName: "missing"}); err == nil {
		t.Fatal("unknown sheet accepted")
	}
}

func TestStreamWorkbookPreviewDoesNotParseRemainingSheetOrInflateUnrelatedPart(t *testing.T) {
	parts := streamTestParts()
	parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row><broken`
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for name, body := range parts {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	entry, err := writer.CreateRaw(&zip.FileHeader{Name: "xl/media/unrequested.bin", Method: 99, CompressedSize64: 4, UncompressedSize64: 4})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = entry.Write([]byte("skip")); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	book, err := OpenStream(context.Background(), bytes.NewReader(buffer.Bytes()), int64(buffer.Len()), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	count := 0
	err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error {
		count++
		if row.Values[0] != "Ada Lovelace" {
			t.Fatal(row)
		}
		return ErrStopRows
	})
	if err != nil || count != 1 {
		t.Fatalf("preview waited for invalid suffix: %d %v", count, err)
	}
	if err = book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); err == nil {
		t.Fatal("full scan silently accepted malformed sheet")
	}
}

func TestStreamSharedStringCacheIsBoundedAndInvalidReferencesFail(t *testing.T) {
	parts := streamTestParts()
	var shared strings.Builder
	shared.WriteString("<sst>")
	for i := 0; i < 3000; i++ {
		fmt.Fprintf(&shared, "<si><t>value-%d-%s</t></si>", i, strings.Repeat("x", 2048))
	}
	shared.WriteString("</sst>")
	parts["xl/sharedStrings.xml"] = shared.String()
	data := zippedWorkbook(t, parts)
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	for i := int64(2999); i >= 0; i-- {
		value, err := book.shared.get(i)
		if err != nil || !strings.HasPrefix(value, fmt.Sprintf("value-%d-", i)) {
			t.Fatalf("shared string %d: %v", i, err)
		}
	}
	if book.shared.lru.Len() > 1024 || book.SharedStrings().CachedBytes > sharedStringCacheBytes {
		t.Fatal("unbounded shared-string cache")
	}
	for _, index := range []int64{-1, 3000} {
		if _, err := book.shared.get(index); err == nil {
			t.Fatal("invalid reference accepted")
		}
	}
}

func TestStreamWorkbookCancellationAndMalformedDictionaryCleanUp(t *testing.T) {
	for _, cancelled := range []bool{true, false} {
		parts := streamTestParts()
		parts["xl/sharedStrings.xml"] = "<sst><si><t>unfinished"
		data := zippedWorkbook(t, parts)
		root := t.TempDir()
		ctx, cancel := context.WithCancel(context.Background())
		if cancelled {
			cancel()
		}
		defer cancel()
		book, err := OpenStream(ctx, bytes.NewReader(data), int64(len(data)), root)
		if book != nil || err == nil || (cancelled && !errors.Is(err, context.Canceled)) {
			t.Fatalf("wrong failure: %v %v", book, err)
		}
		entries, err := os.ReadDir(root)
		if err != nil || len(entries) != 0 {
			t.Fatalf("partial cache leaked: %v %v", entries, err)
		}
	}
}

func TestStreamWorkbookWidthHintRetainsIndependentRowsAndStaysBounded(t *testing.T) {
	parts := streamTestParts()
	parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row><c r="XFD1"><v>wide</v></c></row><row><c><v>narrow</v></c></row><row/><row><c><v>tail</v></c></row></sheetData></worksheet>`
	data := zippedWorkbook(t, parts)
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	var rows []StreamRow
	err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error {
		rows = append(rows, row)
		return nil
	})
	if err != nil || len(rows) != 4 {
		t.Fatal(rows, err)
	}
	if len(rows[0].Values) != 16384 || rows[0].Values[16383] != "wide" ||
		!reflect.DeepEqual(rows[1].Values, []string{"narrow"}) || cap(rows[1].Values) > 256 ||
		rows[2].Values != nil || !reflect.DeepEqual(rows[3].Values, []string{"tail"}) {
		t.Fatal("retained row values or bounded width hint changed")
	}
	rows[1].Values[0] = "changed"
	if rows[0].Values[0] != "" || rows[3].Values[0] != "tail" {
		t.Fatal("row storage was shared")
	}
}
