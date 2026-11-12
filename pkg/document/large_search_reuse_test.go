package document

import (
	"context"
	"errors"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func startReadySearch(t *testing.T, manager *Manager, id string, generation uint64, options FindOptions) SearchStatus {
	t.Helper()
	started, err := manager.StartLargeSearch(context.Background(), id, generation, options)
	if err != nil {
		t.Fatal(err)
	}
	return waitSearch(t, manager, started.QueryIdentity, func(status SearchStatus) bool { return status.State == "ready" })
}

func TestLargeSearchReuseCompletedResults(t *testing.T) {
	column := 1
	for _, test := range []struct {
		name    string
		options FindOptions
		matches int64
		first   int
		sorted  bool
	}{
		{"contains", FindOptions{Query: "group_1", Column: &column}, 25000, 1, false},
		{"empty", FindOptions{Query: "absent", Cells: []Cell{}}, 0, 0, false},
		{"regex", FindOptions{Query: "group_[13]", Regex: true, WholeCell: true, CaseSensitive: true}, 50000, 1, false},
		{"cells", FindOptions{Query: "group_1", Cells: []Cell{{Row: 1, Col: 1}, {Row: 2, Col: 1}, {Row: 5, Col: 1}}}, 2, 1, false},
		{"source", FindOptions{Query: "group_1", Scope: SearchSource}, 25000, 1, false},
		{"sorted", FindOptions{Query: "group_1"}, 25000, 99997, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			manager := largeTestManager(t)
			session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if test.sorted {
				job, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
				if err != nil {
					t.Fatal(err)
				}
				waitSort(t, manager, job.QueryIdentity)
			}
			ready := startReadySearch(t, manager, session.ID, 1, test.options)
			if ready.Matches != test.matches {
				t.Fatal(ready)
			}
			page, err := manager.LargeSearchPage(context.Background(), ready.QueryIdentity, 0, 3)
			if err != nil || len(page.Matches) != int(min(3, test.matches)) || (test.matches > 0 && (page.Matches[0].Row != test.first || page.Matches[0].Col != 1)) {
				t.Fatal(page, err)
			}
			manager.mu.Lock()
			large := manager.sessions[session.ID].large
			job, sequence := large.search, large.nextQuery
			manager.mu.Unlock()
			for attempt := range 3 {
				if attempt == 1 {
					// UI refresh retires the previous work even when its result is final.
					if _, err := manager.CancelLargeSearch(ready.QueryIdentity); err != nil {
						t.Fatal(err)
					}
				}
				reused, err := manager.StartLargeSearch(context.Background(), session.ID, 1, test.options)
				if err != nil || reused != ready {
					t.Fatal("completed search was not reused", reused, err)
				}
				manager.mu.Lock()
				unchanged := large.search == job && large.nextQuery == sequence
				manager.mu.Unlock()
				if !unchanged {
					t.Fatal("reuse allocated a replacement job or mapping")
				}
				if attempt == 2 {
					if _, err := manager.CancelLargeSearch(ready.QueryIdentity); err != nil {
						t.Fatal("late cancellation failed", err)
					}
				}
				repeatedPage, err := manager.LargeSearchPage(context.Background(), reused.QueryIdentity, 0, 3)
				if err != nil || !reflect.DeepEqual(page, repeatedPage) {
					t.Fatal("reused page changed", repeatedPage, err)
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if _, err := manager.StartLargeSearch(ctx, session.ID, 1, test.options); !errors.Is(err, context.Canceled) {
				t.Fatal("cancelled start accepted", err)
			}
			if current, err := manager.LargeSearchStatus(ready.QueryIdentity); err != nil || current != ready {
				t.Fatal("cancelled request retired the existing result", current, err)
			}
		})
	}
}

func TestLargeSearchReuseRequiresAllOptions(t *testing.T) {
	for name, change := range map[string]func(*FindOptions){
		"query":  func(options *FindOptions) { options.Query = "group_2" },
		"column": func(options *FindOptions) { *options.Column = 0 },
		"cells":  func(options *FindOptions) { options.Cells = []Cell{{Row: 1, Col: 1}} },
		"scope":  func(options *FindOptions) { options.Scope = SearchSource },
		"case":   func(options *FindOptions) { options.CaseSensitive = true },
		"whole":  func(options *FindOptions) { options.WholeCell = true },
		"regex":  func(options *FindOptions) { options.Regex = true },
		"limit":  func(options *FindOptions) { options.Limit = 1 },
		"offset": func(options *FindOptions) { options.Offset = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			manager := largeTestManager(t)
			session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			column := 1
			options := FindOptions{Query: "group_1", Column: &column}
			first := startReadySearch(t, manager, session.ID, 1, options)
			change(&options)
			second := startReadySearch(t, manager, session.ID, 1, options)
			if second.QueryIdentity == first.QueryIdentity {
				t.Fatal("changed options reused the old result", second)
			}
		})
	}
}

func TestLargeSearchReuseValidatesSource(t *testing.T) {
	for _, action := range []string{"same-size-edit", "replacement", "deletion"} {
		t.Run(action, func(t *testing.T) {
			manager := largeTestManager(t)
			path := largeFilterFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			options := FindOptions{Query: "absent", Scope: SearchSource}
			startReadySearch(t, manager, session.ID, 1, options)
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
				if err := os.WriteFile(path+".replacement", data, 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(path+".replacement", info.ModTime(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(path+".replacement", path); err != nil {
					t.Fatal(err)
				}
			case "deletion":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := manager.StartLargeSearch(context.Background(), session.ID, 1, options); !errors.Is(err, ErrLargeSourceStale) {
				t.Fatal("changed source was accepted", err)
			}
		})
	}
}

func TestLargeSearchReuseBindsCurrentView(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	options := FindOptions{Query: "group_1", Scope: SearchSource}
	source := startReadySearch(t, manager, session.ID, 1, options)
	filter, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "group_2"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	if repeated := startReadySearch(t, manager, session.ID, 1, options); repeated != source {
		t.Fatal("whole-source search was not reused across a view-only change", repeated)
	}
	options.Scope = SearchView
	view := startReadySearch(t, manager, session.ID, 1, options)
	if view.QueryIdentity == source.QueryIdentity || view.Matches != 0 {
		t.Fatal("current-view query reused whole-source matches", view)
	}
	filter, err = manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "group_1"})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.State == "ready" })
	replaced := startReadySearch(t, manager, session.ID, 1, options)
	if replaced.QueryIdentity == view.QueryIdentity || replaced.ViewVersion == view.ViewVersion || replaced.Matches != 25000 {
		t.Fatal("new view reused old matches", replaced)
	}
	if repeated := startReadySearch(t, manager, session.ID, 1, options); repeated != replaced {
		t.Fatal("filtered view could not reuse search", repeated)
	}
}

