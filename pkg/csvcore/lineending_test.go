package csvcore

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestCRRecordsPreserveQuotedContentAndWindows(t *testing.T) {
	input := "id,note\r\"1\",\"a\rb\"\r\"2\",\"say \"\"yes\"\"\"\r\"3\",\"a\nb\"\r"
	path := filepath.Join(t.TempDir(), "cr.csv")
	if err := os.WriteFile(path, []byte(input), 0o600); err != nil {
		t.Fatal(err)
	}
	doc, err := OpenDocument(path, OpenOptions{PreviewRows: 10, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"id", "note"}, {"1", "a\rb"}, {"2", `say "yes"`}, {"3", "a\nb"}}
	if !reflect.DeepEqual(doc.Preview, want) || doc.RowIndex.Rows != len(want) {
		t.Fatalf("preview=%#v index=%+v", doc.Preview, doc.RowIndex)
	}
	all, err := ReadAllRecords(path, doc.Metadata)
	if err != nil || !reflect.DeepEqual(all, want) {
		t.Fatalf("all=%#v err=%v", all, err)
	}
	for start := range want {
		window, err := ReadRecordWindowWithIndex(path, doc.Metadata, doc.RowIndex, start, 1)
		if err != nil || !reflect.DeepEqual(window.Rows, want[start:start+1]) || window.SourceRows[0] != start {
			t.Fatalf("window %d: %+v err=%v", start, window, err)
		}
	}
	if CanStreamRecords(doc.Metadata) {
		t.Fatal("CR records must not use the LF-only streaming parser")
	}
	// Exercise every possible buffer boundary, including CR followed by a quote.
	dialect := doc.Metadata.Dialect
	whole := newRowBoundaryScanner(dialect)
	boundaries := whole.scan([]byte(input), 0)
	for split := 1; split < len(input); split++ {
		scanner := newRowBoundaryScanner(dialect)
		got := scanner.scan([]byte(input[:split]), 0)
		got = append(got, scanner.scan([]byte(input[split:]), int64(split))...)
		if !reflect.DeepEqual(got, boundaries) {
			t.Fatalf("split %d: boundaries %v, want %v", split, got, boundaries)
		}
	}
}

func TestRecordEndingDoesNotRewriteCellNewlines(t *testing.T) {
	for _, name := range []LineEndingName{LineEndingLF, LineEndingCRLF, LineEndingCR} {
		ending, err := NormalizeLineEndingName(string(name))
		if err != nil {
			t.Fatal(err)
		}
		meta := FileMetadata{LineEnding: ending, Dialect: Dialect{Delimiter: ','}}
		got, err := EncodeRecord([]string{"a\nb\r\nc\rd"}, meta, 0)
		want := "\"a\nb\r\nc\rd\"" + ending.Sequence
		if err != nil || string(got) != want {
			t.Fatalf("%s: encoded=%q want=%q err=%v", name, got, want, err)
		}
	}
}
