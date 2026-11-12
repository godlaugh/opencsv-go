package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeFilterReuseCompletedMapping(t *testing.T) {
	column := 1
	for _, options := range []LargeFilterOptions{
		{Query: "group_1", Column: &column, CaseSensitive: true},
		{Mode: "sql", Expression: "CAST(id AS number) <= 3"},
		{Mode: "values", Column: &column, Values: []string{"group_1"}},
		{Query: "absent", Values: []string{}},
	} {
		t.Run(options.Mode+options.Query, func(t *testing.T) {
			manager := largeTestManager(t)
			session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			first, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
			if err != nil {
				t.Fatal(err)
			}
			ready := waitView(t, manager, first.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
			manager.mu.Lock()
			large := manager.sessions[session.ID].large
			view, sequence := large.view, large.nextQuery
			manager.mu.Unlock()
			for range 3 {
				reused, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
				if err != nil || reused.QueryIdentity != ready.QueryIdentity || reused.State != "ready" || !reused.TotalFinal || reused.Rows != ready.Rows {
					t.Fatalf("completed mapping was not reused: %+v, %v", reused, err)
				}
				manager.mu.Lock()
				unchanged := large.view == view && large.nextQuery == sequence
				manager.mu.Unlock()
				if !unchanged {
					t.Fatal("reuse allocated a new mapping or query")
				}
			}
			window, err := manager.ReadLargeViewWindow(context.Background(), ready.QueryIdentity, 0, 3)
			if err != nil || len(window.Rows) != min(3, int(ready.Rows)) || window.Pending || !window.TotalRowsFinal {
				t.Fatal(window, err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if _, err := manager.StartLargeFilter(ctx, session.ID, 1, options); !errors.Is(err, context.Canceled) {
				t.Fatal("cancelled request reused a view", err)
			}
			if _, err := manager.CancelLargeFilter(ready.QueryIdentity); err != nil {
				t.Fatal(err)
			}
			restarted, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
			if err != nil || restarted.QueryIdentity == ready.QueryIdentity {
				t.Fatal("cancelled mapping was reused", restarted, err)
			}
		})
	}
}

func TestLargeFilterReuseRequiresAllOptions(t *testing.T) {
	column := 1
	base := LargeFilterOptions{Mode: "contains", Query: "group_1", Column: &column}
	for name, change := range map[string]func(*LargeFilterOptions){
		"query":         func(options *LargeFilterOptions) { options.Query = "group_2" },
		"column":        func(options *LargeFilterOptions) { *options.Column = 0 },
		"case":          func(options *LargeFilterOptions) { options.CaseSensitive = true },
		"mode":          func(options *LargeFilterOptions) { options.Mode = "values" },
		"expression":    func(options *LargeFilterOptions) { options.Expression = "id = '1'" },
		"values":        func(options *LargeFilterOptions) { options.Values = []string{"group_1"} },
		"include-blank": func(options *LargeFilterOptions) { options.IncludeBlank = true },
		"exclude":       func(options *LargeFilterOptions) { options.ExcludeValues = true },
	} {
		t.Run(name, func(t *testing.T) {
			manager := largeTestManager(t)
			session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			options := cloneLargeFilter(&base)
			first, err := manager.StartLargeFilter(context.Background(), session.ID, 1, *options)
			if err != nil {
				t.Fatal(err)
			}
			waitView(t, manager, first.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
			change(options)
			second, err := manager.StartLargeFilter(context.Background(), session.ID, 1, *options)
			if err != nil || second.QueryIdentity == first.QueryIdentity {
				t.Fatal("changed options reused a view", second, err)
			}
			waitView(t, manager, second.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
		})
	}
}

func TestLargeFilterReuseRejectsChangedSource(t *testing.T) {
	for _, action := range []string{"same-size-edit", "replacement", "deletion"} {
		t.Run(action, func(t *testing.T) {
			manager := largeTestManager(t)
			path := largeFilterFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			options := LargeFilterOptions{Query: "absent"}
			first, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
			if err != nil {
				t.Fatal(err)
			}
			waitView(t, manager, first.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			switch action {
			case "same-size-edit":
				file, err := os.OpenFile(path, os.O_WRONLY, 0)
				if err != nil {
					t.Fatal(err)
				}
				_, writeErr := file.WriteAt([]byte("z"), info.Size()-2)
				if err := errors.Join(writeErr, file.Close(), os.Chtimes(path, info.ModTime(), info.ModTime().Add(time.Second))); err != nil {
					t.Fatal(err)
				}
			case "replacement":
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				replacement := filepath.Join(filepath.Dir(path), "replacement.csv")
				if err := os.WriteFile(replacement, data, 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(replacement, info.ModTime(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(replacement, path); err != nil {
					t.Fatal(err)
				}
			case "deletion":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options); !errors.Is(err, ErrLargeSourceStale) {
				t.Fatal("changed source accepted a cached filter", err)
			}
		})
	}
}

func TestLargeFilterReuseRetiresPendingSort(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	options := LargeFilterOptions{Query: "group_1"}
	first, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, first.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	for range cap(manager.sortSlots) {
		manager.sortSlots <- struct{}{}
	}
	defer func() {
		for range cap(manager.sortSlots) {
			<-manager.sortSlots
		}
	}()
	sort, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber}}})
	if err != nil {
		t.Fatal(err)
	}
	reused, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
	if err != nil || reused.QueryIdentity != first.QueryIdentity || reused.PendingSort != nil {
		t.Fatal("repeated filter did not supersede pending sort", reused, err)
	}
	if _, err := manager.LargeSortStatus(sort.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("superseded sort survived", err)
	}
}

func TestLargeFilterReuseRejectsIncompleteAndFailedMappings(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	options := LargeFilterOptions{Query: "group_1"}
	var previous QueryIdentity
	for attempt := range 3 {
		started, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
		if err != nil || started.QueryIdentity == previous {
			t.Fatal("incomplete mapping was reused", started, err)
		}
		waitView(t, manager, started.QueryIdentity, func(status LargeViewStatus) bool { return status.Rows == 40 })
		previous = started.QueryIdentity
		if attempt == 1 {
			if _, err := manager.CancelLargeFilter(previous); err != nil {
				t.Fatal(err)
			}
		}
	}
	close(gate.release)
	waitView(t, manager, previous, func(status LargeViewStatus) bool { return status.State == "ready" })

	failedManager := largeTestManager(t)
	failedSession, err := failedManager.OpenPath(largeWorkbookFixture(t, true), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	previous = QueryIdentity{}
	for range 2 {
		started, err := failedManager.StartLargeFilter(context.Background(), failedSession.ID, 1, options)
		if err != nil || started.QueryIdentity == previous {
			t.Fatal("failed mapping was reused", started, err)
		}
		waitView(t, failedManager, started.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "failed" })
		previous = started.QueryIdentity
	}
}

func TestLargeFilterReuseCannotCrossRetryGeneration(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	options := LargeFilterOptions{Query: "group_1"}
	first, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, first.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	retried, err := manager.RetryIndexContext(context.Background(), session.ID, 1)
	if err != nil || retried.LargeRead.Generation != 2 {
		t.Fatal(retried, err)
	}
	if _, err := manager.StartLargeFilter(context.Background(), session.ID, 1, options); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("old generation accepted", err)
	}
	second, err := manager.StartLargeFilter(context.Background(), session.ID, 2, options)
	if err != nil || second.QueryIdentity == first.QueryIdentity || second.Generation != 2 {
		t.Fatal("old generation reused", second, err)
	}
	waitView(t, manager, second.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
}
