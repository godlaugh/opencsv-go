//go:build xlsxnativebench

package xlsx

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

func nativeRows(t *testing.T, book *NativeExperimentWorkbook, options DecodeOptions) []StreamRow {
	t.Helper()
	var rows []StreamRow
	var progress int64
	err := book.WalkSheet(context.Background(), options, func(row StreamRow) error {
		if row.ProcessedBytes < progress {
			t.Fatal("byte progress moved backwards")
		}
		progress = row.ProcessedBytes
		row.ProcessedBytes = 0
		rows = append(rows, row)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return rows
}

func TestNativeExperimentWorkbookSemanticsAndCleanup(t *testing.T) {
	data := zippedWorkbook(t, streamTestParts())
	root := t.TempDir()
	book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = book.Close() })
	want := []StreamRow{{Index: 0, Values: []string{"", "header"}}, {Index: 2, Values: []string{"Ada Lovelace", "TRUE", "1904-01-01", "5", ""}, MissingFormulaCache: []int{4}}}
	if rows := nativeRows(t, book, DecodeOptions{}); !reflect.DeepEqual(rows, want) {
		t.Fatalf("%#v", rows)
	}
	if rows := nativeRows(t, book, DecodeOptions{SheetName: "Other"}); !reflect.DeepEqual(rows, []StreamRow{{Index: 0, Values: []string{"other sheet"}}}) {
		t.Fatalf("%#v", rows)
	}
	if book.SharedStrings().Count != 2 || book.PeakBridgeBytes == 0 || book.DecodedCells != 7 {
		t.Fatal("missing native/dictionary metrics", book)
	}
	if err := book.WalkSheet(context.Background(), DecodeOptions{SheetName: "missing"}, func(StreamRow) error { return nil }); err == nil {
		t.Fatal("unknown sheet accepted")
	}
	if err := book.Close(); err != nil {
		t.Fatal(err)
	}
	if err := book.Close(); err != nil {
		t.Fatal(err)
	}
	if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); err == nil {
		t.Fatal("closed book accepted")
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("private dictionary leaked", entries, err)
	}
}

