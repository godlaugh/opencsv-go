package csvcore

import (
	"bytes"
	"encoding/csv"
	"strconv"
	"strings"
	"testing"
)

func TestSniffDoesNotInventAlternateQuoteDialect(t *testing.T) {
	for _, delimiter := range []rune{',', '\t', ';', '|'} {
		var input bytes.Buffer
		writer := csv.NewWriter(&input)
		writer.Comma = delimiter
		if err := writer.Write([]string{"id", "value", "padding"}); err != nil {
			t.Fatal(err)
		}
		for row := 1; row <= 80; row++ {
			value := "9007199254740993"
			if row%7 == 0 {
				value = "1" + string(delimiter) + "234.50"
			}
			if err := writer.Write([]string{strconv.Itoa(row), value, strings.Repeat("x", 100)}); err != nil {
				t.Fatal(err)
			}
		}
		writer.Flush()
		if err := writer.Error(); err != nil {
			t.Fatal(err)
		}
		dialect := Sniff(input.Bytes())
		if dialect.Delimiter != delimiter || dialect.QuoteChar != `"` || dialect.QuoteEscape != QuoteEscapeDouble || dialect.EstimatedColumns != 3 {
			t.Fatal("invented a quote dialect without field-start evidence", delimiter, dialect)
		}
	}
}

func TestSniffPartialWideRecordDoesNotDefeatCompleteWidths(t *testing.T) {
	for _, delimiter := range []string{",", "\t", ";", "|"} {
		for _, ending := range []string{"\n", "\r\n", "\r"} {
			fields := make([]string, 256)
			for i := range fields {
				fields[i] = strings.Repeat("x", 100)
			}
			complete := strings.Join(fields, delimiter) + ending
			partial := strings.Join(fields[:123], delimiter)
			for _, tail := range []string{partial, partial + delimiter + "\"continued\n", partial + delimiter + "\"escaped \"\"quote\"\"\n"} {
				dialect := sniff([]byte(complete+tail), true)
				if dialect.Delimiter != rune(delimiter[0]) || dialect.EstimatedColumns != len(fields) || dialect.HasHeader {
					t.Fatal(delimiter, ending, dialect)
				}
			}
			// No complete row is still useful delimiter evidence, not a reason
			// to scan the whole source or invent a header.
			dialect := sniff([]byte(partial), true)
			if dialect.Delimiter != rune(delimiter[0]) || dialect.EstimatedColumns != 123 || dialect.HasHeader {
				t.Fatal("partial first record", delimiter, ending, dialect)
			}
		}
	}
}

func TestSniffCompleteMissingNewlineStillInfersHeader(t *testing.T) {
	dialect := Sniff([]byte("id\tname\n1\tAda"))
	if dialect.Delimiter != '\t' || !dialect.HasHeader || dialect.EstimatedColumns != 2 {
		t.Fatal(dialect)
	}
}

func TestSniffDetectsCommaAndHeader(t *testing.T) {
	dialect := Sniff([]byte("id,name,score\n1,Ada,98\n2,Linus,95\n"))
	if dialect.Delimiter != ',' {
		t.Fatalf("delimiter = %q, want comma", dialect.Delimiter)
	}
	if !dialect.HasHeader {
		t.Fatal("expected header")
	}
	if dialect.EstimatedColumns != 3 {
		t.Fatalf("columns = %d, want 3", dialect.EstimatedColumns)
	}
}

func TestSniffDetectsTab(t *testing.T) {
	dialect := Sniff([]byte("id\tname\tscore\n1\tAda\t98\n2\tLinus\t95\n"))
	if dialect.Delimiter != '\t' {
		t.Fatalf("delimiter = %q, want tab", dialect.Delimiter)
	}
	if dialect.DelimiterName != "tab" {
		t.Fatalf("delimiter name = %q, want tab", dialect.DelimiterName)
	}
}

