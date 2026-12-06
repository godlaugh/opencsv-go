package document

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestMergedWorkbookQueriesSwitchRetryAndIsolation(t *testing.T) {
	first, second := [][]string{{"id", "group"}}, [][]string{{"id", "group", ""}}
	for i := 1; i <= 360; i++ {
		row := []string{fmt.Sprint(i), fmt.Sprint(i % 2)}
		if i <= 180 {
			first = append(first, row)
		} else {
			second = append(second, row)
		}
	}
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "First", Records: first}, {Name: "Second", Records: second},
		{Name: "Unrelated", Records: [][]string{{"other"}, {"999"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "merge.xlsx")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	before := hashSortSource(t, path)
	manager := largeTestManager(t)
	ctx := context.Background()
	manager.indexSlots <- struct{}{}
	session, err := manager.OpenPathContext(ctx, path, SourceFile, "", csvcore.OpenOptions{MergeMatchingSheets: true})
	if err != nil {
		t.Fatal(err)
	}
	if session.LargeRead == nil || !session.ReadOnly || len(session.Document.Metadata.Workbook.MergedSheets) != 2 || !session.Document.Metadata.Dialect.HasHeader {
		t.Fatal(session)
	}
	if _, err := manager.CancelIndex(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	<-manager.indexSlots
	session, err = manager.RetryIndexContext(ctx, session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	ready := waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != 361 || ready.ProcessedWorkBytes != ready.WorkBytes {
		t.Fatal(ready)
	}
	window, err := manager.ReadLargeWindow(ctx, session.ID, 2, 179, 4)
	if err != nil || fmt.Sprint(window.Rows) != "[[179 1] [180 0] [181 1] [182 0]]" {
		t.Fatal(window, err)
	}
	column := 0
	search, err := manager.StartLargeSearch(ctx, session.ID, 2, FindOptions{Query: "360", Column: &column, WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	found := waitSearch(t, manager, search.QueryIdentity, func(s SearchStatus) bool { return s.TotalFinal })
	page, err := manager.LargeSearchPage(ctx, found.QueryIdentity, 0, 10)
	if err != nil || found.Matches != 1 || page.Matches[0].Row != 360 {
		t.Fatal(found, page, err)
	}
	filtered, err := manager.StartLargeFilter(ctx, session.ID, 2, LargeFilterOptions{Mode: "sql", Expression: "CAST(id AS number) >= 179"})
	if err != nil {
		t.Fatal(err)
	}
	view := waitView(t, manager, filtered.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
	if view.Rows != 182 {
		t.Fatal(view)
	}
	sortJob, err := manager.StartLargeSort(ctx, session.ID, 2, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: SortNumber}, {Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	sorted := waitSort(t, manager, sortJob.QueryIdentity)
	var want []int64
	for group := int64(0); group <= 1; group++ {
		for i := int64(360); i >= 179; i-- {
			if i%2 == group {
				want = append(want, i)
			}
		}
	}
	assertSortedMap(t, manager, *sorted.Result, want)
	// The same anchor must still switch modes and invalidate all merged mappings.
	session, err = manager.SwitchWorkbookViewContext(ctx, session.ID, 2, "", 1, false)
	if err != nil {
		t.Fatal(err)
	}
	ready = waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != 181 || len(session.Document.Metadata.Workbook.MergedSheets) != 0 {
		t.Fatal(session, ready)
	}
	if _, err := manager.ReadLargeWindow(ctx, session.ID, 2, 0, 1); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal(err)
	}
	session, err = manager.SwitchWorkbookViewContext(ctx, session.ID, 3, "", 2, true)
	if err != nil {
		t.Fatal(err)
	}
	ready = waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != 361 || session.Document.Metadata.Workbook.MergedSheets[0].Name != "First" {
		t.Fatal(ready, session)
	}
	session, err = manager.SwitchWorkbookViewContext(ctx, session.ID, 4, "", 3, true)
	if err != nil {
		t.Fatal(err)
	}
	ready = waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != 2 || len(session.Document.Metadata.Workbook.MergedSheets) != 0 {
		t.Fatal(ready, session)
	}
	if _, err := manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if hashSortSource(t, path) != before {
		t.Fatal("source modified")
	}
	// The default API and explicit no-header mode retain editable small workbooks.
	for _, options := range []csvcore.OpenOptions{{}, {MergeMatchingSheets: true, SheetIndex: 3}, {MergeMatchingSheets: true, HasHeader: new(bool)}} {
		s, err := manager.OpenPathContext(ctx, path, SourceFile, "", options)
		if err != nil {
			t.Fatal(err)
		}
		if s.ReadOnly || s.LargeRead != nil {
			t.Fatal("single small workbook became read-only")
		}
		if _, err := manager.Close(s.ID, true); err != nil {
			t.Fatal(err)
		}
	}
	small, err := manager.OpenPathContext(ctx, path, SourceUpload, "merge.xlsx", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	working := small.WorkingPath
	merged, err := manager.SwitchWorkbookViewContext(ctx, small.ID, 0, "", 1, true)
	if err != nil {
		t.Fatal(err)
	}
	if merged.ID != small.ID || !merged.ReadOnly || merged.SourceKind != SourceUpload {
		t.Fatal(merged)
	}
	if _, err := os.Stat(working); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old imported working copy retained", err)
	}
	if ready := waitIndexState(t, manager, merged.ID, "ready"); ready.IndexedRows != 361 {
		t.Fatal(ready)
	}
	if _, err := manager.Close(merged.ID, true); err != nil {
		t.Fatal(err)
	}
}

func TestMergedWorkbookUnreadableOtherSheetFallsBackExplicitly(t *testing.T) {
	var data bytes.Buffer
	writer := zip.NewWriter(&data)
	parts := map[string]string{
		"xl/workbook.xml":            `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Good" sheetId="1" r:id="r1"/><sheet name="Broken" sheetId="2" r:id="r2"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Target="worksheets/sheet2.xml"/></Relationships>`,
		"xl/worksheets/sheet1.xml":   `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData></worksheet>`,
		"xl/worksheets/sheet2.xml":   `<worksheet><sheetData><row r="1"><broken`,
	}
	for name, body := range parts {
		part, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "broken.xlsx")
	if err := os.WriteFile(path, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	for _, large := range []bool{false, true} {
		open := manager.OpenPathContext
		if large {
			open = manager.OpenLargeWorkbookPathContext
		}
		session, err := open(context.Background(), path, SourceFile, "", csvcore.OpenOptions{MergeMatchingSheets: true})
		if err != nil {
			t.Fatal(err)
		}
		book := session.Document.Metadata.Workbook
		if len(book.MergedSheets) != 0 || !strings.Contains(book.MergeWarning, "Broken") || book.SelectedSheetName != "Good" {
			t.Fatal(book)
		}
		if large {
			if status := waitIndexState(t, manager, session.ID, "ready"); status.IndexedRows != 2 {
				t.Fatal(status)
			}
		}
		if _, err := manager.Close(session.ID, true); err != nil {
			t.Fatal(err)
		}
	}
}
