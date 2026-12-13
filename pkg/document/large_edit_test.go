package document

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestLargeEditCopyAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	path := writeLargeTestCSV(t, dir, "source.csv", 170000, "\n")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	open := func() (*Manager, LargeEditRequest) {
		cache, err := NewPersistentCache(filepath.Join(dir, "cache"), 512<<20)
		if err != nil {
			t.Fatal(err)
		}
		m := NewManager()
		m.SetPersistentCache(cache)
		s, err := m.OpenPath(path, SourceFile, "source.csv", csvcore.OpenOptions{PreviewRows: 160})
		if err != nil {
			t.Fatal(err)
		}
		idx := waitForIndexReady(t, m, s.ID)
		if idx.EditVersion == "" {
			t.Fatal("missing edit version")
		}
		return m, LargeEditRequest{DocumentID: s.ID, Generation: idx.Generation, Version: idx.EditVersion}
	}
	m, r := open()
	ctx := context.Background()
	r.Cell = &Cell{Row: 170000, Col: 3}
	old, err := m.EditLargeCopy(ctx, r)
	if err != nil || old != "payload-row-169999-padding-abcdefghij-0123456789" {
		t.Fatalf("%q %v", old, err)
	}
	m.CloseAll()
	m, r2 := open()
	defer m.CloseAll()
	if r.Version != r2.Version {
		t.Fatal("version changed on unmodified restart")
	}
	wrong := r2
	wrong.Version = "stale"
	wrong.Cell = r.Cell
	if _, err = m.EditLargeCopy(ctx, wrong); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("accepted stale draft version")
	}
	r2.Path = filepath.Join(dir, "copy.csv")
	r2.Changes = []csvcore.CellPatch{{Row: 170000, Column: 3, Value: "new,value"}}
	if _, err = m.EditLargeCopy(ctx, r2); err != nil {
		t.Fatal(err)
	}
	out, err := os.ReadFile(r2.Path)
	if err != nil || !bytes.Equal(out, bytes.Replace(before, []byte(old), []byte("\"new,value\""), 1)) {
		t.Fatalf("copy mismatch: %v", err)
	}
	for _, target := range []string{path, r2.Path} {
		r2.Path = target
		if _, err = m.EditLargeCopy(ctx, r2); !errors.Is(err, os.ErrExist) {
			t.Fatalf("overwrite: %v", err)
		}
	}
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(original, before) {
		t.Fatal("source modified")
	}
	r2.Path = filepath.Join(dir, "failed.csv")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = m.EditLargeCopy(cancelled, r2); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	r2.Changes[0].Column = 999
	if _, err = m.EditLargeCopy(ctx, r2); err == nil {
		t.Fatal("invalid column accepted")
	}
	r2.Changes[0].Column = 3
	if err = os.WriteFile(path, []byte("replaced"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = m.EditLargeCopy(ctx, r2); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal(err)
	}
	if _, err = os.Stat(r2.Path); !os.IsNotExist(err) {
		t.Fatal("failed save published")
	}
	if names, _ := filepath.Glob(filepath.Join(dir, ".opencsv-edit-*")); len(names) != 0 {
		t.Fatal(names)
	}
}

