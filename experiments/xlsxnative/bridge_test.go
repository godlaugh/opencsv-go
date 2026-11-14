//go:build xlsxnativebench

package xlsxnative

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func records(t *testing.T, input string, shared bool) []Record {
	t.Helper()
	decoder, err := New(context.Background(), strings.NewReader(input), shared)
	if err != nil {
		t.Fatal(err)
	}
	defer decoder.Close()
	var result []Record
	for {
		record, err := decoder.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if record.Consumed < 0 || record.Consumed > int64(len(input)) {
			t.Fatalf("invalid byte progress: %d", record.Consumed)
		}
		record.Consumed = 0
		result = append(result, record)
	}
	if decoder.InputBytes() != int64(len(input)) {
		t.Fatal("input was not consumed fully")
	}
	return result
}

func TestNativeCellRecords(t *testing.T) {
	input := `<x:worksheet xmlns:x="urn:test"><x:sheetData><x:row r="3"><x:c r="B3" t="str" s="4"><x:f>1+1</x:f><x:v>00123&amp;&lt;</x:v></x:c><x:c r="D3" t="inlineStr"><x:is><x:r><x:t xml:space="preserve"> left </x:t></x:r><x:rPh><x:t>omit</x:t></x:rPh><x:r><x:t><![CDATA[<right>]]></x:t></x:r></x:is></x:c><x:c r="E3"><x:f/><x:v/></x:c><x:c r="F3"/></x:row><x:row r="5"/></x:sheetData></x:worksheet>`
	want := []Record{
		{Kind: RowStart, Reference: "3"},
		{Kind: Cell, Reference: "B3", Type: "str", Style: "4", Raw: "00123&<", HasValue: true, HasFormula: true, HasStyle: true},
		{Kind: Cell, Reference: "D3", Type: "inlineStr", Inline: " left <right>"},
		{Kind: Cell, Reference: "E3", HasValue: true, HasFormula: true},
		{Kind: Cell, Reference: "F3"},
		{Kind: RowEnd}, {Kind: RowStart, Reference: "5", Empty: true},
	}
	if got := records(t, input, false); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v; want %#v", got, want)
	}
}

func TestNativeSharedStringRecords(t *testing.T) {
	input := `<sst><si/><si><t>one&#x20;&#x4e2d;</t></si><si><r><t>a</t></r><rPh><t>skip</t></rPh><r><t>b</t></r></si><si><t/><rPh/><t>last</t></si></sst>`
	want := []Record{{Kind: Shared}, {Kind: Shared, Inline: "one \u4e2d"}, {Kind: Shared, Inline: "ab"}, {Kind: Shared, Inline: "last"}}
	if got := records(t, input, true); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v; want %#v", got, want)
	}
}

