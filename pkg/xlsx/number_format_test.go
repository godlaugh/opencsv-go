package xlsx

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestNumberFormatSectionsPreserveTypedValues(t *testing.T) {
	for _, sample := range []struct{ format, raw, want string }{
		{"m", "40729", "2011-07-05"}, {"mm", "40729", "2011-07-05"},
		{"mmm", "40729", "2011-07-05"}, {"mmmm", "40729", "2011-07-05"},
		{"mmmmm", "40729", "2011-07-05"}, {"[$-409]mmmm", "40729", "2011-07-05"},
		{"h:mm AM/PM", "0.5", "12:00:00"}, {"mm:ss", "0.5", "12:00:00"},
		{"mmm h:mm", "40729.5", "2011-07-05 12:00:00"},
		{"[h]:mm:ss", "1.5", "1.5"}, {"[mm]:ss", "2.75", "2.75"},
		{"[ss].000", "-1.125", "-1.125"}, {"[h]", "1.0000000000000000002", "1.0000000000000000002"},
		{`0.00 "days"`, "42", "42"}, {`0.00\d`, "42", "42"},
		{`0.00_d`, "42", "42"}, {`0.00*m`, "42", "42"},
		{`0.00";d"`, "42", "42"}, {`0.00;0.00;0.00;"days"@`, "42", "42"},
		{`0.00;yyyy-mm-dd`, "42", "42"}, {`0.00;yyyy-mm-dd;hh:mm`, "0", "00:00:00"},
		{`yyyy-mm-dd;0.00;@`, "0", "1899-12-31"},
		{`0.00;[<40000]yyyy-mm-dd`, "40729", "2011-07-05"},
		{`[>=40000]yyyy-mm-dd;[<0]hh:mm`, "42", "1900-02-11"},
		{`yyyy-mm-dd";0.00"`, "40729", "2011-07-05"},
		{`[>=40000]yyyy-mm-dd;0.00`, "40729", "2011-07-05"},
		{`[>=40000]yyyy-mm-dd;0.00`, "42", "42"},
		{`[>=40000]yyyy-mm-dd;[<0]0.00;hh:mm`, "0.5", "12:00:00"},
		{`[>=40000]yyyy-mm-dd;[<0]0.00;hh:mm`, "-2", "-2"},
		{`[>=40000]yyyy-mm-dd;[<0]0.00;hh:mm`, "40729", "2011-07-05"},
		{`[Red][<1]hh:mm;[Blue]yyyy-mm-dd`, "0.5", "12:00:00"},
		{`[Red][<1]hh:mm;[Blue]yyyy-mm-dd`, "40729", "2011-07-05"},
		{`[=40729]yyyy-mm-dd;0.00`, "40729", "2011-07-05"},
		{`[<>40729]0.00;yyyy-mm-dd`, "40729", "2011-07-05"},
		{`[<=4.0729E+4]yyyy-mm-dd;0.00`, "40729", "2011-07-05"},
		{`[>40729]yyyy-mm-dd;0.00`, "40729", "40729"},
		{`;;;`, "42", "42"}, {`[>=bad]yyyy-mm-dd`, "42", "42"},
		{`[>=1e100000000]yyyy-mm-dd`, "42", "42"}, {`[>=NaN]yyyy-mm-dd`, "42", "42"},
		{`"unclosed d`, "42", "42"}, {`[Red`, "42", "42"},
	} {
		t.Run(sample.format+"/"+sample.raw, func(t *testing.T) {
			parts := streamTestParts()
			parts["xl/workbook.xml"] = strings.ReplaceAll(parts["xl/workbook.xml"], `date1904="1"`, `date1904="0"`)
			var escaped bytes.Buffer
			if err := xml.EscapeText(&escaped, []byte(sample.format)); err != nil {
				t.Fatal(err)
			}
			parts["xl/styles.xml"] = fmt.Sprintf(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="%s"/></numFmts><cellXfs><xf numFmtId="164"/></cellXfs></styleSheet>`, escaped.String())
			parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row><c r="A1" s="0"><v>%s</v></c><c r="B1" s="0" t="str"><v>00123</v></c></row></sheetData></worksheet>`, sample.raw)
			data := zippedWorkbook(t, parts)
			want := [][]string{{sample.want, "00123"}}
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

func TestBuiltinElapsedTimePreservesNumericSerial(t *testing.T) {
	styles, err := parseStyles([]byte(`<styleSheet><cellXfs><xf numFmtId="46"/></cellXfs></styleSheet>`))
	if err != nil {
		t.Fatal(err)
	}
	for _, epoch := range []bool{false, true} {
		if value := cellValue("n", "1.5", "", nil, styles, 0, epoch); value != "1.5" {
			t.Fatal(value)
		}
	}
}

func TestImplicitRegionalNumberFormats(t *testing.T) {
	for _, group := range []struct {
		kind string
		ids  []int
	}{
		{"date", []int{27, 28, 29, 30, 31, 36, 50, 51, 54, 57, 58, 71, 72, 73, 74, 81}},
		{"time", []int{32, 33, 75, 76, 78, 80}},
		{"datetime", []int{77}},
		{"raw", []int{34, 35, 52, 53, 55, 56, 59, 60, 61, 62, 67, 68, 69, 70, 79, 99, 200}},
	} {
		for _, id := range group.ids {
			for _, epoch1904 := range []bool{false, true} {
				t.Run(fmt.Sprintf("id=%d/1904=%t", id, epoch1904), func(t *testing.T) {
					raw := "40729.5"
					if epoch1904 {
						raw = "39267.5"
					}
					want := map[string]string{"date": "2011-07-05", "time": "12:00:00", "datetime": "2011-07-05 12:00:00", "raw": raw}[group.kind]
					parts := streamTestParts()
					parts["xl/workbook.xml"] = strings.ReplaceAll(parts["xl/workbook.xml"], `date1904="1"`, fmt.Sprintf(`date1904="%t"`, epoch1904))
					parts["xl/styles.xml"] = fmt.Sprintf(`<styleSheet><cellXfs><xf numFmtId="%d"/></cellXfs></styleSheet>`, id)
					parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row><c r="A1" s="0"><v>%s</v></c><c r="B1" s="0" t="str"><v>%s</v></c><c r="C1" s="0"><f>1+1</f><v>%s</v></c></row></sheetData></worksheet>`, raw, raw, raw)
					data := zippedWorkbook(t, parts)
					expected := [][]string{{want, raw, want}}
					rows, _, selected, err := DecodeWorkbookWithOptions(data, DecodeOptions{})
					if err != nil || !reflect.DeepEqual(rows, expected) {
						t.Errorf("small: %q, want %q; %v", rows, expected, err)
					}
					ambiguous := int64(0)
					if id == 34 || id == 35 || id == 52 || id == 53 || id == 55 || id == 56 {
						ambiguous = 2
					}
					if selected.AmbiguousNumberFormats != ambiguous || selected.MissingFormulaCaches != 0 {
						t.Fatal("small worksheet warnings", selected)
					}
					book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
					if err != nil {
						t.Fatal(err)
					}
					defer book.Close()
					var streamed [][]string
					var ambiguousCells int64
					err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error {
						streamed = append(streamed, row.Values)
						ambiguousCells += row.AmbiguousNumberFormats
						return nil
					})
					if err != nil || !reflect.DeepEqual(streamed, expected) {
						t.Errorf("stream: %q, want %q; %v", streamed, expected, err)
					}
					if ambiguousCells != ambiguous {
						t.Fatal("stream worksheet warnings", ambiguousCells, ambiguous)
					}
				})
			}
		}
	}
}

func TestAmbiguousNumberFormatsCountOnlySelectedNumericCells(t *testing.T) {
	parts := streamTestParts()
	parts["xl/styles.xml"] = `<styleSheet><numFmts><numFmt numFmtId="52" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="34"/><xf numFmtId="52"/><xf numFmtId="79"/></cellXfs></styleSheet>`
	parts["xl/worksheets/sheet1.xml"] = `<worksheet><sheetData><row><c r="A1" s="0"><v>42.1250</v></c><c r="B1" s="0" t="n"><f>1+1</f><v>2</v></c><c r="C1" s="0"><f>1+1</f></c><c r="D1" s="0" t="str"><v>42</v></c><c r="E1" s="0" t="b"><v>1</v></c><c r="F1" s="0" t="e"><v>#N/A</v></c><c r="G1" s="0" t="d"><v>2011-07-05</v></c><c r="H1" s="0"><v>invalid</v></c><c r="I1" s="1"><v>39267</v></c><c r="J1" s="2"><v>1.5000</v></c><c r="K1" s="0"><v>NaN</v></c><c r="L1" s="0"><v>Inf</v></c><c r="M1" s="0" t="inlineStr"><is><t>42</t></is></c><c r="N1" s="0" t="s"><v>0</v></c></row></sheetData></worksheet>`
	data := zippedWorkbook(t, parts)
	rows, _, selected, err := DecodeWorkbookWithOptions(data, DecodeOptions{})
	if err != nil || selected.AmbiguousNumberFormats != 2 || selected.MissingFormulaCaches != 1 {
		t.Fatal(selected, err)
	}
	if rows[0][0] != "42.1250" || rows[0][8] != "2011-07-05" || rows[0][9] != "1.5000" {
		t.Fatal(rows)
	}
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	var streamed []StreamRow
	err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error { streamed = append(streamed, row); return nil })
	if err != nil || len(streamed) != 1 || streamed[0].AmbiguousNumberFormats != 2 || !reflect.DeepEqual(streamed[0].MissingFormulaCache, []int{2}) || !reflect.DeepEqual(streamed[0].Values, rows[0]) {
		t.Fatal(streamed, err)
	}
	_, _, other, err := DecodeWorkbookWithOptions(data, DecodeOptions{SheetName: "Other"})
	if err != nil || other.AmbiguousNumberFormats != 0 {
		t.Fatal("another sheet inherited warnings", other, err)
	}
}

func TestRegionalNumberFormatOverridesAndRawPrecision(t *testing.T) {
	for _, sample := range []struct {
		id          int
		code, value string
		want        string
	}{
		{31, "0.000", "40729.5000", "40729.5000"},
		{32, "yyyy-mm-dd", "40729.5", "2011-07-05"},
		{34, "hh:mm:ss", "40729.5", "12:00:00"},
		{34, "yyyy-mm-dd", "40729.5", "2011-07-05"},
		{77, "[h]:mm:ss", "40729.5000", "40729.5000"},
		{79, "", "-1.0000000000000000002", "-1.0000000000000000002"},
		{34, "", "40729.0000000000000002", "40729.0000000000000002"},
		{31, "", "invalid", "invalid"},
		{31, "", "-1", "-1"},
	} {
		t.Run(fmt.Sprintf("%d/%s/%s", sample.id, sample.code, sample.value), func(t *testing.T) {
			var escaped bytes.Buffer
			if err := xml.EscapeText(&escaped, []byte(sample.code)); err != nil {
				t.Fatal(err)
			}
			styles, err := parseStyles([]byte(fmt.Sprintf(`<styleSheet><numFmts><numFmt numFmtId="%d" formatCode="%s"/></numFmts><cellXfs><xf numFmtId="%d"/></cellXfs></styleSheet>`, sample.id, escaped.String(), sample.id)))
			if err != nil {
				t.Fatal(err)
			}
			if got := cellValue("n", sample.value, "", nil, styles, 0, false); got != sample.want {
				t.Fatalf("got %q, want %q", got, sample.want)
			}
			if sample.code != "" {
				for _, region := range []string{"zh-cn", "zh-tw", "ja-jp", "ko-kr"} {
					resolved := regionalNumberFormats(styles, region)
					if got := cellValue("n", sample.value, "", nil, resolved, 0, false); got != sample.want {
						t.Fatalf("explicit format changed under %s: %q", region, got)
					}
				}
			}
		})
	}
}

func TestFileNumberFormatRegionAcrossReaders(t *testing.T) {
	for _, epoch1904 := range []bool{false, true} {
		for _, id := range []int{34, 35, 52, 53, 55, 56} {
			parts := streamTestParts()
			parts["xl/workbook.xml"] = strings.ReplaceAll(parts["xl/workbook.xml"], `date1904="1"`, fmt.Sprintf(`date1904="%t"`, epoch1904))
			parts["xl/styles.xml"] = fmt.Sprintf(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.000"/></numFmts><cellXfs><xf numFmtId="%d"/><xf numFmtId="164"/></cellXfs></styleSheet>`, id)
			raw := "40729.5000"
			if epoch1904 {
				raw = "39267.5000"
			}
			parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row><c s="0"><v>%s</v></c><c s="0"><f>1+1</f><v>%s</v></c><c s="0" t="str"><v>%s</v></c><c s="1"><v>%s</v></c></row></sheetData></worksheet>`, raw, raw, raw, raw)
			data := zippedWorkbook(t, parts)
			book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			for _, region := range []string{"", "zh-cn", "zh-tw", "ja-jp", "ko-kr", "raw"} {
				t.Run(fmt.Sprintf("id=%d/1904=%t/region=%s", id, epoch1904, region), func(t *testing.T) {
					value, ambiguous := "2011-07-05", int64(0)
					if region == "zh-tw" || region == "zh-cn" && id != 52 && id != 53 {
						value = "12:00:00"
					}
					if region == "" || region == "raw" {
						value, ambiguous = raw, 2
					}
					want := [][]string{{value, value, raw, raw}}
					options := DecodeOptions{NumberFormatRegion: region}
					rows, _, selected, err := DecodeWorkbookWithOptions(data, options)
					if err != nil || !reflect.DeepEqual(rows, want) || selected.AmbiguousNumberFormats != ambiguous {
						t.Fatal("small", rows, selected, err)
					}
					var streamed [][]string
					var warnings int64
					err = book.WalkSheet(context.Background(), options, func(row StreamRow) error {
						streamed = append(streamed, row.Values)
						warnings += row.AmbiguousNumberFormats
						return nil
					})
					if err != nil || !reflect.DeepEqual(streamed, want) || warnings != ambiguous {
						t.Fatal("stream", streamed, warnings, err)
					}
				})
			}
			if _, _, _, err := DecodeWorkbookWithOptions(data, DecodeOptions{NumberFormatRegion: "unknown"}); err == nil {
				t.Fatal("small decoder accepted unknown region")
			}
			if err := book.WalkSheet(context.Background(), DecodeOptions{NumberFormatRegion: "unknown"}, func(StreamRow) error { t.Fatal("invalid region emitted a row"); return nil }); err == nil {
				t.Fatal("stream decoder accepted unknown region")
			}
			book.Close()
		}
	}
	if got, err := ParseNumberFormatRegion(" ZH-CN "); err != nil || got != "zh-cn" {
		t.Fatal(got, err)
	}
}
