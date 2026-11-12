package document

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestManagerEditFindFilterSortSave(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	original := []byte("\xef\xbb\xbfid,name,score\r\n1,Ada,9\r\n2,Linus,7\r\n3,Grace,10\r\n")
	if err := os.WriteFile(path, original, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "Ada Lovelace"); err != nil {
		t.Fatal(err)
	}

	matches, err := manager.Find(session.ID, FindOptions{Query: "lovelace"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 1 || matches[0].Row != 1 || matches[0].Col != 1 {
		t.Fatalf("unexpected matches: %#v", matches)
	}
	if matches[0].Range == nil || matches[0].Range.Start != 4 || matches[0].Range.End != 12 {
		t.Fatalf("match range = %#v, want 4-12", matches[0].Range)
	}
	if len(matches[0].Ranges) != 1 || matches[0].Ranges[0].Start != 4 || matches[0].Ranges[0].End != 12 {
		t.Fatalf("match ranges = %#v, want [4-12]", matches[0].Ranges)
	}
	regexMatches, err := manager.Find(session.ID, FindOptions{Query: `A.+lace`, Regex: true, WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(regexMatches) != 1 {
		t.Fatalf("regex matches = %#v, want one match", regexMatches)
	}
	if regexMatches[0].Range == nil || regexMatches[0].Range.Start != 0 || regexMatches[0].Range.End != 12 {
		t.Fatalf("regex match range = %#v, want 0-12", regexMatches[0].Range)
	}
	if len(regexMatches[0].Ranges) != 1 || regexMatches[0].Ranges[0].Start != 0 || regexMatches[0].Ranges[0].End != 12 {
		t.Fatalf("regex match ranges = %#v, want [0-12]", regexMatches[0].Ranges)
	}
	previewResult, err := manager.Replace(session.ID, ReplaceOptions{
		FindOptions: FindOptions{Query: "Lovelace", CaseSensitive: true},
		Replacement: "Byron",
		All:         true,
		Preview:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !previewResult.Preview || previewResult.Count != 1 {
		t.Fatalf("preview result = %#v, want one preview change", previewResult)
	}
	if got := previewResult.Changes[0].Value; got != "Ada Byron" {
		t.Fatalf("preview replacement = %q, want Ada Byron", got)
	}
	if len(previewResult.Changes[0].Ranges) != 1 || previewResult.Changes[0].Ranges[0].Start != 4 || previewResult.Changes[0].Ranges[0].End != 12 {
		t.Fatalf("preview ranges = %#v, want [4-12]", previewResult.Changes[0].Ranges)
	}
	matches, err = manager.Find(session.ID, FindOptions{Query: "Ada Byron"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("preview mutated document: %#v", matches)
	}
	replaceResult, err := manager.Replace(session.ID, ReplaceOptions{
		FindOptions: FindOptions{Query: "Lovelace", CaseSensitive: true},
		Replacement: "Byron",
		All:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if replaceResult.Count != 1 {
		t.Fatalf("replace count = %d, want 1", replaceResult.Count)
	}
	matches, err = manager.Find(session.ID, FindOptions{Query: "Ada Byron"})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 1 || matches[0].Row != 1 || matches[0].Col != 1 {
		t.Fatalf("unexpected post-replace matches: %#v", matches)
	}

	count, err := manager.FilterContains(session.ID, FilterOptions{Query: "Grace"})
	if err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("filter count = %d, want 1", count)
	}
	window, err := manager.Window(session.ID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 1 || window.Rows[0][1] != "Grace" {
		t.Fatalf("unexpected filtered window: %#v", window)
	}

	count, err = manager.FilterSQL(session.ID, "WHERE score >= 9 AND LOWER(name) LIKE 'ada%'")
	if err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("SQL filter count = %d, want 1", count)
	}
	window, err = manager.Window(session.ID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 1 || window.Rows[0][1] != "Ada Byron" {
		t.Fatalf("unexpected SQL filtered window: %#v", window)
	}

	values, totalDistinct, err := manager.ColumnValues(session.ID, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if totalDistinct != 3 || len(values) != 3 {
		t.Fatalf("column values = %#v total=%d, want three distinct values", values, totalDistinct)
	}
	count, err = manager.FilterValues(session.ID, ValueFilterOptions{Column: 1, Values: []string{"Grace", "Ada Byron"}})
	if err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("value filter count = %d, want 2", count)
	}

	count, err = manager.Sort(session.ID, SortOptions{Column: 2, Descending: true, Numeric: true, HasHeader: true})
	if err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("filtered sort count = %d, want 2", count)
	}
	window, err = manager.Window(session.ID, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 2 || window.Rows[0][1] != "Grace" || window.Rows[1][1] != "Ada Byron" {
		t.Fatalf("filtered sorted window = %#v, want Grace then Ada Byron", window)
	}

	if _, err := manager.ClearView(session.ID); err != nil {
		t.Fatal(err)
	}
	count, err = manager.Sort(session.ID, SortOptions{Column: 2, Descending: true, Numeric: true, HasHeader: true})
	if err != nil {
		t.Fatal(err)
	}
	if count != 3 {
		t.Fatalf("full sort count = %d, want 3", count)
	}
	window, err = manager.Window(session.ID, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 3 || window.Rows[0][1] != "Grace" {
		t.Fatalf("full sorted window = %#v, want Grace first", window)
	}

	result, err := manager.Save(session.ID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if result.BackupPath == "" {
		t.Fatal("expected backup path")
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(saved[:3]) != "\xef\xbb\xbf" {
		t.Fatal("saved file lost UTF-8 BOM")
	}
}

func TestManagerApplyQuoteValueRuleScansFullFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "quote-value-full-file.csv")
	if err := os.WriteFile(path, []byte("id,note\n1,plain\n2,late target\n3,plain\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "quote-value-full-file.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 0})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.ApplyQuoteValueRule(session.ID, QuoteValueRuleOptions{
		Pattern:   "late",
		MatchMode: "contains",
		Action:    "quote",
		Preview:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Matched != 1 || result.ScannedCells != 6 || result.Changed != 0 || result.Dirty {
		t.Fatalf("quote value preview = %+v, want one clean preview match across six body cells", result)
	}
	if csvcore.PreservesQuote(result.Session.Document.Metadata.Dialect, 2, 1) {
		t.Fatalf("preview should not mutate quote rules: %+v", result.Session.Document.Metadata.Dialect)
	}
	result, err = manager.ApplyQuoteValueRule(session.ID, QuoteValueRuleOptions{
		Pattern:   "late",
		MatchMode: "contains",
		Action:    "quote",
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Matched != 1 || result.ScannedCells != 6 || result.Changed != 1 {
		t.Fatalf("quote value result = %+v, want one full-file match across six body cells", result)
	}
	if !csvcore.PreservesQuote(result.Session.Document.Metadata.Dialect, 2, 1) {
		t.Fatalf("late full-file value match was not quoted: %+v", result.Session.Document.Metadata.Dialect)
	}
	if _, err := manager.Save(session.ID, "", false); err != nil {
		t.Fatal(err)
	}
	saved, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(saved, []byte("2,\"late target\"\n")) {
		t.Fatalf("saved file did not quote late full-file value match: %q", saved)
	}
}

func TestManagerFindDetailedReturnsUTF16TextRange(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find-range.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,A😀B\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find-range.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FindDetailed(session.ID, FindOptions{Query: "B", Regex: true, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Matches) != 1 {
		t.Fatalf("find result = %#v, want one match", result)
	}
	if result.Matches[0].Range == nil || result.Matches[0].Range.Start != 3 || result.Matches[0].Range.End != 4 {
		t.Fatalf("UTF-16 range = %#v, want 3-4", result.Matches[0].Range)
	}
}

func TestManagerFindDetailedReturnsMultipleTextRangesPerCell(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find-ranges.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,Ada and Ava\n2,Grace\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find-ranges.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FindDetailed(session.ID, FindOptions{Query: `A(?:da|va)`, Regex: true, CaseSensitive: true, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Matches) != 1 {
		t.Fatalf("find result = %#v, want one matching cell", result)
	}
	got := result.Matches[0].Ranges
	want := []TextRange{{Start: 0, End: 3}, {Start: 8, End: 11}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ranges = %#v, want %#v", got, want)
	}
	if result.Matches[0].Range == nil || *result.Matches[0].Range != want[0] {
		t.Fatalf("first range = %#v, want %#v", result.Matches[0].Range, want[0])
	}
}

func TestManagerReplacePreviewReturnsMatchedRanges(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "replace-ranges.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,Ada and Ava\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "replace-ranges.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.Replace(session.ID, ReplaceOptions{
		FindOptions: FindOptions{Query: `A(?:da|va)`, Regex: true, CaseSensitive: true},
		Replacement: "Lin",
		All:         true,
		Preview:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Preview || result.Count != 1 || len(result.Changes) != 1 {
		t.Fatalf("replace preview = %#v, want one preview change", result)
	}
	if got := result.Changes[0].Value; got != "Lin and Lin" {
		t.Fatalf("preview replacement = %q, want Lin and Lin", got)
	}
	want := []TextRange{{Start: 0, End: 3}, {Start: 8, End: 11}}
	if !reflect.DeepEqual(result.Changes[0].Ranges, want) {
		t.Fatalf("replace ranges = %#v, want %#v", result.Changes[0].Ranges, want)
	}
	if result.Changes[0].Range == nil || *result.Changes[0].Range != want[0] {
		t.Fatalf("first replace range = %#v, want %#v", result.Changes[0].Range, want[0])
	}
}

func TestManagerReplaceRegexCaptureGroups(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "replace-captures.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada Lovelace\n2,Grace Hopper\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "replace-captures.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	options := ReplaceOptions{
		FindOptions: FindOptions{Query: `^([A-Za-z]+) ([A-Za-z]+)$`, Regex: true, CaseSensitive: true},
		Replacement: "$2, $1",
		All:         true,
		Preview:     true,
	}
	preview, err := manager.Replace(session.ID, options)
	if err != nil {
		t.Fatal(err)
	}
	if !preview.Preview || preview.Count != 2 || len(preview.Changes) != 2 {
		t.Fatalf("regex capture preview = %#v, want two preview changes", preview)
	}
	if got := preview.Changes[0].Value; got != "Lovelace, Ada" {
		t.Fatalf("first preview replacement = %q, want Lovelace, Ada", got)
	}
	want := []TextRange{{Start: 0, End: 12}}
	if !reflect.DeepEqual(preview.Changes[0].Ranges, want) {
		t.Fatalf("capture preview ranges = %#v, want %#v", preview.Changes[0].Ranges, want)
	}

	options.Preview = false
	result, err := manager.Replace(session.ID, options)
	if err != nil {
		t.Fatal(err)
	}
	if result.Count != 2 {
		t.Fatalf("regex capture replace count = %d, want 2", result.Count)
	}
	window, err := manager.Window(session.ID, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if window.Rows[1][1] != "Lovelace, Ada" || window.Rows[2][1] != "Hopper, Grace" {
		t.Fatalf("regex capture replacement rows = %#v", window.Rows)
	}
}

func TestManagerColumnValuesNaturalSort(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "values.csv")
	contents := []byte("id,label\n1,item10\n2,item2\n3,item1\n4,\n5,item02\n6,item１２\n7,Item3\n8,item10\n")
	if err := os.WriteFile(path, contents, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "values.csv", csvcore.OpenOptions{PreviewRows: 10, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	values, totalDistinct, err := manager.ColumnValues(session.ID, 1, 20)
	if err != nil {
		t.Fatal(err)
	}
	if totalDistinct != 7 {
		t.Fatalf("totalDistinct = %d, want 7", totalDistinct)
	}
	got := make([]string, 0, len(values))
	counts := make(map[string]int, len(values))
	for _, value := range values {
		got = append(got, value.Value)
		counts[value.Value] = value.Count
	}
	want := []string{"item1", "item2", "item02", "Item3", "item10", "item１２", ""}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("values = %#v, want %#v", got, want)
	}
	if counts["item10"] != 2 {
		t.Fatalf("item10 count = %d, want 2", counts["item10"])
	}
}

func TestManagerValueChecklistStreamsCleanFileOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "value-filter-stream.csv")
	contents := []byte("id,region\n1,APAC\n2,EU\n3,\n4,APAC\n")
	if err := os.WriteFile(path, contents, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "value-filter-stream.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 0})
	if err != nil {
		t.Fatal(err)
	}
	values, err := manager.ColumnValuesContext(context.Background(), session.ID, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !values.Streamed || values.TotalDistinct != 3 {
		t.Fatalf("column values result = %#v, want streamed three distinct values", values)
	}
	if len(values.Values) != 3 || values.Values[0].Value != "APAC" || values.Values[0].Count != 2 || !values.Values[2].Blank {
		t.Fatalf("column values = %#v, want APAC count first and blank last", values.Values)
	}

	filtered, err := manager.FilterValuesDetailedContext(context.Background(), session.ID, ValueFilterOptions{Column: 1, Values: []string{"APAC", ""}})
	if err != nil {
		t.Fatal(err)
	}
	if !filtered.Streamed || filtered.TotalRows != 3 {
		t.Fatalf("value filter result = %#v, want streamed APAC plus blank rows", filtered)
	}
	window, err := manager.Window(session.ID, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(window.Rows) != 3 || window.Rows[0][1] != "APAC" || window.Rows[1][1] != "" || window.Rows[2][0] != "4" {
		t.Fatalf("streamed value-filter window = %#v", window.Rows)
	}

	if err := manager.Edit(session.ID, 2, 1, "LATAM"); err != nil {
		t.Fatal(err)
	}
	editedValues, err := manager.ColumnValuesContext(context.Background(), session.ID, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if editedValues.Streamed {
		t.Fatalf("edited column values streamed = true, want materialized fallback")
	}
	editedFilter, err := manager.FilterValuesDetailedContext(context.Background(), session.ID, ValueFilterOptions{Column: 1, Values: []string{"LATAM"}})
	if err != nil {
		t.Fatal(err)
	}
	if editedFilter.Streamed || editedFilter.TotalRows != 1 {
		t.Fatalf("edited value filter result = %#v, want materialized edited match", editedFilter)
	}
}

func TestManagerValueFilterExactIncludeExcludeParity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "exact-values.csv")
	data := "id,value,note\n1,001,x\n2,1,x\n3,,x\n4,A,x\n5,a,x\n6, A ,x\n7\n"
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	header := true
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	for _, dirty := range []bool{false, true} {
		if dirty {
			if err := manager.Edit(session.ID, 1, 2, "edited"); err != nil {
				t.Fatal(err)
			}
		}
		for _, sample := range []struct {
			values         []string
			blank, exclude bool
			want           []string
		}{
			{[]string{"001"}, false, false, []string{"1"}},
			{[]string{"001"}, false, true, []string{"2", "3", "4", "5", "6", "7"}},
			{[]string{"A"}, false, false, []string{"4"}},
			{[]string{" A "}, false, false, []string{"6"}},
			{nil, true, false, []string{"3", "7"}},
			{[]string{"", "001"}, false, true, []string{"2", "4", "5", "6"}},
			{nil, false, false, []string{}},
			{nil, false, true, []string{"1", "2", "3", "4", "5", "6", "7"}},
		} {
			result, err := manager.FilterValuesDetailedContext(context.Background(), session.ID, ValueFilterOptions{
				Column: 1, Values: sample.values, IncludeBlank: sample.blank, ExcludeValues: sample.exclude})
			if err != nil || result.Streamed == dirty || result.TotalRows != len(sample.want) {
				t.Fatal(dirty, sample, result, err)
			}
			window, err := manager.Window(session.ID, 0, 20)
			if err != nil || len(window.Rows) != len(sample.want) {
				t.Fatal(window, err)
			}
			for i, record := range window.Rows {
				if record[0] != sample.want[i] {
					t.Fatal("value filter changed exact membership/order", sample, window.Rows)
				}
			}
		}
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != data {
		t.Fatal("queries changed the original source", err)
	}
}

func TestManagerSetHeaderModeUpdatesStructureWithoutDirtying(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "header.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Grace\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "header.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if !session.Document.Metadata.Dialect.HasHeader {
		t.Fatal("expected sniffed header")
	}

	result, err := manager.SetHeaderMode(session.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if result.Dirty {
		t.Fatal("header mode should not dirty file contents")
	}
	if result.Session.Document.Metadata.Dialect.HasHeader {
		t.Fatal("header mode was not disabled")
	}
	if result.TotalRows != 3 {
		t.Fatalf("raw total rows = %d, want 3", result.TotalRows)
	}
	window, err := manager.Window(session.ID, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 3 || strings.Join(window.Rows[0], ",") != "id,name" {
		t.Fatalf("window after no-header = %#v", window)
	}

	result, err = manager.SetHeaderMode(session.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Session.Document.Metadata.Dialect.HasHeader {
		t.Fatal("header mode was not re-enabled")
	}
	window, err = manager.Window(session.ID, 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(window.Rows[0], ",") != "1,Ada" {
		t.Fatalf("window after header restore = %#v", window)
	}
}

func TestManagerOpenEditAndSaveXLSX(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "workbook.xlsx")
	data, err := xlsx.EncodeWorkbook([][]string{
		{"id", "name", "score"},
		{"1", "Ada", "9"},
		{"2", "Grace", "10"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	legacyTempPath := path + ".tmp"
	if err := os.WriteFile(legacyTempPath, []byte("sentinel"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "workbook.xlsx", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if session.Document.Metadata.Path != path {
		t.Fatalf("metadata path = %q, want %q", session.Document.Metadata.Path, path)
	}
	if session.WorkingPath == path || filepath.Ext(session.WorkingPath) != ".csv" {
		t.Fatalf("xlsx should open through a csv working copy, got %q", session.WorkingPath)
	}
	if got := strings.Join(session.Document.Preview[1], ","); got != "1,Ada,9" {
		t.Fatalf("preview row = %q", got)
	}

	if err := manager.Edit(session.ID, 1, 1, "Ada Lovelace"); err != nil {
		t.Fatal(err)
	}
	result, err := manager.Save(session.ID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if result.Path != path || result.BackupPath == "" || result.SizeBytes == 0 {
		t.Fatalf("save result = %#v", result)
	}
	if filepath.Ext(result.BackupPath) != ".bak" {
		t.Fatalf("backup path = %q", result.BackupPath)
	}
	records, err := xlsx.DecodeFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := records[1][1]; got != "Ada Lovelace" {
		t.Fatalf("saved xlsx cell = %q, want Ada Lovelace", got)
	}
	legacyTemp, err := os.ReadFile(legacyTempPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(legacyTemp) != "sentinel" {
		t.Fatalf("legacy xlsx temp file was overwritten: %q", legacyTemp)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("saved xlsx mode = %#o, want 0600", got)
	}
}

func TestManagerWorkbookRegionSurvivesSaveAndRestore(t *testing.T) {
	path := filepath.Join(t.TempDir(), "region.xlsx")
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "Summary", Records: [][]string{{"id", "value"}, {"0", "untouched"}}},
		{Name: "Data", Records: [][]string{{"id", "value"}, {"1", "original"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	defer manager.CloseAll()
	session, err := manager.OpenPath(path, SourceFile, "region.xlsx", csvcore.OpenOptions{SheetName: "Data", NumberFormatRegion: "ja-jp"})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "edited"); err != nil {
		t.Fatal(err)
	}
	saved, err := manager.Save(session.ID, "", true)
	if err != nil {
		t.Fatal(err)
	}
	check := func(want string) {
		t.Helper()
		current, ok := manager.Snapshot(session.ID)
		if !ok || current.Document.Metadata.Workbook == nil || current.Document.Metadata.Workbook.NumberFormatRegion != "ja-jp" ||
			current.Document.Metadata.Workbook.SelectedSheetName != "Data" || current.Document.Metadata.Path != path {
			t.Fatal(current)
		}
		window, err := manager.Window(session.ID, 1, 1)
		if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != want {
			t.Fatal(window, err)
		}
	}
	check("edited")
	if _, err := manager.RestoreBackup(session.ID, saved.BackupPath); err != nil {
		t.Fatal(err)
	}
	check("original")
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	check("edited")
	if _, err := manager.Redo(session.ID); err != nil {
		t.Fatal(err)
	}
	check("original")
	if _, err := manager.Save(session.ID, "", false); err != nil {
		t.Fatal(err)
	}
	check("original")
	summary, _, _, err := xlsx.DecodeFileWithOptions(path, xlsx.DecodeOptions{SheetName: "Summary"})
	if err != nil || !reflect.DeepEqual(summary, [][]string{{"id", "value"}, {"0", "untouched"}}) {
		t.Fatal(summary, err)
	}
}

func TestManagerOpenSelectedXLSXSheetAndPreserveWorkbook(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "multi-sheet.xlsx")
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "Summary", Records: [][]string{{"kind", "value"}, {"rows", "2"}}},
		{Name: "Data", Records: [][]string{{"id", "name"}, {"1", "Ada"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "multi-sheet.xlsx", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1, SheetName: "Data"})
	if err != nil {
		t.Fatal(err)
	}
	workbook := session.Document.Metadata.Workbook
	if workbook == nil || workbook.SelectedSheetName != "Data" || workbook.SelectedSheetIndex != 2 || len(workbook.Sheets) != 2 {
		t.Fatalf("workbook metadata = %#v", workbook)
	}
	if got := strings.Join(session.Document.Preview[1], ","); got != "1,Ada" {
		t.Fatalf("preview row = %q", got)
	}
	if err := manager.Edit(session.ID, 1, 1, "Grace"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Save(session.ID, "", false); err != nil {
		t.Fatal(err)
	}
	summary, _, _, err := xlsx.DecodeFileWithOptions(path, xlsx.DecodeOptions{SheetName: "Summary"})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(summary[1], ","); got != "rows,2" {
		t.Fatalf("summary sheet changed: %#v", summary)
	}
	records, _, _, err := xlsx.DecodeFileWithOptions(path, xlsx.DecodeOptions{SheetName: "Data"})
	if err != nil {
		t.Fatal(err)
	}
	if got := records[1][1]; got != "Grace" {
		t.Fatalf("saved selected sheet cell = %q, want Grace", got)
	}
}

func TestManagerSaveAsSelectedXLSXSheetPreservesWorkbook(t *testing.T) {
	dir := t.TempDir()
	sourcePath := filepath.Join(dir, "source.xlsx")
	copyPath := filepath.Join(dir, "copy.xlsx")
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "Summary", Records: [][]string{{"kind", "value"}, {"rows", "2"}}},
		{Name: "Data", Records: [][]string{{"id", "name"}, {"1", "Ada"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourcePath, data, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(sourcePath, SourceFile, "source.xlsx", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1, SheetName: "Data"})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "Grace"); err != nil {
		t.Fatal(err)
	}
	result, err := manager.Save(session.ID, copyPath, true)
	if err != nil {
		t.Fatal(err)
	}
	if result.Path != copyPath || result.BackupPath != "" || result.SizeBytes == 0 {
		t.Fatalf("save as result = %#v", result)
	}

	copySummary, _, _, err := xlsx.DecodeFileWithOptions(copyPath, xlsx.DecodeOptions{SheetName: "Summary"})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(copySummary[1], ","); got != "rows,2" {
		t.Fatalf("copy summary sheet changed: %#v", copySummary)
	}
	copyData, _, _, err := xlsx.DecodeFileWithOptions(copyPath, xlsx.DecodeOptions{SheetName: "Data"})
	if err != nil {
		t.Fatal(err)
	}
	if got := copyData[1][1]; got != "Grace" {
		t.Fatalf("copy data sheet cell = %q, want Grace", got)
	}
	sourceData, _, _, err := xlsx.DecodeFileWithOptions(sourcePath, xlsx.DecodeOptions{SheetName: "Data"})
	if err != nil {
		t.Fatal(err)
	}
	if got := sourceData[1][1]; got != "Ada" {
		t.Fatalf("source data sheet changed: %#v", sourceData)
	}
}

func TestManagerExportViewRespectsFiltersSortsAndColumns(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "export.csv")
	if err := os.WriteFile(path, []byte("id,name,score\n1,Ada,9\n2,Linus,7\n3,Grace,10\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "export.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 2, 1, "Linux"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.FilterValues(session.ID, ValueFilterOptions{Column: 1, Values: []string{"Ada", "Grace"}}); err != nil {
		t.Fatal(err)
	}
	filtered, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{0, 2}})
	if err != nil {
		t.Fatal(err)
	}
	if filtered.Rows != 2 || filtered.Columns != 2 {
		t.Fatalf("filtered export counts = rows %d cols %d, want 2/2", filtered.Rows, filtered.Columns)
	}
	if string(filtered.Data) != "id,score\n1,9\n3,10\n" {
		t.Fatalf("filtered export = %q", string(filtered.Data))
	}
	full, err := manager.ExportView(session.ID, ExportViewOptions{FullDocument: true})
	if err != nil {
		t.Fatal(err)
	}
	if full.Rows != 3 || full.Columns != 3 {
		t.Fatalf("full export counts = rows %d cols %d, want 3/3", full.Rows, full.Columns)
	}
	if string(full.Data) != "id,name,score\n1,Ada,9\n2,Linux,7\n3,Grace,10\n" {
		t.Fatalf("full export = %q", string(full.Data))
	}
	if _, err := manager.FilterValues(session.ID, ValueFilterOptions{Column: 1, Values: []string{"Nobody"}}); err != nil {
		t.Fatal(err)
	}
	emptyWindow, err := manager.Window(session.ID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if emptyWindow.TotalRows != 0 || len(emptyWindow.Rows) != 0 {
		t.Fatalf("empty filtered window = %#v, want zero rows", emptyWindow)
	}
	empty, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{0, 1}})
	if err != nil {
		t.Fatal(err)
	}
	if empty.Rows != 0 || string(empty.Data) != "id,name\n" {
		t.Fatalf("empty export rows=%d data=%q, want header only", empty.Rows, string(empty.Data))
	}

	if _, err := manager.ClearView(session.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Sort(session.ID, SortOptions{Column: 2, Descending: true, Numeric: true, HasHeader: true}); err != nil {
		t.Fatal(err)
	}
	sorted, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{1}})
	if err != nil {
		t.Fatal(err)
	}
	if string(sorted.Data) != "name\nGrace\nAda\nLinux\n" {
		t.Fatalf("sorted export = %q", string(sorted.Data))
	}
	if sorted.Filename != "export.view.csv" {
		t.Fatalf("export filename = %q, want export.view.csv", sorted.Filename)
	}
	includeHeaders := false
	rowSlice, err := manager.ExportView(session.ID, ExportViewOptions{
		Columns:        []int{1, 2},
		Rows:           []int{1},
		Format:         "tsv",
		IncludeHeaders: &includeHeaders,
	})
	if err != nil {
		t.Fatal(err)
	}
	if rowSlice.Filename != "export.view.tsv" {
		t.Fatalf("row slice filename = %q, want export.view.tsv", rowSlice.Filename)
	}
	if rowSlice.ContentType != "text/tab-separated-values; charset=utf-8" {
		t.Fatalf("row slice content type = %q", rowSlice.ContentType)
	}
	if rowSlice.Rows != 1 || rowSlice.Columns != 2 || string(rowSlice.Data) != "Ada\t9\n" {
		t.Fatalf("row slice rows=%d cols=%d data=%q", rowSlice.Rows, rowSlice.Columns, string(rowSlice.Data))
	}
	markdownExport, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{0, 1}, Format: "markdown"})
	if err != nil {
		t.Fatal(err)
	}
	if markdownExport.Filename != "export.view.md" {
		t.Fatalf("markdown filename = %q, want export.view.md", markdownExport.Filename)
	}
	if markdownExport.ContentType != "text/markdown; charset=utf-8" {
		t.Fatalf("markdown content type = %q", markdownExport.ContentType)
	}
	wantMarkdown := "| id | name |\n| --- | --- |\n| 3 | Grace |\n| 1 | Ada |\n| 2 | Linux |"
	if string(markdownExport.Data) != wantMarkdown {
		t.Fatalf("markdown export = %q", string(markdownExport.Data))
	}
	rawExport, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{0, 1}, Format: "raw"})
	if err != nil {
		t.Fatal(err)
	}
	if rawExport.Filename != "export.view.txt" {
		t.Fatalf("raw filename = %q, want export.view.txt", rawExport.Filename)
	}
	if rawExport.ContentType != "text/plain; charset=utf-8" {
		t.Fatalf("raw content type = %q", rawExport.ContentType)
	}
	if string(rawExport.Data) != "id\tname\n3\tGrace\n1\tAda\n2\tLinux" {
		t.Fatalf("raw export = %q", string(rawExport.Data))
	}
	xlsxExport, err := manager.ExportView(session.ID, ExportViewOptions{Columns: []int{1}, Format: "xlsx"})
	if err != nil {
		t.Fatal(err)
	}
	if xlsxExport.Filename != "export.view.xlsx" {
		t.Fatalf("xlsx filename = %q, want export.view.xlsx", xlsxExport.Filename)
	}
	if xlsxExport.ContentType != "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" {
		t.Fatalf("xlsx content type = %q", xlsxExport.ContentType)
	}
	reader, err := zip.NewReader(bytes.NewReader(xlsxExport.Data), int64(len(xlsxExport.Data)))
	if err != nil {
		t.Fatal(err)
	}
	var sheet string
	for _, file := range reader.File {
		if file.Name != "xl/worksheets/sheet1.xml" {
			continue
		}
		handle, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(handle)
		_ = handle.Close()
		if err != nil {
			t.Fatal(err)
		}
		sheet = string(data)
	}
	if !strings.Contains(sheet, `<t xml:space="preserve">Grace</t>`) || !strings.Contains(sheet, `<t xml:space="preserve">Linux</t>`) {
		t.Fatalf("xlsx sheet missing exported values: %s", sheet)
	}
}

func TestManagerExportFullDocumentUsesDirtyEditBase(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "conflict.csv")
	if err := os.WriteFile(path, []byte("id,name,score\n1,Ada,9\n2,Linus,7\n3,Grace,10\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "conflict.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 2, 1, "LOCAL"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("id,name,score\n1,DISK,9\n2,Disk,7\n4,Nia,11\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	window, err := manager.Window(session.ID, 0, 4)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(window.Rows[1], ","); got != "1,Ada,9" {
		t.Fatalf("dirty window first data row = %q, want original base", got)
	}
	if got := strings.Join(window.Rows[2], ","); got != "2,LOCAL,7" {
		t.Fatalf("dirty window edited row = %q, want local edit over original base", got)
	}

	full, err := manager.ExportView(session.ID, ExportViewOptions{FullDocument: true})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(full.Data); got != "id,name,score\n1,Ada,9\n2,LOCAL,7\n3,Grace,10\n" {
		t.Fatalf("full dirty export = %q", got)
	}

	copyPath := filepath.Join(dir, "local-copy.csv")
	if _, err := manager.Save(session.ID, copyPath, false); err != nil {
		t.Fatal(err)
	}
	saved, err := os.ReadFile(copyPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(saved); got != "id,name,score\n1,Ada,9\n2,LOCAL,7\n3,Grace,10\n" {
		t.Fatalf("save as dirty local copy = %q", got)
	}
}

func TestManagerSortMultipleColumns(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "multi-sort.csv")
	if err := os.WriteFile(path, []byte("id,group,score\n1,A,2\n2,B,1\n3,A,1\n4,B,2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "multi-sort.csv", csvcore.OpenOptions{PreviewRows: 5, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	count, err := manager.Sort(session.ID, SortOptions{
		HasHeader: true,
		Keys: []SortKey{
			{Column: 1},
			{Column: 2, Descending: true, Numeric: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if count != 4 {
		t.Fatalf("sort count = %d, want 4", count)
	}

	window, err := manager.Window(session.ID, 0, 4)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, row := range window.Rows {
		got = append(got, row[0])
	}
	want := []string{"1", "3", "4", "2"}
	if len(got) != len(want) {
		t.Fatalf("sorted ids = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("sorted ids = %#v, want %#v", got, want)
		}
	}
}

func TestManagerSortDefaultsToStableOrder(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "stable-sort.csv")
	if err := os.WriteFile(path, []byte("id,group\n1,A\n2,B\n3,A\n4,B\n5,A\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "stable-sort.csv", csvcore.OpenOptions{PreviewRows: 6, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Sort(session.ID, SortOptions{Column: 1, HasHeader: true}); err != nil {
		t.Fatal(err)
	}

	window, err := manager.Window(session.ID, 0, 5)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, row := range window.Rows {
		got = append(got, row[0])
	}
	want := []string{"1", "3", "5", "2", "4"}
	if len(got) != len(want) {
		t.Fatalf("stable sorted ids = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("stable sorted ids = %#v, want %#v", got, want)
		}
	}
}

func TestManagerSmartSortModes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "smart-sort.csv")
	if err := os.WriteFile(path, []byte("id,date,label,amount\n1,2026-05-02,aa,１０\n2,2025-01-01,bbbb,2\n3,2026-04-01,c,９\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "smart-sort.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := manager.Sort(session.ID, SortOptions{Column: 3, Mode: SortAuto, HasHeader: true}); err != nil {
		t.Fatal(err)
	}
	assertSortedIDs(t, manager, session.ID, []string{"2", "3", "1"})

	if _, err := manager.Sort(session.ID, SortOptions{Column: 1, Mode: SortDate, HasHeader: true}); err != nil {
		t.Fatal(err)
	}
	assertSortedIDs(t, manager, session.ID, []string{"2", "3", "1"})

	if _, err := manager.Sort(session.ID, SortOptions{Column: 2, Descending: true, Mode: SortLength, HasHeader: true}); err != nil {
		t.Fatal(err)
	}
	assertSortedIDs(t, manager, session.ID, []string{"2", "1", "3"})
}

func assertSortedIDs(t *testing.T, manager *Manager, sessionID string, want []string) {
	t.Helper()
	window, err := manager.Window(sessionID, 0, len(want))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, row := range window.Rows {
		got = append(got, row[0])
	}
	if len(got) != len(want) {
		t.Fatalf("sorted ids = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("sorted ids = %#v, want %#v", got, want)
		}
	}
}

func TestManagerFindDetailedCountsBeyondLimit(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,ada\n3,Ada Byron\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FindDetailed(session.ID, FindOptions{Query: "ada", Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 3 || len(result.Matches) != 1 || !result.Truncated {
		t.Fatalf("find result = %#v, want total 3, one stored match, truncated", result)
	}
	next, err := manager.FindDetailed(session.ID, FindOptions{Query: "ada", Limit: 1, Offset: 1})
	if err != nil {
		t.Fatal(err)
	}
	if next.Total != 3 || next.Offset != 1 || len(next.Matches) != 1 || next.Matches[0].Row != 2 || !next.Truncated {
		t.Fatalf("offset find result = %#v, want second match with total 3", next)
	}
	last, err := manager.FindDetailed(session.ID, FindOptions{Query: "ada", Limit: 2, Offset: 2})
	if err != nil {
		t.Fatal(err)
	}
	if last.Total != 3 || last.Offset != 2 || len(last.Matches) != 1 || last.Matches[0].Row != 3 || last.Truncated {
		t.Fatalf("last offset find result = %#v, want final match without truncation", last)
	}
}

func TestManagerFindDetailedStreamsCleanFileOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find-stream.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Grace\n3,Ada\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find-stream.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 0})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FindDetailed(session.ID, FindOptions{Query: "Ada", Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Streamed || result.Total != 2 || len(result.Matches) != 1 || !result.Truncated {
		t.Fatalf("streamed find result = %#v, want streamed total 2 with one visible match", result)
	}

	if err := manager.Edit(session.ID, 1, 1, "Adele"); err != nil {
		t.Fatal(err)
	}
	edited, err := manager.FindDetailed(session.ID, FindOptions{Query: "Adele", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if edited.Streamed || edited.Total != 1 || edited.Matches[0].Value != "Adele" {
		t.Fatalf("edited find result = %#v, want materialized edited match", edited)
	}
}

func TestManagerFindDetailedContextCancelsDuringScan(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find-cancel.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Grace\n3,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find-cancel.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	ctx := &cancelAfterErrContext{cancelAt: 4}
	_, err = manager.FindDetailedContext(ctx, session.ID, FindOptions{Query: "a", Limit: 10})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("find error = %v, want context canceled", err)
	}
}

func TestManagerFindAndReplaceSelectionScope(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "find-selection.csv")
	if err := os.WriteFile(path, []byte("id,a,b\n1,Ada,Ada\n2,Ada,Ada\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "find-selection.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	matches, err := manager.Find(session.ID, FindOptions{
		Query: "Ada",
		Cells: []Cell{{Row: 1, Col: 1}, {Row: 2, Col: 1}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 2 {
		t.Fatalf("selection matches = %#v, want 2", matches)
	}
	for _, match := range matches {
		if match.Col != 1 {
			t.Fatalf("selection match outside column 1: %#v", matches)
		}
	}

	result, err := manager.Replace(session.ID, ReplaceOptions{
		FindOptions: FindOptions{
			Query: "Ada",
			Cells: []Cell{{Row: 1, Col: 2}},
		},
		Replacement: "Grace",
		All:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Count != 1 {
		t.Fatalf("replace count = %d, want 1", result.Count)
	}
	window, err := manager.Window(session.ID, 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	if window.Rows[0][1] != "Ada" || window.Rows[0][2] != "Grace" || window.Rows[1][2] != "Ada" {
		t.Fatalf("unexpected scoped replace window: %#v", window.Rows)
	}
}

func TestManagerFilterContainsStreamsCleanFileOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "filter-stream.csv")
	if err := os.WriteFile(path, []byte("id,region\n1,APAC\n2,EU\n3,APAC\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "filter-stream.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 0})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FilterContainsDetailedContext(context.Background(), session.ID, FilterOptions{Query: "APAC"})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Streamed || result.TotalRows != 2 {
		t.Fatalf("streamed filter result = %#v, want streamed two-row match", result)
	}
	window, err := manager.Window(session.ID, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(window.Rows) != 2 || window.Rows[0][1] != "APAC" || window.Rows[1][0] != "3" {
		t.Fatalf("streamed filter window = %#v", window.Rows)
	}

	if err := manager.Edit(session.ID, 1, 1, "LATAM"); err != nil {
		t.Fatal(err)
	}
	edited, err := manager.FilterContainsDetailedContext(context.Background(), session.ID, FilterOptions{Query: "LATAM"})
	if err != nil {
		t.Fatal(err)
	}
	if edited.Streamed || edited.TotalRows != 1 {
		t.Fatalf("edited filter result = %#v, want materialized edited match", edited)
	}
}

func TestManagerFilterSQLStreamsCleanFileOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sql-filter-stream.csv")
	if err := os.WriteFile(path, []byte("id,region,score\n1,APAC,8\n2,EU,9\n3,APAC,10\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sql-filter-stream.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 0})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.FilterSQLDetailedContext(context.Background(), session.ID, "WHERE region = 'APAC' AND CAST(score AS number) >= 9")
	if err != nil {
		t.Fatal(err)
	}
	if !result.Streamed || result.TotalRows != 1 {
		t.Fatalf("streamed SQL filter result = %#v, want one streamed match", result)
	}
	window, err := manager.Window(session.ID, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(window.Rows) != 1 || window.Rows[0][0] != "3" || window.Rows[0][1] != "APAC" {
		t.Fatalf("streamed SQL filter window = %#v", window.Rows)
	}

	if err := manager.Edit(session.ID, 2, 1, "LATAM"); err != nil {
		t.Fatal(err)
	}
	edited, err := manager.FilterSQLDetailedContext(context.Background(), session.ID, "WHERE region = 'LATAM'")
	if err != nil {
		t.Fatal(err)
	}
	if edited.Streamed || edited.TotalRows != 1 {
		t.Fatalf("edited SQL filter result = %#v, want materialized edited match", edited)
	}
}

type cancelAfterErrContext struct {
	context.Context
	calls    int
	cancelAt int
}

func (ctx *cancelAfterErrContext) Deadline() (time.Time, bool) {
	return time.Time{}, false
}

func (ctx *cancelAfterErrContext) Done() <-chan struct{} {
	return nil
}

func (ctx *cancelAfterErrContext) Err() error {
	ctx.calls++
	if ctx.calls >= ctx.cancelAt {
		return context.Canceled
	}
	return nil
}

func (ctx *cancelAfterErrContext) Value(key any) any {
	return nil
}

func TestManagerStructuralMutationsUndoRedo(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	original := []byte("id,name\n1,Ada\n2,Linus\n")
	if err := os.WriteFile(path, original, 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := manager.InsertRow(session.ID, 2); err != nil {
		t.Fatal(err)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 || records[2][0] != "" || records[3][1] != "Linus" {
		t.Fatalf("records after insert row = %#v", records)
	}
	onDisk, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(onDisk) != string(original) {
		t.Fatalf("structural edit modified original before save: %q", onDisk)
	}

	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 3 || records[2][1] != "Linus" {
		t.Fatalf("records after undo insert row = %#v", records)
	}
	if _, err := manager.Redo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 || records[2][0] != "" {
		t.Fatalf("records after redo insert row = %#v", records)
	}

	if _, err := manager.InsertColumn(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records[0]) != 3 || records[0][1] != "" || records[0][2] != "name" {
		t.Fatalf("records after insert column = %#v", records)
	}
	if _, err := manager.DeleteColumn(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records[0]) != 2 || records[0][1] != "name" {
		t.Fatalf("records after delete column = %#v", records)
	}
}

func TestManagerMoveRowsAndColumnsUndo(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "move.csv")
	if err := os.WriteFile(path, []byte("id,name,score\n1,Ada,10\n2,Linus,20\n3,Grace,30\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "move.csv", csvcore.OpenOptions{PreviewRows: 5, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.MoveRow(session.ID, 2, -1)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("move row changed = %d, want 1", result.Changed)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Linus" || records[2][1] != "Ada" {
		t.Fatalf("records after move row = %#v", records)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[2][1] != "Linus" {
		t.Fatalf("records after undo move row = %#v", records)
	}

	result, err = manager.MoveColumn(session.ID, 2, -1)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("move column changed = %d, want 1", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !recordsEqual(records, [][]string{
		{"id", "score", "name"},
		{"1", "10", "Ada"},
		{"2", "20", "Linus"},
		{"3", "30", "Grace"},
	}) {
		t.Fatalf("records after move column = %#v", records)
	}
}

func TestManagerMoveBoundariesAreNoops(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "move-noop.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "move-noop.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.MoveRow(session.ID, 1, -1)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 0 || result.Dirty {
		t.Fatalf("top data row move result = %#v, want clean no-op", result)
	}
	result, err = manager.MoveColumn(session.ID, 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 0 || result.Dirty {
		t.Fatalf("first column move result = %#v, want clean no-op", result)
	}
}

func TestManagerHideRowAndClearView(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "hide.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n3,Grace\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "hide.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.HideRow(session.ID, 2)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 || result.TotalRows != 2 || result.Dirty {
		t.Fatalf("hide result = %#v, want one clean hidden row", result)
	}
	window, err := manager.Window(session.ID, 0, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(window.Rows) != 2 || window.Rows[0][1] != "Ada" || window.Rows[1][1] != "Grace" {
		t.Fatalf("window after hide row = %#v", window.Rows)
	}
	count, err := manager.ClearView(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if count != 4 {
		t.Fatalf("clear view count = %d, want 4 source records", count)
	}
	window, err = manager.Window(session.ID, 0, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(window.Rows) != 4 || window.Rows[2][1] != "Linus" {
		t.Fatalf("window after clear hide = %#v", window.Rows)
	}
}

func TestManagerTransposeUndoAndLimit(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Transpose(session.ID, 5); err == nil {
		t.Fatal("transpose over limit succeeded")
	}
	result, err := manager.Transpose(session.ID, 100)
	if err != nil {
		t.Fatal(err)
	}
	if result.TotalRows != 2 {
		t.Fatalf("transpose totalRows = %d, want 2", result.TotalRows)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"id", "1", "2"}, {"name", "Ada", "Linus"}}
	if !recordsEqual(records, want) {
		t.Fatalf("transposed records = %#v, want %#v", records, want)
	}
	if result.Session.Document.Metadata.Dialect.HasHeader {
		t.Fatal("transpose should clear header-row interpretation")
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !recordsEqual(records, [][]string{{"id", "name"}, {"1", "Ada"}, {"2", "Linus"}}) {
		t.Fatalf("records after undo transpose = %#v", records)
	}
}

func TestManagerDeduplicateRowsAndUndo(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "dupes.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n1,Ada\n2,Linus\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "dupes.csv", csvcore.OpenOptions{PreviewRows: 5, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.DeduplicateRows(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 || result.TotalRows != 3 {
		t.Fatalf("dedupe result = %#v, want 2 removed and 3 rows", result)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !recordsEqual(records, [][]string{{"id", "name"}, {"1", "Ada"}, {"2", "Linus"}}) {
		t.Fatalf("deduped records = %#v", records)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 5 {
		t.Fatalf("records after undo dedupe = %#v", records)
	}
}

func TestDeduplicateRowsKeepsDistinctRaggedKeys(t *testing.T) {
	records := [][]string{
		{"value"},
		{"a\x00b"},
		{"a", "b"},
	}
	deduped, removed := deduplicateRecords(records, true)
	if removed != 0 || len(deduped) != len(records) {
		t.Fatalf("deduped = %#v, removed = %d", deduped, removed)
	}
}

func TestManagerDeduplicateColumnsAndUndo(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "dupe-cols.csv")
	content := "id,name,name,score,score\n1,Ada,Ada,10,10\n2,Linus,Linus,20,20\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "dupe-cols.csv", csvcore.OpenOptions{PreviewRows: 5, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.DeduplicateColumns(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 || result.TotalRows != 3 {
		t.Fatalf("dedupe columns result = %#v, want 2 removed and 3 rows", result)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	expected := [][]string{
		{"id", "name", "score"},
		{"1", "Ada", "10"},
		{"2", "Linus", "20"},
	}
	if !recordsEqual(records, expected) {
		t.Fatalf("deduped column records = %#v", records)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records[0]) != 5 {
		t.Fatalf("records after undo column dedupe = %#v", records)
	}
}

func TestDeduplicateColumnsKeepsDistinctHeaders(t *testing.T) {
	records := [][]string{
		{"name", "name_copy"},
		{"Ada", "Ada"},
		{"Linus", "Linus"},
	}
	deduped, removed := deduplicateColumns(records)
	if removed != 0 || !recordsEqual(deduped, records) {
		t.Fatalf("deduped = %#v, removed = %d", deduped, removed)
	}
}

func TestManagerTextTransforms(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "text.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,  Ada \n2,Linus\n3,Customer ID\n4,HTTP response_code\n5,quarter 2026 Q1\n6,ABC 123 ｶﾀｶﾅ\n7,ＡＢＣ　１２３　カタカナ\n8,Cafe\u0301\n9,Café\n10,ﬃ ①\n11,ﬃ ①\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "text.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformCells(session.ID, []Cell{{Row: 1, Col: 1}, {Row: 2, Col: 1}}, TransformTrim)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("trim changed = %d, want 1", result.Changed)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 1, Col: 1}, {Row: 2, Col: 1}}, TransformUpper)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("upper changed = %d, want 2", result.Changed)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "ADA" || records[2][1] != "LINUS" {
		t.Fatalf("transformed records = %#v", records)
	}

	result, err = manager.TransformCells(session.ID, []Cell{{Row: 3, Col: 1}, {Row: 4, Col: 1}, {Row: 5, Col: 1}}, TransformSnake)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 3 {
		t.Fatalf("snake changed = %d, want 3", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[3][1] != "customer_id" || records[4][1] != "http_response_code" || records[5][1] != "quarter_2026_q_1" {
		t.Fatalf("snake records = %#v", records)
	}

	cases := []struct {
		mode TextTransformMode
		want string
	}{
		{TransformKebab, "customer-id"},
		{TransformCamel, "customerId"},
		{TransformPascal, "CustomerId"},
		{TransformTitle, "Customer Id"},
	}
	for _, tc := range cases {
		session, err := manager.OpenPath(path, SourceFile, "text.csv", csvcore.OpenOptions{PreviewRows: 6, IndexRows: -1})
		if err != nil {
			t.Fatal(err)
		}
		_, err = manager.TransformCells(session.ID, []Cell{{Row: 3, Col: 1}}, tc.mode)
		if err != nil {
			t.Fatal(err)
		}
		_, records, err = manager.Records(session.ID)
		if err != nil {
			t.Fatal(err)
		}
		if records[3][1] != tc.want {
			t.Fatalf("%s record = %q, want %q", tc.mode, records[3][1], tc.want)
		}
	}

	session, err = manager.OpenPath(path, SourceFile, "text.csv", csvcore.OpenOptions{PreviewRows: 8, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 6, Col: 1}}, TransformWide)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("wide changed = %d, want 1", result.Changed)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 7, Col: 1}}, TransformNarrow)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("narrow changed = %d, want 1", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[6][1] != "ＡＢＣ　１２３　カタカナ" || records[7][1] != "ABC 123 ｶﾀｶﾅ" {
		t.Fatalf("width transform records = %#v", records)
	}

	result, err = manager.TransformCells(session.ID, []Cell{{Row: 8, Col: 1}}, TransformNFC)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("nfc changed = %d, want 1", result.Changed)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 9, Col: 1}}, TransformNFD)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("nfd changed = %d, want 1", result.Changed)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 10, Col: 1}}, TransformNFKC)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("nfkc changed = %d, want 1", result.Changed)
	}
	result, err = manager.TransformCells(session.ID, []Cell{{Row: 11, Col: 1}}, TransformNFKD)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 1 {
		t.Fatalf("nfkd changed = %d, want 1", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[8][1] != "Café" || records[9][1] != "Cafe\u0301" || records[10][1] != "ffi 1" || records[11][1] != "ffi 1" {
		t.Fatalf("unicode normalization records = %#v", records)
	}
}

func TestManagerTransformColumnSkipsHeaderAndMissingCells(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "column-text.csv")
	if err := os.WriteFile(path, []byte("id,name,note\n1,Ada, keep \n2,Grace\n3,Linus, later \n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "column-text.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformColumn(session.ID, 1, TransformUpper)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 3 {
		t.Fatalf("upper column changed = %d, want 3", result.Changed)
	}
	result, err = manager.TransformColumn(session.ID, 2, TransformTrim)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("trim ragged column changed = %d, want 2", result.Changed)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[0][1] != "name" || records[1][1] != "ADA" || records[2][1] != "GRACE" || records[3][1] != "LINUS" {
		t.Fatalf("column transform records = %#v", records)
	}
	if len(records[2]) != 2 {
		t.Fatalf("missing ragged cell should not be materialized: %#v", records[2])
	}
	if records[1][2] != "keep" || records[3][2] != "later" {
		t.Fatalf("trimmed notes = %#v", records)
	}
}

func TestManagerTransformColumnUnicodeNormalization(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "column-normalize.csv")
	if err := os.WriteFile(path, []byte("id,label\n1,ﬃ ①\n2,Cafe\u0301\n3,plain\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "column-normalize.csv", csvcore.OpenOptions{PreviewRows: 4, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformColumn(session.ID, 1, TransformNFKC)
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("nfkc column changed = %d, want 2", result.Changed)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[0][1] != "label" || records[1][1] != "ffi 1" || records[2][1] != "Café" || records[3][1] != "plain" {
		t.Fatalf("normalized column records = %#v", records)
	}
}

func TestManagerTransformColumnStreamsCleanFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "column-stream.csv")
	original := []byte("\xef\xbb\xbfid,name,note\r\n1, Ada ,\"quoted\"\r\n2, Grace ,plain\r\n")
	if err := os.WriteFile(path, original, 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "column-stream.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 2})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformColumn(session.ID, 1, TransformTrim)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Streamed || result.Changed != 2 {
		t.Fatalf("streamed column transform = streamed %v changed %d, want true/2", result.Streamed, result.Changed)
	}
	saved, err := os.ReadFile(result.Session.WorkingPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(saved, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("streamed transform lost UTF-8 BOM: %q", saved)
	}
	if !bytes.Contains(saved, []byte("1,Ada,\"quoted\"\r\n2,Grace,plain\r\n")) {
		t.Fatalf("streamed transform bytes = %q", saved)
	}
	if bytes.Contains(saved, []byte("\n")) && !bytes.Contains(saved, []byte("\r\n")) {
		t.Fatalf("streamed transform lost CRLF line endings: %q", saved)
	}

	undo, err := manager.Undo(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	records, err := csvcore.ReadAllRecords(undo.Session.WorkingPath, undo.Session.Document.Metadata)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != " Ada " || records[2][1] != " Grace " {
		t.Fatalf("records after undo streamed transform = %#v", records)
	}
}

func TestManagerTransformColumnStreamingUsesFileBackedHistory(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "column-stream-history.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Grace\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "column-stream-history.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: 2})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformColumn(session.ID, 1, TransformUpper)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Streamed {
		t.Fatalf("streamed column transform = false")
	}
	current, ok := manager.sessions[session.ID]
	if !ok {
		t.Fatal("session missing")
	}
	if len(current.UndoStack) != 1 {
		t.Fatalf("undo stack length = %d, want 1", len(current.UndoStack))
	}
	undoSnapshot := current.UndoStack[0]
	if undoSnapshot.WorkingPath == "" || undoSnapshot.Records != nil {
		t.Fatalf("undo snapshot = %#v, want file-backed without records", undoSnapshot)
	}
	if _, err := os.Stat(undoSnapshot.WorkingPath); err != nil {
		t.Fatalf("history working file missing: %v", err)
	}

	undo, err := manager.Undo(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if undo.Streamed {
		t.Fatalf("undo result should not report transform streaming")
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[2][1] != "Grace" {
		t.Fatalf("records after file-backed undo = %#v", records)
	}
	current = manager.sessions[session.ID]
	if len(current.RedoStack) != 1 {
		t.Fatalf("redo stack length = %d, want 1", len(current.RedoStack))
	}

	if _, err := manager.Redo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "ADA" || records[2][1] != "GRACE" {
		t.Fatalf("records after file-backed redo = %#v", records)
	}
}

func TestManagerTransformColumnFallsBackWhenDirty(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "column-dirty.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Grace\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "column-dirty.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "ada"); err != nil {
		t.Fatal(err)
	}

	result, err := manager.TransformColumn(session.ID, 1, TransformUpper)
	if err != nil {
		t.Fatal(err)
	}
	if result.Streamed {
		t.Fatalf("dirty column transform streamed = true, want materialized fallback")
	}
	if result.Changed != 2 {
		t.Fatalf("dirty column transform changed = %d, want 2", result.Changed)
	}
}

func TestManagerJoinAndSplitCells(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "join-split.csv")
	if err := os.WriteFile(path, []byte("id,first,last\n1,Ada,Lovelace\n2,Grace,Hopper\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "join-split.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.JoinCells(session.ID, []Cell{{Row: 1, Col: 1}, {Row: 1, Col: 2}}, " ")
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("join changed = %d, want 2", result.Changed)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada Lovelace" || records[1][2] != "" {
		t.Fatalf("records after join = %#v", records)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[1][2] != "Lovelace" {
		t.Fatalf("records after undo join = %#v", records)
	}

	result, err = manager.SplitCellsWithOptions(session.ID, []Cell{{Row: 1, Col: 1}}, "d", SplitOptions{AllowOverwrite: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("split changed = %d, want 2", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "A" || records[1][2] != "a" {
		t.Fatalf("records after split = %#v", records)
	}

	result, err = manager.JoinCellsVertical(session.ID, []Cell{{Row: 1, Col: 1}, {Row: 2, Col: 1}}, " ")
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("vertical join changed = %d, want 2", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "A Grace" || records[2][1] != "" {
		t.Fatalf("records after vertical join = %#v", records)
	}

	result, err = manager.SplitCellsVertical(session.ID, []Cell{{Row: 1, Col: 1}}, " ")
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("vertical split changed = %d, want 2", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "A" || records[2][1] != "Grace" {
		t.Fatalf("records after vertical split = %#v", records)
	}
}

func TestManagerSplitCellsRejectsOverwrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "split-conflict.csv")
	if err := os.WriteFile(path, []byte("id,name,target\n1,Ada Lovelace,occupied\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "split-conflict.csv", csvcore.OpenOptions{PreviewRows: 2, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	_, err = manager.SplitCells(session.ID, []Cell{{Row: 1, Col: 1}}, " ")
	if err == nil || !strings.Contains(err.Error(), `split would overwrite row 2, column 3 ("occupied")`) {
		t.Fatalf("split conflict error = %v", err)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada Lovelace" || records[1][2] != "occupied" {
		t.Fatalf("records after rejected split = %#v", records)
	}

	result, err := manager.SplitCellsWithOptions(session.ID, []Cell{{Row: 1, Col: 1}}, " ", SplitOptions{AllowOverwrite: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("split changed = %d, want 2", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[1][2] != "Lovelace" {
		t.Fatalf("records after overwrite split = %#v", records)
	}
}

func TestManagerSplitCellsVerticalRejectsOverwrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "split-conflict-vertical.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada Grace\n2,occupied\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "split-conflict-vertical.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	_, err = manager.SplitCellsVertical(session.ID, []Cell{{Row: 1, Col: 1}}, " ")
	if err == nil || !strings.Contains(err.Error(), `split would overwrite row 3, column 2 ("occupied")`) {
		t.Fatalf("vertical split conflict error = %v", err)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada Grace" || records[2][1] != "occupied" {
		t.Fatalf("records after rejected vertical split = %#v", records)
	}

	result, err := manager.SplitCellsVerticalWithOptions(session.ID, []Cell{{Row: 1, Col: 1}}, " ", SplitOptions{AllowOverwrite: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 {
		t.Fatalf("vertical split changed = %d, want 2", result.Changed)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[2][1] != "Grace" {
		t.Fatalf("records after overwrite vertical split = %#v", records)
	}
}

func TestManagerSwapCells(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "swap.csv")
	if err := os.WriteFile(path, []byte("id,a,b\n1,Ada,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "swap.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	result, err := manager.SwapCells(session.ID, []Cell{{Row: 1, Col: 1}, {Row: 1, Col: 2}})
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed != 2 || !result.Dirty {
		t.Fatalf("swap result = %#v", result)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Linus" || records[1][2] != "Ada" {
		t.Fatalf("records after swap = %#v", records)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[1][2] != "Linus" {
		t.Fatalf("records after undo = %#v", records)
	}
}

func TestManagerBatchEditSingleUndo(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.EditCells(session.ID, []CellEdit{
		{Row: 1, Col: 1, Value: "X"},
		{Row: 2, Col: 1, Value: "X"},
		{Row: 1, Col: 3, Value: "expanded"},
		{Row: 3, Col: 0, Value: "tail"},
	}); err != nil {
		t.Fatal(err)
	}
	_, records, err := manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 || records[1][1] != "X" || records[2][1] != "X" || records[1][3] != "expanded" || records[3][0] != "tail" {
		t.Fatalf("records after batch edit = %#v", records)
	}
	snapshot, ok := manager.Snapshot(session.ID)
	if !ok {
		t.Fatal("missing session after batch edit")
	}
	if snapshot.Document.RowIndex.Rows != 4 {
		t.Fatalf("rows after batch edit = %d, want 4", snapshot.Document.RowIndex.Rows)
	}
	if snapshot.Document.Metadata.Dialect.EstimatedColumns != 4 {
		t.Fatalf("estimated columns = %d, want 4", snapshot.Document.Metadata.Dialect.EstimatedColumns)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	_, records, err = manager.Records(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Ada" || records[2][1] != "Linus" {
		t.Fatalf("records after single undo = %#v", records)
	}
	snapshot, ok = manager.Snapshot(session.ID)
	if !ok {
		t.Fatal("missing session after undo")
	}
	if snapshot.Document.RowIndex.Rows != 3 {
		t.Fatalf("rows after undo = %d, want 3", snapshot.Document.RowIndex.Rows)
	}
	if snapshot.Document.Metadata.Dialect.EstimatedColumns != 2 {
		t.Fatalf("estimated columns after undo = %d, want 2", snapshot.Document.Metadata.Dialect.EstimatedColumns)
	}
}

func TestManagerSavePreservesExpandedRowCount(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "expanded-save.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "expanded-save.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.EditCells(session.ID, []CellEdit{{Row: 3, Col: 0, Value: "tail"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Save(session.ID, "", false); err != nil {
		t.Fatal(err)
	}
	snapshot, ok := manager.Snapshot(session.ID)
	if !ok {
		t.Fatal("missing session after save")
	}
	if snapshot.Dirty {
		t.Fatal("session still dirty after save")
	}
	if snapshot.Document.RowIndex.Rows != 4 {
		t.Fatalf("rows after save = %d, want 4", snapshot.Document.RowIndex.Rows)
	}
	window, err := manager.Window(session.ID, 0, 5)
	if err != nil {
		t.Fatal(err)
	}
	if window.TotalRows != 4 || len(window.Rows) != 4 {
		t.Fatalf("window after save = total %d rows %#v, want 4 rows", window.TotalRows, window.Rows)
	}
	if window.Rows[3][0] != "tail" {
		t.Fatalf("expanded row after save = %#v", window.Rows)
	}
}

func TestManagerReadOnlyAndFileStatusRefresh(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := manager.SetReadOnly(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "Grace"); err == nil {
		t.Fatal("read-only edit succeeded")
	}
	if _, err := manager.Save(session.ID, "", true); err == nil {
		t.Fatal("read-only save succeeded")
	}
	if _, err := manager.SetHeaderMode(session.ID, false); err == nil {
		t.Fatal("read-only header mode mutation succeeded")
	}
	if _, err := manager.TransformColumn(session.ID, 1, TransformUpper); err == nil {
		t.Fatal("read-only column transform succeeded")
	}
	if _, err := manager.InsertRow(session.ID, 1); err == nil {
		t.Fatal("read-only structural mutation succeeded")
	}
	if _, err := manager.Replace(session.ID, ReplaceOptions{
		FindOptions: FindOptions{Query: "Ada"},
		Replacement: "Grace",
		All:         true,
	}); err == nil {
		t.Fatal("read-only replace succeeded")
	}

	if _, err := manager.SetReadOnly(session.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	status, err := manager.FileStatus(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !status.ChangedExternally {
		t.Fatalf("status = %#v, want changedExternally", status)
	}
	refreshed, err := manager.Refresh(session.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if refreshed.Document.RowIndex.Rows != 3 {
		t.Fatalf("rows after refresh = %d, want 3", refreshed.Document.RowIndex.Rows)
	}
	status, err = manager.FileStatus(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if status.ChangedExternally {
		t.Fatalf("status after refresh = %#v, want no external change", status)
	}

	if err := manager.Edit(session.ID, 1, 1, "Local"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("id,name\n1,Disk\n2,Linus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Refresh(session.ID, false); err == nil {
		t.Fatal("dirty refresh without discard succeeded")
	}
	refreshed, err = manager.Refresh(session.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	_, records, err := manager.Records(refreshed.ID)
	if err != nil {
		t.Fatal(err)
	}
	if records[1][1] != "Disk" || refreshed.Dirty {
		t.Fatalf("discard refresh records = %#v dirty=%v", records, refreshed.Dirty)
	}
}

func TestManagerSaveBlocksChangedExternalFileUntilExplicitOverwrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,Ada\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	manager := NewManager()
	session, err := manager.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 3, IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "Local"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("id,name\n1,Disk\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := manager.Save(session.ID, "", true); err == nil || !strings.Contains(err.Error(), "file changed on disk") {
		t.Fatalf("save err = %v, want external-change protection", err)
	}
	bytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes) != "id,name\n1,Disk\n" {
		t.Fatalf("blocked save changed disk bytes: %q", bytes)
	}

	result, err := manager.SaveWithOptions(session.ID, "", true, SaveOptions{AllowExternalOverwrite: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Path != path {
		t.Fatalf("save path = %q, want %q", result.Path, path)
	}
	bytes, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes) != "id,name\n1,Local\n" {
		t.Fatalf("explicit overwrite bytes = %q", bytes)
	}
	status, err := manager.FileStatus(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if status.ChangedExternally {
		t.Fatalf("status after explicit overwrite = %#v, want clean", status)
	}
}

func recordsEqual(left [][]string, right [][]string) bool {
	if len(left) != len(right) {
		return false
	}
	for row := range left {
		if len(left[row]) != len(right[row]) {
			return false
		}
		for col := range left[row] {
			if left[row][col] != right[row][col] {
				return false
			}
		}
	}
	return true
}
