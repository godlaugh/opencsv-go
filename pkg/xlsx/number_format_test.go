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