func TestLargeSearchReuseRejectsPartialAndFailedResults(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	options := FindOptions{Query: "group_1"}
	var previous QueryIdentity
	for attempt := range 3 {
		started, err := manager.StartLargeSearch(context.Background(), session.ID, 1, options)
		if err != nil || started.QueryIdentity == previous {
			t.Fatal("partial result was reused", started, err)
		}
		waitSearch(t, manager, started.QueryIdentity, func(status SearchStatus) bool { return status.Matches == 40 })
		previous = started.QueryIdentity
		if attempt == 1 {
			if _, err := manager.CancelLargeSearch(previous); err != nil {
				t.Fatal(err)
			}
		}
	}
	close(gate.release)
	waitSearch(t, manager, previous, func(status SearchStatus) bool { return status.State == "ready" })
	failedManager := largeTestManager(t)
	failed, err := failedManager.OpenPath(largeWorkbookFixture(t, true), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	previous = QueryIdentity{}
	for range 2 {
		started, err := failedManager.StartLargeSearch(context.Background(), failed.ID, 1, options)
		if err != nil || started.QueryIdentity == previous {
			t.Fatal("failed result was reused", started, err)
		}
		waitSearch(t, failedManager, started.QueryIdentity, func(status SearchStatus) bool { return status.State == "failed" })
		previous = started.QueryIdentity
	}
}

func TestLargeSearchReuseCannotCrossSourceGeneration(t *testing.T) {
	for _, workbook := range []bool{false, true} {
		t.Run(map[bool]string{false: "retry", true: "worksheet"}[workbook], func(t *testing.T) {
			manager := largeTestManager(t)
			var path string
			if workbook {
				path = largeWorkbookFixture(t, false)
			} else {
				path = largeFilterFixture(t)
			}
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			options := FindOptions{Query: "absent", Scope: SearchSource}
			first := startReadySearch(t, manager, session.ID, 1, options)
			if workbook {
				_, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Other", 0)
			} else {
				_, err = manager.RetryIndexContext(context.Background(), session.ID, 1)
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := manager.StartLargeSearch(context.Background(), session.ID, 1, options); !errors.Is(err, ErrIndexGeneration) {
				t.Fatal("old source generation accepted", err)
			}
			second := startReadySearch(t, manager, session.ID, 2, options)
			if second.QueryIdentity == first.QueryIdentity || second.Generation != 2 || (workbook && second.Worksheet == first.Worksheet) {
				t.Fatal("old source generation reused", second)
			}
			if reused := startReadySearch(t, manager, session.ID, 2, options); reused != second {
				t.Fatal("new generation could not reuse its own result", reused)
			}
			if _, err := manager.LargeSearchPage(context.Background(), first.QueryIdentity, 0, 1); err == nil {
				t.Fatal("old source page accepted")
			}
		})
	}
}