func TestLargeEditQueryAndBackup(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path := writeLargeTestCSV(t, dir, "data.csv", 170000, "\n")
	old, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.CloseAll()
	s, err := m.OpenPath(path, SourceFile, "data.csv", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitForIndexReady(t, m, s.ID)
	req := LargeEditRequest{DocumentID: s.ID, Generation: ready.Generation, Version: ready.EditVersion, Mode: "query",
		Changes: []csvcore.CellPatch{{Row: 2, Column: 1, Value: "edited"}, {Row: 169999, Column: 1, Value: "edited"}}}
	result, err := m.EditLarge(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	snap := result.Session
	idx := waitForIndexReady(t, m, snap.ID)
	if idx.EditVersion != "" || idx.IndexedRows != 170001 {
		t.Fatal(idx)
	}
	job, err := m.StartLargeSearch(ctx, snap.ID, idx.Generation, FindOptions{Scope: SearchSource, Query: "edited", WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	hits := waitForSearchReady(t, m, job.QueryIdentity)
	if hits.Matches != 2 {
		t.Fatal(hits)
	}
	col := 1
	filter, err := m.StartLargeFilter(ctx, snap.ID, idx.Generation, LargeFilterOptions{Mode: "contains", Query: "edited", Column: &col})
	if err != nil {
		t.Fatal(err)
	}
	if waitForViewReady(t, m, filter.QueryIdentity).Rows != 2 {
		t.Fatal("wrong filter count")
	}
	sort, err := m.StartLargeSort(ctx, snap.ID, idx.Generation, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	sorted := waitForSortReady(t, m, sort.QueryIdentity)
	window, err := m.ReadLargeViewWindow(ctx, sorted.Result.QueryIdentity, 0, 2)
	if err != nil || len(window.Rows) != 2 || window.Rows[0][0] != "169998" || window.Rows[1][0] != "1" {
		t.Fatal(window, err)
	}
	if _, err = m.Close(snap.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(snap.WorkingPath); !os.IsNotExist(err) {
		t.Fatal("leaked snapshot")
	}
	req.Mode = "replace"
	saved, err := m.EditLarge(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	backup, err := os.ReadFile(saved.Backup)
	if err != nil || !bytes.Equal(backup, old) {
		t.Fatal("invalid backup", err)
	}
	changed, err := os.ReadFile(path)
	if err != nil || bytes.Count(changed, []byte("edited")) != 2 {
		t.Fatal("wrong source", err)
	}
	if _, err = m.EditLarge(ctx, req); err == nil {
		t.Fatal("stale rewrite allowed")
	}
	if _, err = m.ReadLargeWindow(ctx, s.ID, ready.Generation, 0, 1); err == nil {
		t.Fatal("stale window served")
	}
}

func TestLargeEditMergedWorkbook(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "merged.xlsx")
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "First", Records: [][]string{{"id", "value"}, {"1", "a"}}},
		{Name: "Second", Records: [][]string{{"id", "value"}, {"2", "b"}}},
		{Name: "Other", Records: [][]string{{"unrelated"}, {"keep"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.CloseAll()
	s, err := m.OpenPath(path, SourceFile, "merged.xlsx", csvcore.OpenOptions{MergeMatchingSheets: true})
	if err != nil {
		t.Fatal(err)
	}
	idx := waitForIndexReady(t, m, s.ID)
	req := LargeEditRequest{DocumentID: s.ID, Generation: idx.Generation, Version: idx.EditVersion, Path: filepath.Join(dir, "copy.xlsx"), Changes: []csvcore.CellPatch{{Row: 2, Column: 1, Value: " x<&好\ny "}}}
	ctx := context.Background()
	if _, err = m.EditLarge(ctx, req); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"First": "a", "Second": " x<&好\ny ", "Other": "keep"} {
		rows, _, _, err := xlsx.DecodeFileWithOptions(req.Path, xlsx.DecodeOptions{SheetName: name})
		if err != nil || len(rows) != 2 || rows[1][len(rows[1])-1] != want {
			t.Fatal(name, rows, err)
		}
	}
	req.Path = filepath.Join(dir, "bad.xlsx")
	req.Changes[0].Row = 0
	if _, err = m.EditLarge(ctx, req); err == nil {
		t.Fatal("changed merged header")
	}
	req.Mode = "replace"
	req.Path = ""
	if _, err = m.EditLarge(ctx, req); err == nil {
		t.Fatal("overwrote workbook")
	}
	b, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(b, data) {
		t.Fatal("workbook changed")
	}
	req.Changes[0].Row = 2
	req.Shape = []csvcore.Splice{{Axis: "column", At: 1}}
	if _, err = m.EditLarge(ctx, req); err == nil {
		t.Fatal("structural replacement allowed")
	}
	req.Mode = ""
	req.Path = filepath.Join(dir, "values.xlsx")
	req.ExportValues = true
	if _, err = m.EditLarge(ctx, req); err != nil {
		t.Fatal(err)
	}
	rows, err := xlsx.DecodeFile(req.Path)
	if err != nil || len(rows) != 3 || len(rows[2]) != 3 || rows[2][2] != "b" {
		t.Fatal(rows, err)
	}
	req.Shape = nil
	req.Mode = "replace"
	req.Path = ""
	req.ExportValues = false
	saved, err := m.EditLarge(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	backup, err := os.ReadFile(saved.Backup)
	if err != nil || !bytes.Equal(backup, data) {
		t.Fatal("bad XLSX backup", err)
	}
	rows, _, _, err = xlsx.DecodeFileWithOptions(path, xlsx.DecodeOptions{SheetName: "Second"})
	if err != nil || rows[1][1] != req.Changes[0].Value {
		t.Fatal(rows, err)
	}

}
