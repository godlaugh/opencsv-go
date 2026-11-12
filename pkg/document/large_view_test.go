package document

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func largeFilterFixture(t *testing.T) string {
	t.Helper()
	var data strings.Builder
	data.WriteString("id,category,note\n")
	for row := 1; row <= largeTestRows; row++ {
		fmt.Fprintf(&data, "%d,group_%d,%s\n", row, row%4, largeTestValue)
	}
	path := filepath.Join(t.TempDir(), "filter.csv")
	if err := os.WriteFile(path, []byte(data.String()), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func waitView(t *testing.T, manager *Manager, identity QueryIdentity, condition func(LargeViewStatus) bool) LargeViewStatus {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeViewStatus(identity)
		if err != nil {
			t.Fatal(err)
		}
		if condition(status) {
			return status
		}
		if status.State != "running" {
			t.Fatal(status)
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("view did not reach expected state")
	return LargeViewStatus{}
}

func TestLargeFilterProgressMappingSearchReplacementAndClear(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	ctx := context.Background()
	status, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "sql",
		Expression: "(category = 'group_1' OR category = 'group_3') AND CAST(id AS number) >= 17"})
	if err != nil {
		t.Fatal(err)
	}
	partial := waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.Rows == 72 })
	if partial.TotalFinal || partial.State != "running" || partial.ViewVersion != 2 {
		t.Fatal(partial)
	}
	window, err := manager.ReadLargeViewWindow(ctx, status.QueryIdentity, 0, 3)
	if err != nil || fmt.Sprint(window.SourceRows) != "[17 19 21]" || window.Rows[0][0] != "17" {
		t.Fatal(window, err)
	}
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value"})
	if err != nil || search.ViewVersion != status.ViewVersion {
		t.Fatal(search, err)
	}
	searchPartial := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.Matches == 72 })
	if searchPartial.TotalFinal {
		t.Fatal(searchPartial)
	}
	close(gate.release)
	ready := waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if ready.Rows != 49992 || !ready.TotalFinal {
		t.Fatal(ready)
	}
	for start := 0; start < int(ready.Rows); start += 200 {
		window, err := manager.ReadLargeViewWindow(ctx, status.QueryIdentity, start, 200)
		if err != nil || len(window.Rows) != min(200, int(ready.Rows)-start) {
			t.Fatal(start, err)
		}
		for index, record := range window.Rows {
			source := 17 + (start+index)*2
			if window.SourceRows[index] != source || record[0] != strconv.Itoa(source) || record[2] != largeTestValue {
				t.Fatal("full filtered view oracle", start, index, record)
			}
		}
	}
	searchReady := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	if searchReady.Matches != ready.Rows || !searchReady.TotalFinal {
		t.Fatal(searchReady)
	}
	page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, searchReady.Matches-1, 1)
	if err != nil || len(page.Matches) != 1 || page.Matches[0].Row != 99999 || page.Matches[0].ViewRow == nil || *page.Matches[0].ViewRow != 49991 {
		t.Fatal(page, err)
	}
	if _, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "sql", Expression: "id >= ("}); err == nil {
		t.Fatal("bad filter accepted")
	}
	if kept, err := manager.CurrentLargeView(session.ID, 1); err != nil || kept.QueryIdentity != status.QueryIdentity {
		t.Fatal("bad filter replaced the valid view", kept, err)
	}
	column := 1
	none, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, Values: []string{"absent"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSearchStatus(search.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("search from old view survived", err)
	}
	ready = waitView(t, manager, none.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if ready.Rows != 0 || !ready.TotalFinal {
		t.Fatal(ready)
	}
	cleared, err := manager.ClearLargeView(session.ID, 1)
	if err != nil || cleared.Active || cleared.Rows != largeTestRows || cleared.ViewVersion <= none.ViewVersion {
		t.Fatal(cleared, err)
	}
	window, err = manager.ReadLargeViewWindow(ctx, cleared.QueryIdentity, largeTestRows-1, 10)
	if err != nil || len(window.Rows) != 1 || window.Rows[0][0] != "100000" || window.SourceRows[0] != 100000 {
		t.Fatal(window, err)
	}
	if _, err := manager.ReadLargeViewWindow(ctx, status.QueryIdentity, 0, 1); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old mapping accepted", err)
	}
	data, _ := json.Marshal(cleared)
	if len(data) > 2048 {
		t.Fatal("unbounded view status", len(data))
	}
}

