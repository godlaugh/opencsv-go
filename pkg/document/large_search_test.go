package document

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func waitSearch(t *testing.T, manager *Manager, identity QueryIdentity, condition func(SearchStatus) bool) SearchStatus {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeSearchStatus(identity)
		if err != nil {
			t.Fatal(err)
		}
		if condition(status) {
			return status
		}
		if status.State == "failed" || status.State == "stale" {
			t.Fatal(status)
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("search did not reach expected state")
	return SearchStatus{}
}

func TestLargeSearchProgressFullCountsPagingAndReplacement(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	ctx := context.Background()
	status, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value"})
	if err != nil {
		t.Fatal(err)
	}
	partial := waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.Matches == 159 })
	if partial.TotalFinal || partial.State != "running" {
		t.Fatal(partial)
	}
	page, err := manager.LargeSearchPage(ctx, status.QueryIdentity, 100, 20)
	if err != nil || len(page.Matches) != 20 || page.Matches[0].Row != 101 || page.Matches[0].Col != 1 || len(page.Matches[0].Ranges) != 1 {
		t.Fatal(page, err)
	}
	close(gate.release)
	ready := waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	if ready.Matches != largeTestRows || !ready.TotalFinal {
		t.Fatal(ready)
	}
	for _, offset := range []int64{0, 10001, largeTestRows - 1} {
		page, err := manager.LargeSearchPage(ctx, status.QueryIdentity, offset, 1)
		if err != nil || len(page.Matches) != 1 || int64(page.Matches[0].Row) != offset+1 || page.Matches[0].Value != "" {
			t.Fatal(page, err)
		}
	}
	for offset := int64(0); offset < ready.Matches; offset += 200 {
		page, err := manager.LargeSearchPage(ctx, status.QueryIdentity, offset, 200)
		if err != nil || int64(len(page.Matches)) != min(int64(200), ready.Matches-offset) {
			t.Fatalf("page %d: %v", offset, err)
		}
		for i, match := range page.Matches {
			if int64(match.Row) != offset+int64(i)+1 || match.Col != 1 || len(match.Ranges) != 1 || match.Ranges[0] != (TextRange{Start: 0, End: 15}) {
				t.Fatalf("full-result oracle at %d: %+v", offset+int64(i), match)
			}
		}
	}
	encoded, _ := json.Marshal(ready)
	if len(encoded) > 2048 {
		t.Fatal("status expanded with results", len(encoded))
	}
	newStatus, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "not-present"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSearchPage(ctx, status.QueryIdentity, 0, 1); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old job accepted", err)
	}
	ready = waitSearch(t, manager, newStatus.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	if ready.Matches != 0 || !ready.TotalFinal {
		t.Fatal(ready)
	}
}

func TestLargeSearchCancellationRetainsPageAndClosesWithSource(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = nextHeldFile(t, gates)
	status, err := manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "read-only-value"})
	if err != nil {
		t.Fatal(err)
	}
	waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.Matches > 0 })
	started := time.Now()
	cancelled, err := manager.CancelLargeSearch(status.QueryIdentity)
	if err != nil || cancelled.TotalFinal || cancelled.State != "cancelled" || time.Since(started) > time.Second {
		t.Fatal(cancelled, err)
	}
	page, err := manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 10)
	if err != nil || len(page.Matches) != 10 {
		t.Fatal(page, err)
	}
	if _, err := manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSearchStatus(status.QueryIdentity); err == nil {
		t.Fatal("closed job available")
	}
}

func TestLargeWorkbookSearchAndGenerationIsolation(t *testing.T) {
	manager := largeTestManager(t)
	path := largeWorkbookFixture(t, false)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	column := 0
	status, err := manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "3(?:00)?", Regex: true, WholeCell: true, Column: &column})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	if ready.Matches != 2 {
		t.Fatal(ready)
	}
	page, err := manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 10)
	if err != nil || page.Matches[0].Row != 3 || page.Matches[1].Row != 300 {
		t.Fatal(page, err)
	}
	status, err = manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "lf", Cells: []Cell{{Row: 300, Col: 8}}})
	if err != nil {
		t.Fatal(err)
	}
	ready = waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	page, err = manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 10)
	if err != nil || ready.Matches != 1 || page.Matches[0].Range.Start != 4 || page.Matches[0].Range.End != 6 {
		t.Fatal(page, err)
	}
	for _, sample := range []struct {
		column  int
		cells   []Cell
		matches int64
	}{{7, nil, 1}, {8, nil, 0}, {100, nil, 0}, {7, []Cell{{Row: 299, Col: 7}}, 0}, {7, []Cell{{Row: 300, Col: 7}}, 1}} {
		status, err = manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "^$", Regex: true, Column: &sample.column, Cells: sample.cells})
		if err != nil {
			t.Fatal(err)
		}
		ready = waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
		page, err = manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 10)
		if err != nil || ready.Matches != sample.matches || int64(len(page.Matches)) != sample.matches {
			t.Fatal("missing cells must not become empty stored cells", sample, ready, page, err)
		}
		if sample.matches == 1 && (page.Matches[0].Row != 300 || page.Matches[0].Col != 7) {
			t.Fatal("column and cell scopes did not intersect", page)
		}
	}
	if _, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Other", 0); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 1); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal(err)
	}
	status, err = manager.StartLargeSearch(context.Background(), session.ID, 2, FindOptions{Query: "other"})
	if err != nil {
		t.Fatal(err)
	}
	waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSearchPage(context.Background(), status.QueryIdentity, 0, 10); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal(err)
	}
}

func TestLargeSearchNoMatchCannotFinishOnMalformedSuffix(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeWorkbookFixture(t, true), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status, err := manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "absent"})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitSearch(t, manager, status.QueryIdentity, func(status SearchStatus) bool { return status.State == "failed" })
	if failed.TotalFinal || failed.Matches != 0 || failed.Error == "" {
		t.Fatal(failed)
	}
}
