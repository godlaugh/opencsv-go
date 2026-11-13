package document

import (
	"bytes"
	"context"
	"encoding/csv"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func assertManagerNativeMetrics(t *testing.T, manager *Manager, engines uint64) queryview.NativeStorageMetrics {
	t.Helper()
	metric := manager.NativeStorageMetrics()
	if !metric.Enabled || metric.EnginesOpened != engines || metric.EnginesClosed != engines || metric.CaptureErrors != 0 ||
		metric.LastError != "" || engines > 0 && metric.SumProfileBytes == 0 {
		t.Fatal("incomplete native lifetime metrics", metric)
	}
	return metric
}

func TestNativeStorageMetricsAcrossCSVAndWorkbook(t *testing.T) {
	const count = 6000
	for _, format := range []string{"csv", "xlsx"} {
		t.Run(format, func(t *testing.T) {
			cache := t.TempDir()
			t.Setenv("TMPDIR", cache)
			manager := NewManagerWithNativeStorageMetrics()
			defer manager.CloseAll()
			assertManagerNativeMetrics(t, manager, 0)
			records := [][]string{{"id", "note"}}
			note := "needle-" + strings.Repeat("x", 1800)
			for row := 1; row <= count; row++ {
				records = append(records, []string{strconv.Itoa(row), note})
			}
			var data []byte
			if format == "xlsx" {
				var err error
				data, err = xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{{Name: "Data", Records: records}})
				if err != nil {
					t.Fatal(err)
				}
			} else {
				var buffer bytes.Buffer
				if err := csv.NewWriter(&buffer).WriteAll(records); err != nil {
					t.Fatal(err)
				}
				data = buffer.Bytes()
			}
			path := filepath.Join(t.TempDir(), "source."+format)
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			before := hashSortSource(t, path)
			ctx := context.Background()
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil || session.LargeRead == nil {
				t.Fatal("ordinary open did not select large workflow", err)
			}
			for cycle, descending := range []bool{true, false} {
				options := LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: descending}}}
				started, err := manager.StartLargeSort(ctx, session.ID, 1, options)
				if err != nil {
					t.Fatal(err)
				}
				ready := waitSort(t, manager, started.QueryIdentity)
				want := make([]int64, count)
				for index := range want {
					want[index] = int64(index + 1)
					if descending {
						want[index] = count - int64(index)
					}
				}
				assertSortedMap(t, manager, *ready.Result, want)
				assertManagerNativeMetrics(t, manager, uint64(cycle*3+2))
				column := 1
				search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "needle", Column: &column})
				if err != nil {
					t.Fatal(err)
				}
				found := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
				if found.Matches != count || found.SourceRowsScanned != count+1 {
					t.Fatal("test did not complete mapped source search", found)
				}
				for start := 0; start <= count; start += 200 {
					page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, int64(start), 200)
					if err != nil || len(page.Matches) != min(200, count-start) {
						t.Fatal("incomplete search page or EOF", start, err)
					}
					for index, match := range page.Matches {
						if match.Row != int(want[start+index]) || match.Col != 1 || match.ViewRow == nil || *match.ViewRow != start+index {
							t.Fatal("mapped result differs", start, match)
						}
					}
				}
				metric := assertManagerNativeMetrics(t, manager, uint64((cycle+1)*3))
				reused, err := manager.StartLargeSort(ctx, session.ID, 1, options)
				if err != nil || reused.Phase != "cached" || manager.NativeStorageMetrics() != metric {
					t.Fatal("cached sort changed lifetime accounting", reused, err)
				}
			}
			if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
				t.Fatal(err)
			}
			beforeClose := assertManagerNativeMetrics(t, manager, 6)
			if _, err := manager.Close(session.ID, true); err != nil {
				t.Fatal(err)
			}
			manager.CloseAll()
			if manager.NativeStorageMetrics() != beforeClose || hashSortSource(t, path) != before {
				t.Fatal("close lost metrics or changed source")
			}
			if entries, err := os.ReadDir(cache); err != nil || len(entries) != 0 {
				t.Fatal("owned files remain", entries, err)
			}
			fresh := NewManagerWithNativeStorageMetrics()
			defer fresh.CloseAll()
			assertManagerNativeMetrics(t, fresh, 0)
		})
	}
}

func TestNativeStorageMetricsRetainCancelledAndRetiredSorts(t *testing.T) {
	for _, operation := range []string{"cancel", "replace", "close", "close-all"} {
		t.Run(operation, func(t *testing.T) {
			cache := t.TempDir()
			t.Setenv("TMPDIR", cache)
			manager := NewManagerWithNativeStorageMetrics()
			defer manager.CloseAll()
			manager.indexSlots <- struct{}{}
			defer func() { <-manager.indexSlots }()
			session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			start := func(descending bool) LargeSortStatus {
				t.Helper()
				job, err := manager.StartLargeSort(context.Background(), session.ID, 1,
					LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: descending}}})
				if err != nil {
					t.Fatal(err)
				}
				deadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					job, err = manager.LargeSortStatus(job.QueryIdentity)
					if err != nil || job.State != "running" {
						t.Fatal(job, err)
					}
					if job.Phase == "scanning" {
						return job
					}
					time.Sleep(time.Millisecond)
				}
				t.Fatal("sort did not enter held scan")
				return job
			}
			job := start(false)
			engines := uint64(1)
			if operation == "replace" {
				job = start(true)
				engines++
			}
			switch operation {
			case "cancel", "replace":
				status, err := manager.CancelLargeSort(job.QueryIdentity)
				if err != nil || status.State != "cancelled" || status.Result != nil {
					t.Fatal(status, err)
				}
			case "close":
				if _, err := manager.Close(session.ID, true); err != nil {
					t.Fatal(err)
				}
			case "close-all":
				manager.CloseAll()
			}
			metric := assertManagerNativeMetrics(t, manager, engines)
			manager.CloseAll()
			if metric != manager.NativeStorageMetrics() {
				t.Fatal("cleanup double-counted retired engines")
			}
			if entries, err := os.ReadDir(cache); err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
		})
	}
}

func TestNativeStorageMetricsDefaultAndFactoryGuard(t *testing.T) {
	plain := NewManager()
	defer plain.CloseAll()
	if plain.NativeStorageMetrics() != (queryview.NativeStorageMetrics{}) {
		t.Fatal("ordinary manager enables native profiling")
	}
	manager := NewManagerWithNativeStorageMetrics()
	defer manager.CloseAll()
	manager.newSort = func(context.Context, string, int) (*queryview.Store, error) {
		t.Error("incompatible factory was invoked")
		return nil, nil
	}
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	job, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber}}})
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	done := manager.sessions[session.ID].large.sort.done
	manager.mu.Unlock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("incompatible factory did not fail")
	}
	status, err := manager.LargeSortStatus(job.QueryIdentity)
	if err != nil || status.State != "failed" || !strings.Contains(status.Error, "production sort factory") {
		t.Fatal(status, err)
	}
	assertManagerNativeMetrics(t, manager, 0)
}