func TestSniffDetectsSingleQuoteWithEmbeddedDelimiter(t *testing.T) {
	dialect := Sniff([]byte("id,note\n1,'hello, world'\n2,'plain'\n"))
	if dialect.Delimiter != ',' {
		t.Fatalf("delimiter = %q, want comma", dialect.Delimiter)
	}
	if dialect.QuoteChar != "'" {
		t.Fatalf("quote char = %q, want single quote", dialect.QuoteChar)
	}
	if dialect.EstimatedColumns != 2 {
		t.Fatalf("columns = %d, want 2", dialect.EstimatedColumns)
	}
}

func TestSniffDetectsSingleQuoteWithoutEmbeddedDelimiter(t *testing.T) {
	dialect := Sniff([]byte("id,note\n'1','Ada'\n'2','Grace'\n"))
	if dialect.QuoteChar != "'" {
		t.Fatalf("quote char = %q, want single quote", dialect.QuoteChar)
	}
	if dialect.EstimatedColumns != 2 {
		t.Fatalf("columns = %d, want 2", dialect.EstimatedColumns)
	}
}

func TestSniffDetectsBackslashQuoteEscape(t *testing.T) {
	dialect := Sniff([]byte("id,note\n1,\"has \\\"quote\\\" and comma, ok\"\n2,plain\n"))
	if dialect.QuoteEscape != QuoteEscapeBackslash {
		t.Fatalf("quote escape = %q, want backslash", dialect.QuoteEscape)
	}
	if dialect.EstimatedColumns != 2 {
		t.Fatalf("columns = %d, want 2", dialect.EstimatedColumns)
	}
}

func TestSniffDetectsTextDimensionHeader(t *testing.T) {
	dialect := Sniff([]byte("region,label\nAPAC,Asia Pacific\nEU,Europe\n"))
	if !dialect.HasHeader {
		t.Fatal("expected text dimension table header")
	}
}

func TestSniffDetectsLocalizedTextHeader(t *testing.T) {
	dialect := Sniff([]byte("名前,メモ\n太郎,かな\n花子,メモあり\n"))
	if !dialect.HasHeader {
		t.Fatal("expected localized text header")
	}
}

func TestSniffAvoidsWeakLocalizedTextHeader(t *testing.T) {
	dialect := Sniff([]byte("太郎,かな\n花子,メモあり\n三郎,なし\n"))
	if dialect.HasHeader {
		t.Fatal("did not expect localized text data rows to be promoted to header")
	}
}

func TestSniffAvoidsWeakAllTextHeader(t *testing.T) {
	dialect := Sniff([]byte("A,B\nC,D\nE,F\n"))
	if dialect.HasHeader {
		t.Fatal("did not expect weak all-text rows to be promoted to header")
	}
}

func TestSniffAvoidsPersonNameRowsAsHeader(t *testing.T) {
	dialect := Sniff([]byte("Ada,Lovelace\nGrace,Hopper\nLinus,Torvalds\n"))
	if dialect.HasHeader {
		t.Fatal("did not expect person-name data rows to be promoted to header")
	}
}

func TestSniffRequiresMoreThanOneSemanticTextHeader(t *testing.T) {
	dialect := Sniff([]byte("Ada,score\nGrace,Hopper\nLinus,Torvalds\n"))
	if dialect.HasHeader {
		t.Fatal("did not expect one common-looking text value to promote a text table header")
	}
}

func TestSniffDetectsGeneratedFieldHeaders(t *testing.T) {
	dialect := Sniff([]byte("field_01,field_02\nsegment_0,2026-05-01\nsegment_1,2026-05-02\n"))
	if !dialect.HasHeader {
		t.Fatal("expected generated field headers")
	}
}

func TestSniffRejectsDuplicateHeaderNames(t *testing.T) {
	dialect := Sniff([]byte("name,name\nAda,Lovelace\nGrace,Hopper\n"))
	if dialect.HasHeader {
		t.Fatal("did not expect duplicate header names to be promoted")
	}
}
