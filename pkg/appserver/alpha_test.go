package appserver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestAlphaFormatMatrix(t *testing.T) {
	cases := []struct {
		encoding, delimiter, ending, name, quoteMode string
	}{
		{"utf-8", ",", "lf", "\u5f20\u4e09", "minimal"},
		{"utf-8", ",", "cr", "\u5f20\u4e09", "minimal"},
		{"utf-8-bom", "\t", "crlf", "\u5f20\u4e09", "minimal"},
		{"utf-16le-bom", ",", "crlf", "\u5f20\u4e09", "minimal"},
		{"utf-16be-bom", "\t", "cr", "\u5f20\u4e09", "minimal"},
		{"shift-jis", ",", "lf", "\u592a\u90ce", "minimal"},
		{"gbk", "\t", "crlf", "\u5f20\u4e09", "minimal"},
		{"windows-1252", ",", "cr", "caf\u00e9", "minimal"},
		{"utf-8", ",", "lf", "Ada", "always"},
	}
	for _, tc := range cases {
		t.Run(tc.encoding+"_"+tc.ending+"_"+tc.quoteMode, func(t *testing.T) {
			encoding, err := csvcore.ParseEncodingName(tc.encoding)
			if err != nil {
				t.Fatal(err)
			}
			ending, err := csvcore.NormalizeLineEndingName(tc.ending)
			if err != nil {
				t.Fatal(err)
			}
			d := tc.delimiter
			records := [][]string{{"id", "name", "note"}, {"1", tc.name, "left" + d + "right"}, {"2", "Bob", "line\nbreak"}, {"3", "Eve", `say "hello"`}, {"4", "short"}}
			lines := []string{strings.Join(records[0], d), "1" + d + tc.name + d + `"left` + d + `right"`, "2" + d + "Bob" + d + "\"line\nbreak\"", "3" + d + "Eve" + d + `"say ""hello"""`, "4" + d + "short"}
			original, err := csvcore.EncodeFromUTF8([]byte(strings.Join(lines, ending.Sequence)+ending.Sequence), encoding)
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			path := filepath.Join(dir, "format.csv")
			if err := os.WriteFile(path, original, 0o600); err != nil {
				t.Fatal(err)
			}
			handler := New(dir).Handler()
			open := func(path string) map[string]any {
				return postJSON(t, handler, "/api/open", map[string]any{"path": path, "previewRows": 10, "indexRows": -1, "encodingName": tc.encoding, "delimiter": d, "hasHeader": true})
			}
			opened := open(path)
			id := opened["documentId"].(string)
			assertRows := func(want [][]string) {
				t.Helper()
				window := getJSON(t, handler, "/api/window?id="+id+"&start=0&count=10")
				data, _ := json.Marshal(window["rows"])
				var got [][]string
				if err := json.Unmarshal(data, &got); err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("rows = %#v, want %#v", got, want)
				}
			}
			assertRows(records)
			changed := tc.name + " edited"
			postJSON(t, handler, "/api/edit", map[string]any{"documentId": id, "row": 1, "col": 1, "value": changed})
			postJSON(t, handler, "/api/quote-policy", map[string]any{"documentId": id, "quoteChar": "double", "quoteMode": tc.quoteMode})
			saved := postJSON(t, handler, "/api/save", map[string]any{"documentId": id, "backup": true})
			backup, err := os.ReadFile(saved["backupPath"].(string))
			if err != nil || !bytes.Equal(backup, original) {
				t.Fatalf("backup differs from original: %v", err)
			}
			records[1][1] = changed
			checkFile := func(file string) {
				t.Helper()
				payload := open(file)
				data, _ := json.Marshal(payload["document"])
				var doc csvcore.Document
				if err := json.Unmarshal(data, &doc); err != nil {
					t.Fatal(err)
				}
				meta := doc.Metadata
				if meta.Encoding.Name != encoding.Name || meta.Encoding.HasBOM != encoding.HasBOM || meta.LineEnding.Name != ending.Name || meta.Dialect.Delimiter != rune(d[0]) {
					t.Fatalf("format changed: %+v", meta)
				}
				if !reflect.DeepEqual(doc.Preview, records) {
					t.Fatalf("reopened records = %#v, want %#v", doc.Preview, records)
				}
				encoded, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				decoded, err := csvcore.DecodeToUTF8(encoded, encoding)
				if err != nil {
					t.Fatal(err)
				}
				firstLine := strings.SplitN(strings.TrimPrefix(string(decoded), "\ufeff"), ending.Sequence, 2)[0]
				wantHeader := strings.Join(records[0], d)
				if tc.quoteMode == "always" {
					wantHeader = fmt.Sprintf("\"id\"%s\"name\"%s\"note\"", d, d)
				}
				if firstLine != wantHeader {
					t.Fatalf("quote policy header = %q, want %q", firstLine, wantHeader)
				}
			}
			checkFile(path)
			restored := postJSON(t, handler, "/api/restore-backup", map[string]any{"documentId": id, "path": saved["backupPath"]})
			if restored["dirty"] != true {
				t.Fatal("restored backup must remain dirty until saved")
			}
			records[1][1] = tc.name
			assertRows(records)
			postJSON(t, handler, "/api/undo", map[string]any{"documentId": id})
			records[1][1] = changed
			assertRows(records)
			postJSON(t, handler, "/api/redo", map[string]any{"documentId": id})
			records[1][1] = tc.name
			assertRows(records)
			postJSON(t, handler, "/api/undo", map[string]any{"documentId": id})
			records[1][1] = changed
			beforeCopy, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			copyPath := filepath.Join(dir, "copy.csv")
			postJSON(t, handler, "/api/save", map[string]any{"documentId": id, "path": copyPath, "backup": true})
			checkFile(copyPath)
			afterCopy, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(beforeCopy, afterCopy) {
				t.Fatalf("Save As changed the original: %v", err)
			}
		})
	}
}
