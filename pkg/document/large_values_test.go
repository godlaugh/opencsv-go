package document

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func waitValues(t *testing.T, manager *Manager, identity QueryIdentity, condition func(LargeValuesStatus) bool) LargeValuesStatus {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeValuesStatus(identity)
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
	t.Fatal("column values did not reach expected state")
	return LargeValuesStatus{}
}

func TestLargeValuesProgressCancelHighCardinalityAndViewReplacement(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	ctx := context.Background()
	values, err := manager.StartLargeValues(ctx, session.ID, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	partial := waitValues(t, manager, values.QueryIdentity, func(s LargeValuesStatus) bool { return s.Rows == 159 })
	if partial.TotalFinal || partial.Distinct != 4 {
		t.Fatal(partial)
	}
	page, err := manager.LargeValuesPage(ctx, values.QueryIdentity, 0, 200, "GROUP_")
	if err != nil || len(page.Values) != 4 || page.Values[0].Value != "group_1" || page.Values[0].Count != 40 || page.Values[3].Count != 39 {
		t.Fatal(page, err)
	}
	started := time.Now()
	cancelled, err := manager.CancelLargeValues(values.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || cancelled.TotalFinal || time.Since(started) > time.Second {
		t.Fatal(cancelled, err)
	}
	values, err = manager.StartLargeValues(ctx, session.ID, 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	close(gate.release)
	ready := waitValues(t, manager, values.QueryIdentity, func(s LargeValuesStatus) bool { return s.State == "ready" })
	if ready.Rows != 100000 || ready.Distinct != 100000 || !ready.TotalFinal {
		t.Fatal(ready)
	}
	var after int64
	seen := 0
	for {
		page, err := manager.LargeValuesPage(ctx, values.QueryIdentity, after, 200, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range page.Values {
			seen++
			if item.Value != strconv.Itoa(seen) || item.ID != int64(seen) || item.Count != 1 {
				t.Fatal("full values oracle", seen, item)
			}
		}
		if !page.HasMore {
			break
		}
		after = page.Next
	}
	if seen != 100000 {
		t.Fatal(seen)
	}
	page, err = manager.LargeValuesPage(ctx, values.QueryIdentity, 0, 200, "99999")
	if err != nil || len(page.Values) != 1 || page.Values[0].Value != "99999" {
		t.Fatal(page, err)
	}
	column := 1
	filtered, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column,
		Values: []string{"group_1", "group_3"}, ExcludeValues: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeValuesStatus(values.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old values survived replacement", err)
	}
	waitView(t, manager, filtered.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
	values, err = manager.StartLargeValues(ctx, session.ID, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	ready = waitValues(t, manager, values.QueryIdentity, func(s LargeValuesStatus) bool { return s.TotalFinal })
	page, err = manager.LargeValuesPage(ctx, values.QueryIdentity, 0, 200, "")
	if err != nil || ready.Rows != 50000 || ready.Distinct != 2 || len(page.Values) != 2 || page.Values[0].Value != "group_2" || page.Values[1].Value != "group_0" || page.Values[0].Count != 25000 {
		t.Fatal(ready, page, err)
	}
	if err := manager.CloseLargeValues(values.QueryIdentity); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeValuesPage(ctx, values.QueryIdentity, 0, 10, ""); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("closed values still readable", err)
	}
}

func TestLargeValuesWorkbookBlanksAndGeneration(t *testing.T) {
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	values, err := manager.StartLargeValues(ctx, session.ID, 1, 8)
	if err != nil {
		t.Fatal(err)
	}
	ready := waitValues(t, manager, values.QueryIdentity, func(s LargeValuesStatus) bool { return s.TotalFinal })
	page, err := manager.LargeValuesPage(ctx, values.QueryIdentity, 0, 100, "")
	if err != nil || ready.Rows != 300 || ready.Distinct != 2 || !page.Values[0].Blank || page.Values[0].Count != 299 || page.Values[1].Count != 1 {
		t.Fatal(ready, page, err)
	}
	if _, err := manager.SwitchWorksheetContext(ctx, session.ID, 1, "Other", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeValuesStatus(values.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old worksheet values survived", err)
	}
}

func TestLargeValuesCloseStopsPartialFilterReaderAndStaleCleanup(t *testing.T) {
	for _, stale := range []bool{false, true} {
		t.Run(fmt.Sprint(stale), func(t *testing.T) {
			manager := largeTestManager(t)
			gates := holdIndexFiles(manager)
			path := largeFilterFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			_ = nextHeldFile(t, gates)
			ctx := context.Background()
			_, err = manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "group_1"})
			if err != nil {
				t.Fatal(err)
			}
			values, err := manager.StartLargeValues(ctx, session.ID, 1, 1)
			if err != nil {
				t.Fatal(err)
			}
			waitValues(t, manager, values.QueryIdentity, func(s LargeValuesStatus) bool { return s.Rows == 40 })
			if stale {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if _, err := manager.LargeValuesStatus(values.QueryIdentity); !errors.Is(err, ErrLargeSourceStale) {
					t.Fatal("stale values accepted", err)
				}
			}
			started := time.Now()
			if err := manager.CloseLargeValues(values.QueryIdentity); err != nil || time.Since(started) > time.Second {
				t.Fatal("close values", err)
			}
			started = time.Now()
			if _, err := manager.Close(session.ID, true); err != nil || time.Since(started) > time.Second {
				t.Fatal("close source", err)
			}
		})
	}
}
