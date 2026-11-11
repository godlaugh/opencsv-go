package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestSmallSearchAndReplaceScopePreserveViewOrder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scope.csv")
	if err := os.WriteFile(path, []byte("id,label,group\n1,needle,keep\n2,needle,hide\n3,needle,keep\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	header := true
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = manager.Close(session.ID, true) })
	if _, err = manager.FilterContains(session.ID, FilterOptions{Query: "keep"}); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.Sort(session.ID, SortOptions{Column: 0, Mode: SortNumber, Descending: true, HasHeader: true}); err != nil {
		t.Fatal(err)
	}
	for _, scope := range []SearchScope{"", SearchView, SearchSource} {
		result, err := manager.FindDetailed(session.ID, FindOptions{Query: "needle", Scope: scope, Limit: 1, Offset: 1})
		if err != nil || len(result.Matches) != 1 {
			t.Fatal(result, err)
		}
		match := result.Matches[0]
		if scope == SearchSource {
			if result.Total != 3 || match.Row != 2 || match.ViewRow != nil || !result.Streamed {
				t.Fatal(result)
			}
		} else if result.Total != 2 || match.Row != 1 || match.ViewRow == nil || *match.ViewRow != 1 {
			t.Fatal(result)
		}
	}
	if err := manager.Edit(session.ID, 2, 1, "hidden edit"); err != nil {
		t.Fatal(err)
	}
	result, err := manager.FindDetailed(session.ID, FindOptions{Query: "hidden", Scope: SearchSource})
	if err != nil || result.Total != 1 || result.Matches[0].Row != 2 || result.Streamed {
		t.Fatal(result, err)
	}
	for _, scope := range []SearchScope{SearchView, SearchSource} {
		headerMatch, err := manager.FindDetailed(session.ID, FindOptions{Query: "label", Scope: scope})
		if err != nil || headerMatch.Total != 0 {
			t.Fatal("header became a data match", headerMatch, err)
		}
	}
	preview, err := manager.Replace(session.ID, ReplaceOptions{FindOptions: FindOptions{Query: "needle"}, Replacement: "shown", All: true, Preview: true})
	if err != nil || preview.Count != 2 || preview.Changes[0].Row != 3 || preview.Changes[1].Row != 1 {
		t.Fatal(preview, err)
	}
	replaced, err := manager.Replace(session.ID, ReplaceOptions{FindOptions: FindOptions{Query: "hidden"}, Replacement: "changed", All: true})
	if err != nil || replaced.Count != 0 {
		t.Fatal("view replacement modified hidden row", replaced, err)
	}
	replaced, err = manager.Replace(session.ID, ReplaceOptions{FindOptions: FindOptions{Query: "hidden", Scope: SearchSource}, Replacement: "changed", All: true})
	if err != nil || replaced.Count != 1 || replaced.Changes[0].Row != 2 {
		t.Fatal(replaced, err)
	}
	window, err := manager.Window(session.ID, 0, 10)
	if err != nil || len(window.Rows) != 2 || window.SourceRows[0] != 3 || window.SourceRows[1] != 1 {
		t.Fatal("search cleared or reordered view", window, err)
	}
	if _, err := manager.FindDetailed(session.ID, FindOptions{Query: "needle", Scope: "invalid"}); err == nil {
		t.Fatal("invalid scope accepted")
	}
	if _, err := manager.Replace(session.ID, ReplaceOptions{FindOptions: FindOptions{Query: "needle", Scope: "invalid"}}); err == nil {
		t.Fatal("invalid replacement scope accepted")
	}
}