func TestLargeFilterCancelPrefixAndClose(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = nextHeldFile(t, gates)
	status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "read-only-value"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.Rows == 159 })
	started := time.Now()
	cancelled, err := manager.CancelLargeFilter(status.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || cancelled.TotalFinal || time.Since(started) > time.Second {
		t.Fatal(cancelled, err)
	}
	window, err := manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 150, 20)
	if err != nil || len(window.Rows) != 9 || !window.Pending {
		t.Fatal(window, err)
	}
	search, err := manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.State == "failed" })
	if failed.TotalFinal {
		t.Fatal("incomplete view became final search", failed)
	}
	started = time.Now()
	if _, err := manager.Close(session.ID, true); err != nil || time.Since(started) > time.Second {
		t.Fatal(err)
	}
}

func TestLargeWorkbookFilterBlanksAndWorksheetIsolation(t *testing.T) {
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	column := 8
	status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, IncludeBlank: true})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if ready.Rows != 299 {
		t.Fatal(ready)
	}
	reused, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, IncludeBlank: true})
	if err != nil || reused.QueryIdentity != ready.QueryIdentity || !reused.TotalFinal {
		t.Fatal("worksheet filter was not reused", reused, err)
	}
	window, err := manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 298, 2)
	if err != nil || len(window.Rows) != 1 || window.SourceRows[0] != 299 {
		t.Fatal(window, err)
	}
	switched, err := manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Other", 0)
	if err != nil {
		t.Fatal(err)
	}
	if switched.LargeView == nil || switched.LargeView.Generation != 2 || switched.LargeView.Active || switched.LargeView.Worksheet == status.Worksheet {
		t.Fatal("worksheet response retained previous view metadata", switched.LargeView)
	}
	if _, err := manager.LargeViewStatus(status.QueryIdentity); err == nil {
		t.Fatal("old worksheet filter survived")
	}
	current, err := manager.CurrentLargeView(session.ID, 2)
	if err != nil || current.Active || current.Worksheet == status.Worksheet {
		t.Fatal(current, err)
	}
	other, err := manager.StartLargeFilter(context.Background(), session.ID, 2, LargeFilterOptions{Mode: "values", Column: &column, IncludeBlank: true})
	if err != nil || other.Worksheet == ready.Worksheet || other.Generation != 2 {
		t.Fatal("filter reused another worksheet", other, err)
	}
	other = waitView(t, manager, other.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if other.Rows != 0 {
		t.Fatal("filter retained previous worksheet rows", other)
	}
}

func TestLargeViewRetirementInterruptsBlockedReader(t *testing.T) {
	for _, action := range []struct {
		name        string
		copy, clear bool
	}{{"clear", false, true}, {"close", false, false}, {"copy-clear", true, true}, {"copy-close", true, false}} {
		t.Run(action.name, func(t *testing.T) {
			manager := largeTestManager(t)
			session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{})
			if err != nil {
				t.Fatal(err)
			}
			waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
			created := make(chan *heldWindowReader, 1)
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				created <- reader
				return reader
			}
			readDone := make(chan error, 1)
			go func() {
				var err error
				if action.copy {
					_, err = manager.ReadLargeCopyWindow(context.Background(), status.QueryIdentity, 10, 20, []int{0}, 1000)
				} else {
					_, err = manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 10, 20)
				}
				readDone <- err
			}()
			var reader *heldWindowReader
			select {
			case reader = <-created:
			case <-time.After(time.Second):
				t.Fatal("view window did not start")
			}
			select {
			case <-reader.entered:
			case <-time.After(time.Second):
				t.Fatal("view window did not reach barrier")
			}
			retired := make(chan error, 1)
			go func() {
				var err error
				if action.clear {
					_, err = manager.ClearLargeView(session.ID, 1)
				} else {
					_, err = manager.Close(session.ID, true)
				}
				retired <- err
			}()
			select {
			case err := <-retired:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(time.Second):
				t.Fatal("view retirement did not join reader")
			}
			if err := <-readDone; err == nil {
				t.Fatal("retired view window succeeded")
			}
			if _, err := reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("retired view reader retained its source", err)
			}
		})
	}
}

func TestLargeFilterFailedSourceCannotFinalizeZeroAndStaleEmptyView(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeWorkbookFixture(t, true), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "failed" })
	if failed.TotalFinal || failed.Rows != 0 || failed.Error == "" {
		t.Fatal(failed)
	}
	path := largeFilterFixture(t)
	valid, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status, err = manager.StartLargeFilter(context.Background(), valid.ID, 1, LargeFilterOptions{Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, status.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 0, 1); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal("stale empty filter accepted", err)
	}
}