func consume(source io.Reader, shared bool) error {
	decoder, err := New(context.Background(), source, shared)
	if err != nil {
		return err
	}
	defer decoder.Close()
	for {
		_, err = decoder.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func TestNativeRejectsMalformedAndExternalXML(t *testing.T) {
	for _, input := range []string{
		`<worksheet><row><c><v>1</v></row></worksheet>`,
		`<worksheet><row><c>`, `<worksheet><row a="1" a="2"/></worksheet>`,
		`<worksheet><row><c><v>&missing;</v></c></row></worksheet>`,
		`<!DOCTYPE worksheet [<!ENTITY x "boom">]><worksheet><row><c><v>&x;</v></c></row></worksheet>`,
		`<!DOCTYPE worksheet SYSTEM "file:///not-opened-by-native-prototype"><worksheet/>`,
		`<!DOCTYPE worksheet SYSTEM "https://invalid.example/never"><worksheet/>`,
		`<worksheet><row><c><c/></c></row></worksheet>`,
		"<worksheet>\x00</worksheet>", "<worksheet>\xff</worksheet>",
	} {
		t.Run(input, func(t *testing.T) {
			if err := consume(strings.NewReader(input), false); err == nil {
				t.Fatal("invalid XML accepted")
			}
		})
	}
	if err := consume(strings.NewReader(`<sst><si><si/></si></sst>`), true); err == nil {
		t.Fatal("nested shared strings accepted")
	}
}

func TestNativeValueBudgetAndOwnedRecords(t *testing.T) {
	value := strings.Repeat("x", 1<<20)
	for _, shared := range []bool{false, true} {
		wrap := func(value string) string {
			if shared {
				return `<sst><si><t>` + value + `</t></si></sst>`
			}
			return `<worksheet><row><c t="str"><v>` + value + `</v></c></row></worksheet>`
		}
		if err := consume(strings.NewReader(wrap(value)), shared); err != nil {
			t.Fatal(err)
		}
		if err := consume(strings.NewReader(wrap(value+"x")), shared); err == nil {
			t.Fatal("oversize value accepted")
		}
	}
	input := `<worksheet><row><c><v>` + value[:len(value)/2] + `</v><is><t>` + value[:len(value)/2] + `x</t></is></c></row></worksheet>`
	if err := consume(strings.NewReader(input), false); err == nil {
		t.Fatal("combined cell budget ignored")
	}
	got := records(t, `<sst><si><t>original</t></si><si><t>replacement</t></si></sst>`, true)
	if got[0].Inline != "original" {
		t.Fatal("returned strings borrowed native memory")
	}
}

type readFunc func([]byte) (int, error)

func (read readFunc) Read(p []byte) (int, error) { return read(p) }

func TestNativeReaderErrorContracts(t *testing.T) {
	want := errors.New("source failed")
	for _, source := range []io.Reader{
		readFunc(func([]byte) (int, error) { return 0, want }),
		readFunc(func(p []byte) (int, error) { return copy(p, `<worksheet/>`), want }),
	} {
		if err := consume(source, false); !errors.Is(err, want) {
			t.Fatalf("source error lost: %v", err)
		}
	}
	if err := consume(readFunc(func([]byte) (int, error) { return 0, nil }), false); !errors.Is(err, io.ErrNoProgress) {
		t.Fatal(err)
	}
	for _, count := range []int{-1, 1 << 30} {
		if err := consume(readFunc(func([]byte) (int, error) { return count, nil }), false); err == nil {
			t.Fatal("invalid read count accepted")
		}
	}
	input := strings.NewReader(`<worksheet><row><c><v>ok</v></c></row></worksheet>`)
	empties := 3
	if err := consume(readFunc(func(p []byte) (int, error) {
		if empties > 0 {
			empties--
			return 0, nil
		}
		return input.Read(p)
	}), false); err != nil {
		t.Fatal(err)
	}
	final := strings.NewReader(`<worksheet/>`)
	if err := consume(readFunc(func(p []byte) (int, error) {
		n, err := final.Read(p)
		if final.Len() == 0 {
			err = io.EOF
		}
		return n, err
	}), false); err != nil {
		t.Fatal(err)
	}
}

func TestNativeCancellationAndClose(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := New(ctx, strings.NewReader(`<worksheet/>`), false); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	decoder, err := New(ctx, strings.NewReader(`<worksheet><row><c/></row></worksheet>`), false)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err := decoder.Next(); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	decoder.Close()
	decoder.Close()
	if decoder.BufferBytes() != 0 {
		t.Fatal("closed buffers retained")
	}
	if _, err := decoder.Next(); err == nil {
		t.Fatal("read after close accepted")
	}
	if _, err := New(context.Background(), nil, false); err == nil {
		t.Fatal("nil input accepted")
	}
}

func TestNativeCancellationDuringInput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	source := strings.NewReader(`<worksheet><row><c t="str"><v>` + strings.Repeat("x", 512<<10) + `</v></c></row></worksheet>`)
	read := 0
	decoder, err := New(ctx, readFunc(func(p []byte) (int, error) {
		n, err := source.Read(p)
		read += n
		if read >= 128<<10 {
			cancel()
		}
		return n, err
	}), false)
	if err != nil {
		t.Fatal(err)
	}
	defer decoder.Close()
	for {
		_, err := decoder.Next()
		if errors.Is(err, context.Canceled) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if read < 128<<10 || read >= 512<<10 {
		t.Fatal("cancellation did not stop native input", read)
	}
}
