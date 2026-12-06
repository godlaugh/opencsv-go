package document

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestWorkbookSheetCacheReusesMergedStorageAndInvalidates(t *testing.T) {
	root := t.TempDir()
	var sheets []xlsx.WorkbookSheet
	for sheet := 0; sheet < 2; sheet++ {
		rows := [][]string{{"id", "value"}}
		for i := 1; i <= 300; i++ {
			rows = append(rows, []string{fmt.Sprint(sheet*300 + i), fmt.Sprintf("sheet-%d", sheet)})
		}
		sheets = append(sheets, xlsx.WorkbookSheet{Name: fmt.Sprintf("Sheet%d", sheet+1), Records: rows})
	}
	data, err := xlsx.EncodeWorkbookSheets(sheets)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "cache.xlsx")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	opens, stores := 0, 0
	manager.openWorkbook = func(ctx context.Context, _ string, r io.ReaderAt, size int64) (*xlsx.StreamWorkbook, error) {
		opens++
		return xlsx.OpenStream(ctx, r, size, root)
	}
	manager.newRows = func(string) (*csvcore.RowStore, error) { stores++; return csvcore.NewRowStore(root) }
	ctx := context.Background()
	session, err := manager.OpenLargeWorkbookPathContext(ctx, path, SourceFile, "", csvcore.OpenOptions{MergeMatchingSheets: true})
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	for repeat := 0; repeat < 3; repeat++ {
		for _, target := range []struct {
			sheet int
			merge bool
			rows  int
		}{{2, false, 301}, {1, false, 301}, {2, true, 601}} {
			oldGen := session.LargeRead.Generation
			session, err = manager.SwitchWorkbookViewContext(ctx, session.ID, oldGen, "", target.sheet, target.merge)
			if err != nil {
				t.Fatal(err)
			}
			if session.LargeRead.State != "ready" || !session.LargeRead.TotalRowsFinal || session.LargeRead.IndexedRows != target.rows {
				t.Fatal("cached switch queued work", session.LargeRead)
			}
			if opens != 1 || stores != 1 {
				t.Fatal("cached switch decoded or duplicated data", opens, stores)
			}
			window, err := manager.ReadLargeWindow(ctx, session.ID, oldGen+1, target.rows-1, 1)
			last := 300
			if target.merge || target.sheet == 2 {
				last = 600
			}
			if err != nil || window.Rows[0][0] != fmt.Sprint(last) {
				t.Fatal(window, err)
			}
			search, err := manager.StartLargeSearch(ctx, session.ID, oldGen+1, FindOptions{Query: fmt.Sprint(last), WholeCell: true})
			if err != nil {
				t.Fatal(err)
			}
			found := waitSearch(t, manager, search.QueryIdentity, func(s SearchStatus) bool { return s.TotalFinal })
			if found.Matches != 1 {
				t.Fatal(found)
			}
			sortJob, err := manager.StartLargeSort(ctx, session.ID, oldGen+1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
			if err != nil {
				t.Fatal(err)
			}
			sorted := waitSort(t, manager, sortJob.QueryIdentity)
			view, err := manager.ReadLargeViewWindow(ctx, sorted.Result.QueryIdentity, 0, 1)
			if err != nil || view.Rows[0][0] != fmt.Sprint(last) {
				t.Fatal(view, err)
			}
		}
	}
	manager.mu.Lock()
	cacheCount := len(manager.sessions[session.ID].large.workbookCache)
	manager.mu.Unlock()
	if cacheCount != 3 {
		t.Fatal("repeat switches grew the cache", cacheCount)
	}
	session, err = manager.ReopenWorkbookRegionContext(ctx, session.ID, session.LargeRead.Generation, "zh-cn")
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	if opens != 2 || stores != 2 {
		t.Fatal("region did not invalidate cache", opens, stores)
	}
	sheets[0].Records[1][0] = "777"
	changed, err := xlsx.EncodeWorkbookSheets(sheets)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, changed, 0600); err != nil {
		t.Fatal(err)
	}
	session, err = manager.SwitchWorkbookViewContext(ctx, session.ID, session.LargeRead.Generation, "", 1, false)
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	if opens != 3 || stores != 3 {
		t.Fatal("changed source reused stale data", opens, stores)
	}
	window, err := manager.ReadLargeWindow(ctx, session.ID, session.LargeRead.Generation, 1, 1)
	if err != nil || window.Rows[0][0] != "777" {
		t.Fatal(window, err)
	}
	if _, err := manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
		t.Fatal("cache leaked after close", files, err)
	}
}