func TestLargeSourceSearchSurvivesViewChanges(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "sql", Expression: "category = 'group_1'"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.TotalFinal })
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Scope: SearchSource})
	if err != nil || search.Scope != SearchSource {
		t.Fatal(search, err)
	}
	if _, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Scope: "invalid"}); err == nil {
		t.Fatal("invalid scope accepted")
	}
	ready := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	if ready.Matches != largeTestRows {
		t.Fatal(ready)
	}
	assertPage := func() {
		t.Helper()
		for offset := int64(0); offset < ready.Matches; offset += 200 {
			page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, offset, 200)
			if err != nil || len(page.Matches) != int(min(int64(200), ready.Matches-offset)) {
				t.Fatal(offset, err)
			}
			for i, match := range page.Matches {
				if match.Row != int(offset)+i+1 || match.Col != 2 || match.ViewRow != nil {
					t.Fatal(offset, match)
				}
			}
		}
	}
	assertPage()
	sort, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	waitSort(t, manager, sort.QueryIdentity)
	assertPage()
	filter, err = manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "contains", Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.TotalFinal })
	if _, err = manager.ClearLargeView(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	assertPage()
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.LargeSearchStatus(search.QueryIdentity); err == nil {
		t.Fatal("source search survived close", err)
	}
}

func TestWorkbookSourceSearchIgnoresViewButNotSheetGeneration(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "contains", Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.TotalFinal })
	column := 0
	for _, scope := range []SearchScope{SearchView, SearchSource} {
		search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "3(?:00)?", Regex: true, WholeCell: true, Column: &column, Scope: scope})
		if err != nil {
			t.Fatal(err)
		}
		ready := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
		if scope == SearchView {
			if ready.Matches != 0 {
				t.Fatal(ready)
			}
			continue
		}
		page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, 0, 10)
		if err != nil || ready.Matches != 2 || page.Matches[0].Row != 3 || page.Matches[1].Row != 300 || page.Matches[0].ViewRow != nil {
			t.Fatal(page, err)
		}
		if _, err = manager.SwitchWorksheetContext(ctx, session.ID, 1, "Other", 0); err != nil {
			t.Fatal(err)
		}
		if _, err = manager.LargeSearchStatus(search.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
			t.Fatal("source search survived worksheet change", err)
		}
	}
}

func TestRunningSourceSearchRetainsPrefixAcrossViewReplacement(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	ctx := context.Background()
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Scope: SearchSource})
	if err != nil {
		t.Fatal(err)
	}
	partial := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.Matches == 159 })
	if partial.TotalFinal {
		t.Fatal(partial)
	}
	filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "contains", Query: "group_1"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.Rows > 0 })
	if _, err = manager.ClearLargeView(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, 150, 9)
	if err != nil || len(page.Matches) != 9 || page.Status.TotalFinal || page.Matches[8].Row != 159 {
		t.Fatal(page, err)
	}
	close(gate.release)
	ready := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	if ready.Matches != largeTestRows || ready.Scope != SearchSource {
		t.Fatal(ready)
	}
}

func TestSearchScopeNoHeaderAndColumnCellIntersection(t *testing.T) {
	path := filepath.Join(t.TempDir(), "no-header.csv")
	if err := os.WriteFile(path, []byte("0,\u4e2d\u6587 Needle\n1,\u4e2d\u6587 needle\n2,other\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	header := false
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = manager.Close(session.ID, true) })
	if _, err = manager.FilterContains(session.ID, FilterOptions{Query: "other"}); err != nil {
		t.Fatal(err)
	}
	column := 1
	for _, scope := range []SearchScope{SearchView, SearchSource} {
		result, err := manager.FindDetailed(session.ID, FindOptions{Query: "\u4e2d\u6587 N.*", Regex: true, WholeCell: true, CaseSensitive: true,
			Scope: scope, Column: &column, Cells: []Cell{{Row: 0, Col: 1}, {Row: 1, Col: 1}}})
		if err != nil {
			t.Fatal(err)
		}
		if scope == SearchView {
			if result.Total != 0 {
				t.Fatal(result)
			}
		} else if result.Total != 1 || result.Matches[0].Row != 0 || result.Matches[0].Range.End != 9 {
			t.Fatal(result)
		}
	}
}
