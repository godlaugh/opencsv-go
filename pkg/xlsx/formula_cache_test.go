package xlsx

import (
	"bytes"
	"context"
	"fmt"
	"reflect"
	"testing"
)

func TestFormulaCacheAvailabilityAcrossDecoders(t *testing.T) {
	for _, sample := range []struct {
		name, cell, value string
		missing           bool
	}{
		{"missing-number", `<c r="B1"><f>1+1</f></c>`, "", true},
		{"empty-number", `<c r="B1"><f>1+1</f><v/></c>`, "", true},
		{"missing-boolean", `<c r="B1" t="b"><f>TRUE()</f></c>`, "", true},
		{"empty-boolean", `<c r="B1" t="b"><f>TRUE()</f><v/></c>`, "", true},
		{"missing-string", `<c r="B1" t="str"><f>"text"</f></c>`, "", true},
		{"shared-follower", `<c r="B1"><f t="shared" si="0"/></c>`, "", true},
		{"zero", `<c r="B1"><f>1-1</f><v>0</v></c>`, "0", false},
		{"false", `<c r="B1" t="b"><f>FALSE()</f><v>0</v></c>`, "FALSE", false},
		{"empty-string", `<c r="B1" t="str"><f>""</f><v/></c>`, "", false},
		{"error", `<c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>`, "#DIV/0!", false},
		{"blank", `<c r="B1"/>`, "", false},
	} {
		t.Run(sample.name, func(t *testing.T) {
			parts := streamTestParts()
			parts["xl/worksheets/sheet1.xml"] = fmt.Sprintf(`<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c>%s</row></sheetData></worksheet>`, sample.cell)
			data := zippedWorkbook(t, parts)
			want := [][]string{{"1", sample.value}}
			var missing int64
			if sample.missing {
				missing = 1
			}
			rows, _, selected, err := DecodeWorkbookWithOptions(data, DecodeOptions{})
			if err != nil || !reflect.DeepEqual(rows, want) || selected.MissingFormulaCaches != missing {
				t.Fatal(rows, selected, err)
			}
			book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			var streamed []StreamRow
			err = book.WalkSheet(context.Background(), DecodeOptions{}, func(row StreamRow) error { streamed = append(streamed, row); return nil })
			if err != nil || len(streamed) != 1 || !reflect.DeepEqual(streamed[0].Values, want[0]) || int64(len(streamed[0].MissingFormulaCache)) != missing {
				t.Fatal(streamed, err)
			}
			if sample.missing && streamed[0].MissingFormulaCache[0] != 1 {
				t.Fatal("incorrect unavailable coordinate", streamed[0])
			}
			_, _, other, err := DecodeWorkbookWithOptions(data, DecodeOptions{SheetIndex: 2})
			if err != nil || other.MissingFormulaCaches != 0 {
				t.Fatal("another worksheet inherited missing results", other, err)
			}
		})
	}
}
