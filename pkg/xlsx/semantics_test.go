package xlsx

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestWorkbookDateEpochAndStoredValueParity(t *testing.T) {
	for _, attr := range []string{"", ` date1904="0"`, ` date1904="false"`, ` date1904="1"`, ` date1904="true"`} {
		t.Run(attr, func(t *testing.T) {
			serial := 40729
			if strings.Contains(attr, `"1"`) || strings.Contains(attr, `"true"`) {
				serial = 39267
			}
			parts := streamTestParts()
			parts["xl/workbook.xml"] = strings.Replace(parts["xl/workbook.xml"], `<workbookPr date1904="1"/>`, `<workbookPr`+attr+`/>`, 1)
			parts["xl/styles.xml"] = `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/><numFmt numFmtId="165" formatCode="0.000 &quot;days&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="21"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>`
			parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>%d</v></c><c r="B1" s="3"><v>%d.5</v></c><c r="C1" s="2"><v>0.75</v></c><c r="D1" s="4"><v>9007199254740993.001</v></c><c r="E1" s="1" t="str"><v>00123</v></c><c r="F1" s="1" t="b"><v>0</v></c><c r="G1" s="1" t="e"><v>#N/A</v></c><c r="H1" t="inlineStr"><is><r><t>Tokyo</t></r><rPh><t>annotation</t></rPh><r><t xml:space="preserve"> city</t></r></is></c><c r="I1" t="s"><v>1</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>`, serial, serial)
			data := zippedWorkbook(t, parts)
			want := [][]string{{"2011-07-05", "2011-07-05 12:00:00", "18:00:00", "9007199254740993.001", "00123", "FALSE", "#N/A", "Tokyo city", "Ada Lovelace"}}
			rows, err := DecodeWorkbook(data)
			if err != nil || !reflect.DeepEqual(rows, want) {
				t.Errorf("small: %q, want %q; %v", rows, want, err)
			}
			book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			var streamed [][]string
			err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error { streamed = append(streamed, row.Values); return nil })
			if err != nil || !reflect.DeepEqual(streamed, want) {
				t.Errorf("stream: %q, want %q; %v", streamed, want, err)
			}
		})
	}
}

func TestExcelDateSerialBoundaries(t *testing.T) {
	for _, sample := range []struct {
		raw, want string
		epoch1904 bool
	}{
		{"1", "1900-01-01 00:00:00", false},
		{"59", "1900-02-28 00:00:00", false},
		{"60.5", "1900-02-29 12:00:00", false},
		{"61", "1900-03-01 00:00:00", false},
		{"59.999999999", "1900-02-29 00:00:00", false},
		{"60.999999999", "1900-03-01 00:00:00", false},
		{"0", "1904-01-01 00:00:00", true},
		{"59", "1904-02-29 00:00:00", true},
		{"60", "1904-03-01 00:00:00", true},
		{"2958465.5", "9999-12-31 12:00:00", false},
		{"2957003.5", "9999-12-31 12:00:00", true},
		{"2957004", "", true}, {"2958466", "", false},
		{"2958465.999999999", "", false},
		{"NaN", "", false}, {"-1", "", true},
	} {
		t.Run(fmt.Sprintf("%t/%s", sample.epoch1904, sample.raw), func(t *testing.T) {
			got, ok := formatExcelDateSerialEpoch(sample.raw, cellStyle{NumFmtID: 22}, sample.epoch1904)
			if got != sample.want || ok != (sample.want != "") {
				t.Fatal(got, ok, sample.want)
			}
		})
	}
}

func TestWorkbookListingAndSelectedDecodeDoNotInflateOtherParts(t *testing.T) {
	parts := streamTestParts()
	delete(parts, "xl/worksheets/sheet2.xml")
	parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row><c t="inlineStr"><is><t>selected</t></is></c></row></sheetData></worksheet>`
	var data bytes.Buffer
	archive := zip.NewWriter(&data)
	for name, body := range parts {
		part, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"xl/worksheets/sheet2.xml", "xl/media/image.bin"} {
		part, err := archive.CreateRaw(&zip.FileHeader{Name: name, Method: 99, CompressedSize64: 4, UncompressedSize64: 4})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write([]byte("skip")); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if sheets, err := WorkbookSheets(data.Bytes()); err != nil || len(sheets) != 2 {
		t.Errorf("listing inflated an unrelated part: %v %v", sheets, err)
	}
	rows, _, _, err := DecodeWorkbookWithOptions(data.Bytes(), DecodeOptions{SheetName: "Data"})
	if err != nil || !reflect.DeepEqual(rows, [][]string{{"selected"}}) {
		t.Errorf("selected decode inflated an unrelated part: %q %v", rows, err)
	}
	if _, _, _, err := DecodeWorkbookWithOptions(data.Bytes(), DecodeOptions{SheetName: "Other"}); err == nil {
		t.Fatal("unreadable selected sheet accepted")
	}
}
