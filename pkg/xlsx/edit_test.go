package xlsx

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestPatchSheetRawPreservation(t *testing.T) {
	prefix := `<x:worksheet xmlns:x="urn:sheet"><x:sheetData><x:row r="2"><x:c r="A2"><x:f>1+1</x:f><x:v>2</x:v></x:c>`
	suffix := `<x:c r="D2"><x:v>234</x:v></x:c></x:row></x:sheetData></x:worksheet>`
	input := prefix + `<x:c r="C2" s="7"/>` + suffix
	var out bytes.Buffer
	if err := patchSheet(context.Background(), &out, strings.NewReader(input), map[[2]int]string{{1, 2}: "<&"}); err != nil {
		t.Fatal(err)
	}
	if out.String() != prefix+`<x:c r="C2" s="7" t="inlineStr"><x:is><x:t xml:space="preserve">&lt;&amp;</x:t></x:is></x:c>`+suffix {
		t.Fatal(out.String())
	}
	for _, col := range []int{0, 1} {
		if err := patchSheet(context.Background(), &out, strings.NewReader(input), map[[2]int]string{{1, col}: "x"}); err == nil {
			t.Fatal(col)
		}
	}
}

func TestWriteTableValuesAndLimits(t *testing.T) {
	var out bytes.Buffer
	rows := [][]string{{"name", "value"}, {"=notAFormula", " <&>\n好 "}}
	if err := WriteTable(&out, func(visit func(int, []string) error) error {
		for i, r := range rows {
			if err := visit(i, r); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	got, err := DecodeWorkbook(out.Bytes())
	if err != nil || len(got) != 2 || got[1][0] != rows[1][0] || got[1][1] != rows[1][1] {
		t.Fatal(got, err)
	}
	for _, v := range []string{strings.Repeat("😀", 16384), "invalid\x00"} {
		err = WriteTable(&out, func(visit func(int, []string) error) error { return visit(0, []string{v}) })
		if err == nil {
			t.Fatal("invalid value accepted")
		}
	}
}

func TestPatchSheetMultipleCellsAndLongTail(t *testing.T) {
	start := `<worksheet><sheetData><row r="1">`
	middle := `<c r="B1"><v>123</v></c></row><row r="3">`
	tail := `<c r="D3"><f>A1+B1</f><v>7</v></c></row></sheetData><!--` + strings.Repeat("preserved", 20000) + `--></worksheet>`
	input := start + `<c r="A1" t="s"><v>0</v></c>` + middle + `<c r="C3"><v>42</v></c>` + tail
	var out bytes.Buffer
	if err := patchSheet(context.Background(), &out, strings.NewReader(input), map[[2]int]string{{0, 0}: "first", {2, 2}: "last"}); err != nil {
		t.Fatal(err)
	}
	want := start + `<c r="A1" t="inlineStr"><is><t xml:space="preserve">first</t></is></c>` + middle +
		`<c r="C3" t="inlineStr"><is><t xml:space="preserve">last</t></is></c>` + tail
	if out.String() != want {
		t.Fatalf("got %d want %d: %.350s vs %.350s", out.Len(), len(want), out.String(), want)
	}
}