func TestNativeExperimentDatesTypesAndSparseRows(t *testing.T) {
	for _, epoch := range []bool{false, true} {
		parts := streamTestParts()
		serial := 40729
		if epoch {
			serial = 39267
		}
		parts["xl/workbook.xml"] = strings.ReplaceAll(parts["xl/workbook.xml"], `date1904="1"`, fmt.Sprintf(`date1904="%t"`, epoch))
		parts["xl/styles.xml"] = `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><cellXfs><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="21"/><xf numFmtId="34"/></cellXfs></styleSheet>`
		parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row r="1"/><row r="3"><c r="A3" s=""><v>%d</v></c><c r="B3" s="1"><v>%d.5</v></c><c r="C3" s="2"><v>0.75</v></c><c r="D3"><v>9007199254740993.001</v></c><c r="E3" t="str"><v>00123</v></c><c r="F3" t="b"><v>0</v></c><c r="G3" t="e"><v>#N/A</v></c><c r="H3" t="d"><v>2024-02-29T12:00:00Z</v></c><c r="J3" s="3"><v>42.1250</v></c></row><row r="7"/></sheetData><mergeCells><mergeCell ref="A3:B3"/></mergeCells></worksheet>`, serial, serial)
		data := zippedWorkbook(t, parts)
		book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		rows := nativeRows(t, book, DecodeOptions{})
		want := []StreamRow{{Index: 0}, {Index: 2, Values: []string{"2011-07-05", "2011-07-05 12:00:00", "18:00:00", "9007199254740993.001", "00123", "FALSE", "#N/A", "2024-02-29T12:00:00Z", "", "42.1250"}, AmbiguousNumberFormats: 1}, {Index: 6}}
		if !reflect.DeepEqual(rows, want) {
			t.Fatalf("epoch %t: %#v", epoch, rows)
		}
		if err := book.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNativeExperimentFormulaAvailability(t *testing.T) {
	for _, sample := range []struct {
		cell, value string
		missing     bool
	}{
		{`<c><f>1+1</f></c>`, "", true}, {`<c><f/><v/></c>`, "", true},
		{`<c t="b"><f>TRUE()</f><v/></c>`, "", true}, {`<c t="str"><f>text</f></c>`, "", true},
		{`<c><f t="shared" si="0"/></c>`, "", true}, {`<c><f>1-1</f><v>0</v></c>`, "0", false},
		{`<c t="b"><f>FALSE()</f><v>0</v></c>`, "FALSE", false}, {`<c t="str"><f>empty</f><v/></c>`, "", false},
		{`<c t="e"><f>1/0</f><v>#DIV/0!</v></c>`, "#DIV/0!", false}, {`<c/>`, "", false},
	} {
		t.Run(sample.cell, func(t *testing.T) {
			parts := streamTestParts()
			parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row>` + sample.cell + `</row></sheetData></worksheet>`
			data := zippedWorkbook(t, parts)
			book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			rows := nativeRows(t, book, DecodeOptions{})
			if len(rows) != 1 || !reflect.DeepEqual(rows[0].Values, []string{sample.value}) || (len(rows[0].MissingFormulaCache) != 0) != sample.missing {
				t.Fatalf("%#v", rows)
			}
		})
	}
}

func TestNativeExperimentInvalidCoordinatesAndReferences(t *testing.T) {
	for _, sheet := range []string{
		`<row><c r="B1"/><c r="A1"/></row>`, `<row r="2"/><row r="1"/>`, `<row r="1048577"/>`,
		`<row><c r="XFE1"/></row>`, `<c/>`, `<row><row/></row>`, `<row><c t="s"><v>-1</v></c></row>`,
		`<row><c t="s"><v>2</v></c></row>`, `<row><c t="s"><v>bad</v></c></row>`,
	} {
		t.Run(sheet, func(t *testing.T) {
			parts := streamTestParts()
			parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData>` + sheet + `</sheetData></worksheet>`
			data := zippedWorkbook(t, parts)
			book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); err == nil {
				t.Fatal("invalid sheet accepted")
			}
		})
	}
}

type nativeFailWriter struct{ err error }

func (writer nativeFailWriter) Write([]byte) (int, error) { return 0, writer.err }

func TestNativeExperimentStorageFailureAndCancellationCleanup(t *testing.T) {
	data := zippedWorkbook(t, streamTestParts())
	for _, target := range []string{"shared-data", "shared-offsets"} {
		root := t.TempDir()
		want := errors.New("injected write failure")
		_, err := openNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), root, func(name string, file *os.File) io.Writer {
			if name == target {
				return nativeFailWriter{want}
			}
			return file
		})
		if !errors.Is(err, want) || !errors.Is(err, ErrCacheStorage) {
			t.Fatal(err)
		}
		entries, err := os.ReadDir(root)
		if err != nil || len(entries) != 0 {
			t.Fatal("failed dictionary leaked", entries, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	book, err := OpenNativeExperiment(ctx, bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	count := 0
	err = book.WalkSheet(ctx, DecodeOptions{}, func(StreamRow) error { count++; cancel(); return nil })
	if !errors.Is(err, context.Canceled) || count != 1 {
		t.Fatal(count, err)
	}
	if _, err := OpenNativeExperiment(ctx, bytes.NewReader(data), int64(len(data)), t.TempDir()); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	want := errors.New("visitor stopped")
	if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return want }); !errors.Is(err, want) {
		t.Fatal(err)
	}
}

func TestNativeExperimentDuplicatePartsAndCRC(t *testing.T) {
	for _, duplicate := range []bool{false, true} {
		var buffer bytes.Buffer
		writer := zip.NewWriter(&buffer)
		for name, body := range streamTestParts() {
			part, err := writer.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := io.WriteString(part, body); err != nil {
				t.Fatal(err)
			}
		}
		name, body := "xl/sharedStrings.xml", "<sst/>"
		if !duplicate {
			name = "xl/worksheets/corrupt.xml"
		}
		part, err := writer.CreateRaw(&zip.FileHeader{Name: name, Method: zip.Store, CRC32: 1, CompressedSize64: uint64(len(body)), UncompressedSize64: uint64(len(body))})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, body); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		root := t.TempDir()
		book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(buffer.Bytes()), int64(buffer.Len()), root)
		if duplicate {
			if err == nil {
				book.Close()
				t.Fatal("duplicate ZIP part accepted")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		book.Sheets[0].Path = name
		if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); !errors.Is(err, zip.ErrChecksum) {
			t.Fatal("CRC failure lost", err)
		}
		if err := book.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNativeExperimentPreviewStopsBeforeLargeMalformedSuffix(t *testing.T) {
	for _, padding := range []int{0, 32768} {
		t.Run(fmt.Sprintf("padding=%d", padding), func(t *testing.T) {
			parts := streamTestParts()
			parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row><c t="str"><v>preview</v></c></row>` + strings.Repeat(" ", padding) + `<broken`
			data := zippedWorkbook(t, parts)
			book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			count := 0
			err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error {
				count++
				if row.Values[0] != "preview" {
					t.Fatal(row)
				}
				return ErrStopRows
			})
			if err != nil || count != 1 {
				t.Fatal(count, err)
			}
			if err := book.WalkSheet(context.Background(), DecodeOptions{}, func(StreamRow) error { return nil }); err == nil {
				t.Fatal("full malformed sheet accepted")
			}
		})
	}
}

func TestNativeExperimentRegionalFormats(t *testing.T) {
	for _, epoch := range []bool{false, true} {
		for _, id := range []int{34, 35, 52, 53, 55, 56} {
			parts := streamTestParts()
			parts["xl/workbook.xml"] = strings.ReplaceAll(parts["xl/workbook.xml"], `date1904="1"`, fmt.Sprintf(`date1904="%t"`, epoch))
			parts["xl/styles.xml"] = fmt.Sprintf(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.000"/></numFmts><cellXfs><xf numFmtId="%d"/><xf numFmtId="164"/></cellXfs></styleSheet>`, id)
			raw := "40729.5000"
			if epoch {
				raw = "39267.5000"
			}
			parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row><c s="0"><v>%s</v></c><c s="0"><f>1+1</f><v>%s</v></c><c s="0" t="str"><v>%s</v></c><c s="1"><v>%s</v></c></row></sheetData></worksheet>`, raw, raw, raw, raw)
			data := zippedWorkbook(t, parts)
			book, err := OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			for _, region := range []string{"", "zh-cn", "zh-tw", "ja-jp", "ko-kr", "raw"} {
				t.Run(fmt.Sprintf("epoch=%t/id=%d/region=%s", epoch, id, region), func(t *testing.T) {
					value, warnings := "2011-07-05", int64(0)
					if region == "zh-tw" || region == "zh-cn" && id != 52 && id != 53 {
						value = "12:00:00"
					}
					if region == "" || region == "raw" {
						value, warnings = raw, 2
					}
					want := []StreamRow{{Index: 0, Values: []string{value, value, raw, raw}, AmbiguousNumberFormats: warnings}}
					if rows := nativeRows(t, book, DecodeOptions{NumberFormatRegion: region}); !reflect.DeepEqual(rows, want) {
						t.Fatalf("%#v", rows)
					}
				})
			}
			if err := book.WalkSheet(context.Background(), DecodeOptions{NumberFormatRegion: "unknown"}, func(StreamRow) error { t.Fatal("invalid region emitted data"); return nil }); err == nil {
				t.Fatal("invalid region accepted")
			}
			if err := book.Close(); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestNativeExperimentPartialStorageFailuresAndRetry(t *testing.T) {
	parts := streamTestParts()
	var shared strings.Builder
	shared.WriteString("<sst>")
	for i := 0; i < 40000; i++ {
		fmt.Fprintf(&shared, "<si><t>value-%d-%s</t></si>", i, strings.Repeat("x", 80))
	}
	shared.WriteString("</sst>")
	parts["xl/sharedStrings.xml"] = shared.String()
	data := zippedWorkbook(t, parts)
	for _, target := range []string{"shared-data", "shared-offsets"} {
		for _, cause := range []error{syscall.ENOSPC, syscall.EACCES} {
			root := t.TempDir()
			var files []*os.File
			var fault *sharedFaultWriter
			book, err := openNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), root, func(name string, file *os.File) io.Writer {
				files = append(files, file)
				if name == target {
					fault = &sharedFaultWriter{file: file, left: (256 << 10) + 5, err: cause}
					return fault
				}
				return file
			})
			if book != nil || !errors.Is(err, cause) || !errors.Is(err, ErrCacheStorage) {
				t.Fatal(book, err)
			}
			if fault == nil || fault.written != (256<<10)+5 || fault.calls < 2 {
				t.Fatal("partial append not exercised", fault)
			}
			for _, file := range files {
				if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
					t.Fatal("file remains open", err)
				}
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
			book, err = OpenNativeExperiment(context.Background(), bytes.NewReader(data), int64(len(data)), root)
			if err != nil {
				t.Fatal(err)
			}
			for i := int64(39999); i >= 0; i-- {
				value, err := book.shared.get(i)
				if err != nil || value != fmt.Sprintf("value-%d-%s", i, strings.Repeat("x", 80)) {
					t.Fatal(i, value, err)
				}
			}
			if book.SharedStrings().CachedBytes > sharedStringCacheBytes {
				t.Fatal("cache unbounded")
			}
			if err := book.Close(); err != nil {
				t.Fatal(err)
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
		}
	}
}
