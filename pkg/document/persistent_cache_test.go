package document

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func writeLargeTestCSV(t *testing.T, dir, name string, rows int, lineEnding string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	writer := bufio.NewWriterSize(file, 256<<10)
	if _, err := writer.WriteString("id,group,amount,note" + lineEnding); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < rows; i++ {
		group := fmt.Sprintf("grp-%02d", i%17)
		amount := (i*7919 + 13) % 10000
		note := fmt.Sprintf("payload-row-%06d-padding-abcdefghij-0123456789", i)
		if _, err := fmt.Fprintf(writer, "%d,%s,%d,%s%s", i, group, amount, note, lineEnding); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() <= LargeFileThreshold {
		t.Fatalf("expected %s to exceed LargeFileThreshold (%d), got %d", name, LargeFileThreshold, info.Size())
	}
	return path
}

func writeLargeMergedXLSX(t *testing.T, dir, name string, rowsPerSheet int) string {
	t.Helper()
	path := filepath.Join(dir, name)
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(file)
	writeEntry := func(entryName, body string) {
		w, err := zw.Create(entryName)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	writeEntry("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`)
	writeEntry("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`)
	writeEntry("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Jan" sheetId="1" r:id="rId1"/>
    <sheet name="Feb" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`)
	writeEntry("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`)
	writeSheet := func(entryName, tag string, offset int) {
		w, err := zw.Create(entryName)
		if err != nil {
			t.Fatal(err)
		}
		bw := bufio.NewWriterSize(w, 256<<10)
		_, _ = bw.WriteString(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`)
		_, _ = bw.WriteString(`<row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>month</t></is></c><c r="C1" t="inlineStr"><is><t>detail</t></is></c></row>`)
		for i := 0; i < rowsPerSheet; i++ {
			r := i + 2
			fmt.Fprintf(bw, `<row r="%d"><c r="A%d"><v>%d</v></c><c r="B%d" t="inlineStr"><is><t>%s</t></is></c><c r="C%d" t="inlineStr"><is><t>item-%06d-padding-data-abcdefghij-0123456789</t></is></c></row>`,
				r, r, offset+i, r, tag, r, offset+i)
		}
		_, _ = bw.WriteString(`</sheetData></worksheet>`)
		if err := bw.Flush(); err != nil {
			t.Fatal(err)
		}
	}
	writeSheet("xl/worksheets/sheet1.xml", "Jan", 0)
	writeSheet("xl/worksheets/sheet2.xml", "Feb", rowsPerSheet)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

func waitForIndexReady(t *testing.T, manager *Manager, id string) LargeReadStatus {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.IndexStatus(id)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == "ready" && status.TotalRowsFinal {
			return status
		}
		if status.State == "failed" || status.State == "stale" {
			t.Fatalf("unexpected index state %q: %s", status.State, status.Error)
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for index ready")
	return LargeReadStatus{}
}

func waitForViewReady(t *testing.T, manager *Manager, identity QueryIdentity) LargeViewStatus {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.WaitLargeViewStatus(context.Background(), identity, 200*time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == "ready" && status.TotalFinal {
			return status
		}
		if status.State == "failed" || status.State == "cancelled" || status.State == "stale" {
			t.Fatalf("unexpected view state %q: %s", status.State, status.Error)
		}
	}
	t.Fatalf("timed out waiting for view ready")
	return LargeViewStatus{}
}

func waitForSortReady(t *testing.T, manager *Manager, identity QueryIdentity) LargeSortStatus {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeSortStatus(identity)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == "ready" && status.Result != nil {
			return status
		}
		if status.State == "failed" || status.State == "cancelled" {
			t.Fatalf("unexpected sort state %q: %s", status.State, status.Error)
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for sort ready")
	return LargeSortStatus{}
}

func waitForSearchReady(t *testing.T, manager *Manager, identity QueryIdentity) SearchStatus {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeSearchStatus(identity)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == "ready" && status.TotalFinal {
			return status
		}
		if status.State == "failed" || status.State == "cancelled" || status.State == "stale" {
			t.Fatalf("unexpected search state %q: %s", status.State, status.Error)
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for search ready")
	return SearchStatus{}
}

func TestPersistentCacheCSVEndToEndAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	csvPath := writeLargeTestCSV(t, dir, "sample.csv", 170000, "\n")

	cache1, err := NewPersistentCache(cacheDir, 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	m1 := NewManager()
	m1.SetPersistentCache(cache1)

	s1, err := m1.OpenPath(csvPath, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	idx1 := waitForIndexReady(t, m1, s1.ID)
	if idx1.IndexedRows != 170001 {
		t.Fatalf("expected 170001 rows, got %d", idx1.IndexedRows)
	}
	win1, err := m1.ReadLargeWindow(context.Background(), s1.ID, s1.LargeRead.Generation, 169950, 20)
	if err != nil {
		t.Fatal(err)
	}

	colGroup := 1
	filterOpts := LargeFilterOptions{Mode: "contains", Query: "grp-05", Column: &colGroup}
	fv1Start, err := m1.StartLargeFilter(context.Background(), s1.ID, s1.LargeRead.Generation, filterOpts)
	if err != nil {
		t.Fatal(err)
	}
	fv1 := waitForViewReady(t, m1, fv1Start.QueryIdentity)
	fvWin1, err := m1.ReadLargeViewWindow(context.Background(), fv1.QueryIdentity, 0, 25)
	if err != nil {
		t.Fatal(err)
	}

	viewSearchOpts := FindOptions{Query: "0005", Scope: SearchView}
	vs1Start, err := m1.StartLargeSearch(context.Background(), s1.ID, s1.LargeRead.Generation, viewSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	vs1 := waitForSearchReady(t, m1, vs1Start.QueryIdentity)
	vsPage1, err := m1.LargeSearchPage(context.Background(), vs1.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := m1.ClearLargeView(s1.ID, s1.LargeRead.Generation); err != nil {
		t.Fatal(err)
	}
	sortOpts := LargeSortOptions{Keys: []SortKey{{Column: 2, Mode: SortNumber, Descending: true}}}
	so1Start, err := m1.StartLargeSort(context.Background(), s1.ID, s1.LargeRead.Generation, sortOpts)
	if err != nil {
		t.Fatal(err)
	}
	so1 := waitForSortReady(t, m1, so1Start.QueryIdentity)
	soWin1, err := m1.ReadLargeViewWindow(context.Background(), so1.Result.QueryIdentity, 0, 25)
	if err != nil {
		t.Fatal(err)
	}

	sortedSearchOpts := FindOptions{Query: "grp-03", Scope: SearchView}
	ss1Start, err := m1.StartLargeSearch(context.Background(), s1.ID, s1.LargeRead.Generation, sortedSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	ss1 := waitForSearchReady(t, m1, ss1Start.QueryIdentity)
	ssPage1, err := m1.LargeSearchPage(context.Background(), ss1.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}

	srcSearchOpts := FindOptions{Query: "payload-row-1699", Scope: SearchSource}
	src1Start, err := m1.StartLargeSearch(context.Background(), s1.ID, s1.LargeRead.Generation, srcSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	src1 := waitForSearchReady(t, m1, src1Start.QueryIdentity)
	srcPage1, err := m1.LargeSearchPage(context.Background(), src1.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}

	m1.CloseAll()
	statsAfterM1 := cache1.Stats()
	if statsAfterM1.Entries < 6 || statsAfterM1.Pinned != 0 || statsAfterM1.Bytes == 0 {
		t.Fatalf("unexpected cache stats after first session: %+v", statsAfterM1)
	}

	// Simulate server restart with a brand-new PersistentCache + Manager pointing at the same cacheDir.
	cache2, err := NewPersistentCache(cacheDir, 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	m2 := NewManager()
	m2.SetPersistentCache(cache2)
	defer m2.CloseAll()

	s2, err := m2.OpenPath(csvPath, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	if s2.LargeRead == nil || s2.LargeRead.State != "ready" || !s2.LargeRead.TotalRowsFinal || s2.LargeRead.IndexedRows != 170001 {
		t.Fatalf("expected immediate cache hit on reopen, got %+v", s2.LargeRead)
	}
	if cache2.Stats().Pinned != 1 {
		t.Fatalf("expected 1 pinned entry while open, got %+v", cache2.Stats())
	}
	win2, err := m2.ReadLargeWindow(context.Background(), s2.ID, s2.LargeRead.Generation, 169950, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(win1.Rows, win2.Rows) {
		t.Fatalf("reopened window mismatch")
	}

	fv2, err := m2.StartLargeFilter(context.Background(), s2.ID, s2.LargeRead.Generation, filterOpts)
	if err != nil {
		t.Fatal(err)
	}
	if fv2.State != "ready" || !fv2.TotalFinal || fv2.Rows != fv1.Rows {
		t.Fatalf("expected immediate cached filter hit, got %+v (want rows=%d)", fv2, fv1.Rows)
	}
	fvWin2, err := m2.ReadLargeViewWindow(context.Background(), fv2.QueryIdentity, 0, 25)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(fvWin1.Rows, fvWin2.Rows) {
		t.Fatalf("cached filter window mismatch")
	}

	vs2, err := m2.StartLargeSearch(context.Background(), s2.ID, s2.LargeRead.Generation, viewSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	if vs2.State != "ready" || !vs2.TotalFinal || vs2.Matches != vs1.Matches {
		t.Fatalf("expected immediate cached filtered-view search hit, got %+v (want matches=%d)", vs2, vs1.Matches)
	}
	vsPage2, err := m2.LargeSearchPage(context.Background(), vs2.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(vsPage1.Matches, vsPage2.Matches) {
		t.Fatalf("cached filtered-view search matches mismatch")
	}

	if _, err := m2.ClearLargeView(s2.ID, s2.LargeRead.Generation); err != nil {
		t.Fatal(err)
	}
	so2, err := m2.StartLargeSort(context.Background(), s2.ID, s2.LargeRead.Generation, sortOpts)
	if err != nil {
		t.Fatal(err)
	}
	if so2.State != "ready" || so2.Phase != "cached" || so2.Result == nil || so2.Rows != so1.Rows {
		t.Fatalf("expected immediate cached sort hit, got %+v", so2)
	}
	soWin2, err := m2.ReadLargeViewWindow(context.Background(), so2.Result.QueryIdentity, 0, 25)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(soWin1.Rows, soWin2.Rows) {
		t.Fatalf("cached sort window mismatch")
	}

	ss2, err := m2.StartLargeSearch(context.Background(), s2.ID, s2.LargeRead.Generation, sortedSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	if ss2.State != "ready" || !ss2.TotalFinal || ss2.Matches != ss1.Matches {
		t.Fatalf("expected immediate cached sorted-view search hit, got %+v (want matches=%d)", ss2, ss1.Matches)
	}
	ssPage2, err := m2.LargeSearchPage(context.Background(), ss2.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ssPage1.Matches, ssPage2.Matches) {
		t.Fatalf("cached sorted-view search matches mismatch")
	}

	src2, err := m2.StartLargeSearch(context.Background(), s2.ID, s2.LargeRead.Generation, srcSearchOpts)
	if err != nil {
		t.Fatal(err)
	}
	if src2.State != "ready" || !src2.TotalFinal || src2.Matches != src1.Matches {
		t.Fatalf("expected immediate cached source search hit, got %+v (want matches=%d)", src2, src1.Matches)
	}
	srcPage2, err := m2.LargeSearchPage(context.Background(), src2.QueryIdentity, 0, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(srcPage1.Matches, srcPage2.Matches) {
		t.Fatalf("cached source search matches mismatch")
	}

	m2.CloseAll()
	if cache2.Stats().Pinned != 0 {
		t.Fatalf("expected 0 pinned entries after CloseAll, got %+v", cache2.Stats())
	}
}

func TestPersistentCacheCSVUnsampledEditAcrossRestarts(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("path fingerprints include file change time only on Linux and Darwin")
	}
	dir := t.TempDir()
	path := writeLargeTestCSV(t, dir, "sample.csv", 170000, "\n")
	const marker = "payload-row-040000"
	reopen := func(wantRow int, wantHit bool) {
		t.Helper()
		cache, err := NewPersistentCache(filepath.Join(dir, "cache"), 512<<20)
		if err != nil {
			t.Fatal(err)
		}
		m := NewManager()
		m.SetPersistentCache(cache)
		defer m.CloseAll()
		s, err := m.OpenPath(path, SourceFile, "sample.csv", csvcore.OpenOptions{PreviewRows: 160})
		if err != nil {
			t.Fatal(err)
		}
		if s.LargeRead == nil {
			t.Fatal("expected large CSV session")
		}
		if (s.LargeRead.State == "ready" && s.LargeRead.TotalRowsFinal) != wantHit {
			t.Errorf("want immediate index hit=%t, got %+v", wantHit, s.LargeRead)
		}
		waitForIndexReady(t, m, s.ID)
		start, err := m.StartLargeSearch(context.Background(), s.ID, s.LargeRead.Generation, FindOptions{Query: marker, Scope: SearchSource})
		if err != nil {
			t.Fatal(err)
		}
		if (start.State == "ready" && start.TotalFinal) != wantHit {
			t.Errorf("want immediate search hit=%t, got %+v", wantHit, start)
		}
		ready := waitForSearchReady(t, m, start.QueryIdentity)
		page, err := m.LargeSearchPage(context.Background(), ready.QueryIdentity, 0, 2)
		if err != nil {
			t.Fatal(err)
		}
		if ready.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != wantRow || page.Matches[0].Col != 3 {
			t.Fatalf("want one match at row %d column 3, got %+v", wantRow, page)
		}
	}

	reopen(40001, false) // The header occupies row zero.
	reopen(40001, true)

	// Move the match by one row without changing the match count or any row length.
	before, info, err := computeSourceFingerprint(path)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	const next = "payload-row-040001"
	first := int64(bytes.Index(data, []byte(marker)))
	second := int64(bytes.Index(data, []byte(next)))
	if first < fingerprintSampleBytes || second <= first || second+int64(len(next)) > (info.Size()-fingerprintSampleBytes)/2 {
		t.Fatal("expected both markers between the first and middle samples")
	}
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err1 := f.WriteAt([]byte(next), first)
	_, err2 := f.WriteAt([]byte(marker), second)
	if err := errors.Join(err1, err2, f.Close(), os.Chtimes(path, info.ModTime(), info.ModTime())); err != nil {
		t.Fatal(err)
	}
	after, current, err := computeSourceFingerprint(path)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, current) || before.Size != after.Size || before.ModTimeUnixNano != after.ModTimeUnixNano || before.SampleHash != after.SampleHash || before.Change == after.Change {
		t.Fatalf("expected only change time to differ: before=%+v after=%+v", before, after)
	}
	reopen(40002, false)
	reopen(40002, true)
}

func TestPersistentCacheNormalizedCSVAndMergedXLSX(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	crPath := writeLargeTestCSV(t, dir, "legacy-cr.csv", 170000, "\r")
	xlsxPath := writeLargeMergedXLSX(t, dir, "merged.xlsx", 45000)

	cache1, err := NewPersistentCache(cacheDir, 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	m1 := NewManager()
	m1.SetPersistentCache(cache1)

	cr1, err := m1.OpenPath(crPath, SourceFile, "legacy-cr.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, m1, cr1.ID)
	crWin1, err := m1.ReadLargeWindow(context.Background(), cr1.ID, cr1.LargeRead.Generation, 169990, 10)
	if err != nil {
		t.Fatal(err)
	}

	wb1, err := m1.OpenPath(xlsxPath, SourceFile, "merged.xlsx", csvcore.OpenOptions{PreviewRows: 160, MergeMatchingSheets: true})
	if err != nil {
		t.Fatal(err)
	}
	wbIdx1 := waitForIndexReady(t, m1, wb1.ID)
	if wbIdx1.IndexedRows != 90001 {
		t.Fatalf("expected 90001 merged rows, got %d", wbIdx1.IndexedRows)
	}
	wbWin1, err := m1.ReadLargeWindow(context.Background(), wb1.ID, wb1.LargeRead.Generation, 89990, 10)
	if err != nil {
		t.Fatal(err)
	}
	m1.CloseAll()

	cache2, err := NewPersistentCache(cacheDir, 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	m2 := NewManager()
	m2.SetPersistentCache(cache2)
	defer m2.CloseAll()

	cr2, err := m2.OpenPath(crPath, SourceFile, "legacy-cr.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	if cr2.LargeRead == nil || cr2.LargeRead.State != "ready" || !cr2.LargeRead.TotalRowsFinal {
		t.Fatalf("expected immediate cache hit for normalized CSV, got %+v", cr2.LargeRead)
	}
	crWin2, err := m2.ReadLargeWindow(context.Background(), cr2.ID, cr2.LargeRead.Generation, 169990, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(crWin1.Rows, crWin2.Rows) {
		t.Fatalf("cached normalized CSV window mismatch")
	}

	wb2, err := m2.OpenPath(xlsxPath, SourceFile, "merged.xlsx", csvcore.OpenOptions{PreviewRows: 160, MergeMatchingSheets: true})
	if err != nil {
		t.Fatal(err)
	}
	if wb2.LargeRead == nil || wb2.LargeRead.State != "ready" || !wb2.LargeRead.TotalRowsFinal || wb2.LargeRead.IndexedRows != 90001 {
		t.Fatalf("expected immediate cache hit for merged XLSX, got %+v", wb2.LargeRead)
	}
	wbWin2, err := m2.ReadLargeWindow(context.Background(), wb2.ID, wb2.LargeRead.Generation, 89990, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(wbWin1.Rows, wbWin2.Rows) {
		t.Fatalf("cached merged XLSX window mismatch")
	}

	// Switching to a constituent sheet slices directly from the cached merged store with zero re-index.
	sheet2, err := m2.SwitchWorkbookViewContext(context.Background(), wb2.ID, wb2.LargeRead.Generation, "Feb", 2, false)
	if err != nil {
		t.Fatal(err)
	}
	if sheet2.LargeRead == nil || sheet2.LargeRead.State != "ready" || !sheet2.LargeRead.TotalRowsFinal || sheet2.LargeRead.IndexedRows != 45001 {
		t.Fatalf("expected instant sheet slice from cached merged workbook, got %+v", sheet2.LargeRead)
	}
	sheetWin, err := m2.ReadLargeWindow(context.Background(), sheet2.ID, sheet2.LargeRead.Generation, 1, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(sheetWin.Rows) != 2 || sheetWin.Rows[0][1] != "Feb" {
		t.Fatalf("unexpected Feb sheet rows: %+v", sheetWin.Rows)
	}
}

func TestPersistentCacheInvalidationEvictionPinningAndCorruptionRecovery(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	csvA := writeLargeTestCSV(t, dir, "a.csv", 170000, "\n")
	csvB := writeLargeTestCSV(t, dir, "b.csv", 170010, "\n")
	csvC := writeLargeTestCSV(t, dir, "c.csv", 170020, "\n")

	// 1. Corrupt entry recovery + source modification invalidation.
	cache, err := NewPersistentCache(cacheDir, 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	m1 := NewManager()
	m1.SetPersistentCache(cache)
	sA, err := m1.OpenPath(csvA, SourceFile, "a.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, m1, sA.ID)
	m1.CloseAll()

	// Corrupt offsets.bin inside v1/csv-offsets/*
	entries, err := os.ReadDir(filepath.Join(cacheDir, "v1", "csv-offsets"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 csv-offsets entry, got %d (err=%v)", len(entries), err)
	}
	entryDir := filepath.Join(cacheDir, "v1", "csv-offsets", entries[0].Name())
	if err := os.WriteFile(filepath.Join(entryDir, "offsets.bin"), []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	m2 := NewManager()
	m2.SetPersistentCache(cache)
	sA2, err := m2.OpenPath(csvA, SourceFile, "a.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, m2, sA2.ID)
	winA2, err := m2.ReadLargeWindow(context.Background(), sA2.ID, sA2.LargeRead.Generation, 169995, 5)
	if err != nil || len(winA2.Rows) != 5 {
		t.Fatalf("expected clean rebuild after corrupt cache entry, got len=%d err=%v", len(winA2.Rows), err)
	}
	m2.CloseAll()

	// Modify csvA on disk; fingerprint changes so reopen must not serve stale rows.
	f, err := os.OpenFile(csvA, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("999999,grp-new,42,appended-after-cache\n"); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(csvA, future, future)

	m3 := NewManager()
	m3.SetPersistentCache(cache)
	sA3, err := m3.OpenPath(csvA, SourceFile, "a.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	idxA3 := waitForIndexReady(t, m3, sA3.ID)
	if idxA3.IndexedRows != 170002 {
		t.Fatalf("expected 170002 rows after modification, got %d", idxA3.IndexedRows)
	}
	winA3, err := m3.ReadLargeWindow(context.Background(), sA3.ID, sA3.LargeRead.Generation, 170001, 1)
	if err != nil || len(winA3.Rows) != 1 || !strings.Contains(winA3.Rows[0][3], "appended-after-cache") {
		t.Fatalf("expected modified tail row, got %+v (err=%v)", winA3.Rows, err)
	}
	m3.CloseAll()

	// 2. LRU eviction respects active reader pins.
	smallCacheDir := filepath.Join(dir, "small-cache")
	// One ~170k-row offsets.bin is ~1.36 MiB; cap at 2 MiB so 2 entries exceed maxBytes.
	smallCache, err := NewPersistentCache(smallCacheDir, 2<<20)
	if err != nil {
		t.Fatal(err)
	}
	mPin := NewManager()
	mPin.SetPersistentCache(smallCache)
	sPinA, err := mPin.OpenPath(csvA, SourceFile, "a.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, mPin, sPinA.ID)
	mPin.CloseAll()

	// Reopen csvA so its cache entry is actively pinned.
	mPin2 := NewManager()
	mPin2.SetPersistentCache(smallCache)
	sPinA2, err := mPin2.OpenPath(csvA, SourceFile, "a.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	if sPinA2.LargeRead.State != "ready" {
		t.Fatalf("expected pinned cache hit, got %+v", sPinA2.LargeRead)
	}
	if smallCache.Stats().Pinned != 1 {
		t.Fatalf("expected 1 pinned entry, got %+v", smallCache.Stats())
	}

	// Index csvB while csvA is pinned -> csvA must NOT be evicted.
	mOther := NewManager()
	mOther.SetPersistentCache(smallCache)
	sB, err := mOther.OpenPath(csvB, SourceFile, "b.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, mOther, sB.ID)
	mOther.CloseAll()
	if winPin, err := mPin2.ReadLargeWindow(context.Background(), sPinA2.ID, sPinA2.LargeRead.Generation, 100000, 5); err != nil || len(winPin.Rows) != 5 {
		t.Fatalf("pinned reader failed after cache write: len=%d err=%v", len(winPin.Rows), err)
	}
	if stats := smallCache.Stats(); stats.Entries != 1 || stats.Pinned != 1 || stats.Bytes > stats.MaxBytes {
		t.Fatalf("pinned entry must survive without exceeding budget, stats=%+v", stats)
	}

	// Unpin csvA, then index csvC -> LRU eviction should bring total bytes <= maxBytes.
	mPin2.CloseAll()
	if smallCache.Stats().Pinned != 0 {
		t.Fatalf("expected 0 pinned after close, stats=%+v", smallCache.Stats())
	}
	mThird := NewManager()
	mThird.SetPersistentCache(smallCache)
	sC, err := mThird.OpenPath(csvC, SourceFile, "c.csv", csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	waitForIndexReady(t, mThird, sC.ID)
	mThird.CloseAll()
	finalStats := smallCache.Stats()
	if finalStats.Bytes > smallCache.maxBytes {
		t.Fatalf("expected LRU eviction to enforce maxBytes (%d), got %+v", smallCache.maxBytes, finalStats)
	}
}
