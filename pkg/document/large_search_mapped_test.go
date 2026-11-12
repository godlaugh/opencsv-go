package document

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestLargeMappedSearchSourceScanCancellationAndRetirement(t *testing.T) {
	for _, operation := range []string{"cancel", "clear", "close", "replace", "source-change"} {
		t.Run(operation, func(t *testing.T) {
			cache := t.TempDir()
			t.Setenv("TMPDIR", cache)
			manager := largeTestManager(t)
			path := largeFilterFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			sort, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
			if err != nil {
				t.Fatal(err)
			}
			waitSort(t, manager, sort.QueryIdentity)
			created := make(chan *heldWindowReader, 1)
			var opens atomic.Int32
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				if opens.Add(1) != 2 {
					return file
				}
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				created <- reader
				return reader
			}
			column := 2
			search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Column: &column})
			if err != nil {
				t.Fatal(err)
			}
			var held *heldWindowReader
			select {
			case held = <-created:
			case <-time.After(5 * time.Second):
				t.Fatal("search did not enter physical source scan")
			}
			select {
			case <-held.entered:
			case <-time.After(time.Second):
				t.Fatal("source scan did not block")
			}
			manager.mu.Lock()
			worker := manager.sessions[session.ID].large.search
			partial := worker.status
			manager.mu.Unlock()
			if partial.Matches != 1024 || partial.ProcessedRows != 1024 || partial.Phase != "scanning-source" || partial.TotalFinal {
				t.Fatal("sorted prefix lost its provisional meaning", partial)
			}
			started := time.Now()
			switch operation {
			case "cancel":
				var status SearchStatus
				status, err = manager.CancelLargeSearch(search.QueryIdentity)
				if err == nil && (status.State != "cancelled" || status.Matches != 1024 || status.TotalFinal) {
					t.Fatal(status)
				}
			case "clear":
				_, err = manager.ClearLargeView(session.ID, 1)
			case "close":
				_, err = manager.Close(session.ID, true)
			case "replace":
				_, err = manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "absent", Column: &column})
			case "source-change":
				var file *os.File
				file, err = os.OpenFile(path, os.O_WRONLY, 0600)
				if err == nil {
					_, err = file.WriteAt([]byte("ID"), 0)
					err = errors.Join(err, file.Close())
				}
				if err == nil {
					_, err = manager.IndexStatus(session.ID)
				}
			}
			if err != nil {
				t.Fatal(operation, err)
			}
			select {
			case <-worker.done:
			case <-time.After(time.Second):
				t.Fatal("retired physical scan did not terminate")
			}
			if time.Since(started) > time.Second || worker.status.TotalFinal {
				t.Fatal("retirement did not join promptly", operation, worker.status)
			}
			if _, err := held.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("retired scan retained its source descriptor", err)
			}
			if operation == "replace" {
				manager.mu.Lock()
				identity := manager.sessions[session.ID].large.search.status.QueryIdentity
				manager.mu.Unlock()
				ready := waitSearch(t, manager, identity, func(status SearchStatus) bool { return status.TotalFinal })
				if ready.Matches != 0 || ready.JobID == search.JobID {
					t.Fatal("replacement inherited old matches", ready)
				}
			}
			paths, err := filepath.Glob(filepath.Join(cache, "opencsv-mapped-search-*"))
			if err != nil || len(paths) != 0 {
				t.Fatal("retired search left native scratch", paths, err)
			}
			if operation != "cancel" {
				if _, err := manager.LargeSearchStatus(search.QueryIdentity); err == nil {
					t.Fatal("retired identity still addressed the old search")
				}
			}
		})
	}
}

func TestLargeMappedSearchQueuedPrefixCancelsWithoutNativeAllocation(t *testing.T) {
	cache := t.TempDir()
	t.Setenv("TMPDIR", cache)
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	sort, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber}}})
	if err != nil {
		t.Fatal(err)
	}
	waitSort(t, manager, sort.QueryIdentity)
	manager.sortSlots <- struct{}{}
	held := true
	defer func() {
		if held {
			<-manager.sortSlots
		}
	}()
	options := FindOptions{Query: "read-only-value"}
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	partial := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.Phase == "queued" })
	if partial.Matches != 1024 || partial.TotalFinal || partial.SourceRowsScanned != 0 {
		t.Fatal("queued search lost its usable prefix", partial)
	}
	paths, err := filepath.Glob(filepath.Join(cache, "opencsv-mapped-search-*"))
	if err != nil || len(paths) != 0 {
		t.Fatal("queued search allocated another native engine", paths, err)
	}
	started := time.Now()
	cancelled, err := manager.CancelLargeSearch(search.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || time.Since(started) > time.Second || len(manager.sortSlots) != 1 {
		t.Fatal("queued cancellation did not join or stole another worker's slot", cancelled, err)
	}
	<-manager.sortSlots
	held = false
	search, err = manager.StartLargeSearch(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	ready := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	if ready.Matches != largeTestRows || ready.SourceRowsScanned != largeTestRows+1 || len(manager.sortSlots) != 0 {
		t.Fatal("retry retained a native slot or lost results", ready)
	}
}

func TestLargeMappedSearchCSVAndWorkbookMatchingSemantics(t *testing.T) {
	const count = 10000
	for _, format := range []string{"csv", "csv-no-header", "xlsx"} {
		t.Run(format, func(t *testing.T) {
			header := format != "csv-no-header"
			sourceRow := func(id int) int {
				if header {
					return id
				}
				return id - 1
			}
			records := [][]string{{"id", "label", "note"}}
			padding := strings.Repeat("x", 1100)
			for row := 1; row <= count; row++ {
				label := "\u4e2d\u6587 needle"
				if row%2 == 0 {
					label = "\u4e2d\u6587 Needle"
				}
				records = append(records, []string{strconv.Itoa(row), label, label + padding})
			}
			var data []byte
			var err error
			extension := "csv"
			if format == "xlsx" {
				extension = "xlsx"
				data, err = xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{{Name: "Data", Records: records},
					{Name: "Other", Records: [][]string{{"id", "label"}, {"1", "other-sheet"}}}})
			} else {
				var buffer bytes.Buffer
				writer := csv.NewWriter(&buffer)
				if !header {
					records = records[1:]
				}
				err = writer.WriteAll(records)
				data = buffer.Bytes()
			}
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "mapped's?source."+extension)
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
			if err != nil || session.LargeRead == nil {
				t.Fatal("fixture did not use large-file workflow", err)
			}
			ctx := context.Background()
			sortTo := func(limit int) {
				t.Helper()
				options := LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}}
				if limit != count {
					options.Filter = &LargeFilterOptions{Mode: "sql", Expression: fmt.Sprintf("CAST(c1 AS number) <= %d", limit)}
				}
				job, err := manager.StartLargeSort(ctx, session.ID, 1, options)
				if err != nil {
					t.Fatal(err)
				}
				ready := waitSort(t, manager, job.QueryIdentity)
				if ready.Rows != int64(limit) {
					t.Fatal("sort/filter row count differs", ready)
				}
			}
			sortTo(count)
			column, idColumn := 1, 0
			scoped := []Cell{{Row: sourceRow(1), Col: 1}, {Row: sourceRow(1234), Col: 2}, {Row: sourceRow(count), Col: 1}}
			cases := []struct {
				name    string
				options FindOptions
				matches func(int, int) bool
			}{
				{"unicode-all-columns", FindOptions{Query: "\u4e2d\u6587"}, func(_, col int) bool { return col == 1 || col == 2 }},
				{"regex", FindOptions{Query: "(?i)^\u4e2d\u6587 needle$", Regex: true}, func(_, col int) bool { return col == 1 }},
				{"case-and-column", FindOptions{Query: "\u4e2d\u6587 Needle", Column: &column, WholeCell: true, CaseSensitive: true}, func(id, col int) bool { return id%2 == 0 && col == 1 }},
				{"folded-whole-cell", FindOptions{Query: "\u4e2d\u6587 needle", WholeCell: true}, func(_, col int) bool { return col == 1 }},
				{"source-cell-scope", FindOptions{Query: "\u4e2d\u6587", Cells: scoped}, func(id, col int) bool {
					return (id == 1 || id == count) && col == 1 || id == 1234 && col == 2
				}},
				{"empty-column", FindOptions{Query: "\u4e2d\u6587", Column: &idColumn}, func(_, _ int) bool { return false }},
			}
			check := func(t *testing.T, limit int, options FindOptions, matches func(int, int) bool, mapped bool) SearchStatus {
				t.Helper()
				started, err := manager.StartLargeSearch(ctx, session.ID, 1, options)
				if err != nil {
					t.Fatal(err)
				}
				ready := waitSearch(t, manager, started.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
				if ready.ProcessedRows != limit || (ready.SourceRowsScanned > 0) != mapped || ready.Phase != "complete" {
					t.Fatal("wrong scan strategy or final progress", ready)
				}
				manager.mu.Lock()
				log := manager.sessions[session.ID].large.search.log
				manager.mu.Unlock()
				var expected int64
				var page []int64
				position := 0
				for id := limit; id > 0; id-- {
					for col := 0; col < 3; col++ {
						if !matches(id, col) {
							continue
						}
						if position == len(page) {
							page, err = log.Window(ctx, ready.Matches, expected, 4096)
							if err != nil {
								t.Fatal(err)
							}
							position = 0
						}
						if len(page)-position < 3 || page[position] != int64(sourceRow(id)) || page[position+1] != int64(col) || page[position+2] != int64(limit-id) {
							t.Fatal("complete match coordinates differ", id, col, page[position:min(len(page), position+3)])
						}
						position += 3
						expected++
					}
				}
				if ready.Matches != expected {
					t.Fatal("wrong total matches", ready, expected)
				}
				for _, offset := range []int64{0, 10001, max(0, expected-1)} {
					if offset >= expected {
						continue
					}
					page, err := manager.LargeSearchPage(ctx, started.QueryIdentity, offset, 1)
					end := 2
					if options.WholeCell || options.Regex {
						end = 9
					}
					if err != nil || len(page.Matches) != 1 || len(page.Matches[0].Ranges) != 1 || page.Matches[0].Ranges[0] != (TextRange{Start: 0, End: end}) {
						t.Fatal("match preview or highlights differ", page, err)
					}
				}
				return ready
			}
			for _, sample := range cases {
				t.Run(sample.name, func(t *testing.T) { check(t, count, sample.options, sample.matches, true) })
			}
			for _, limit := range []int{count / 2, count / 4} {
				sortTo(limit)
				check(t, limit, FindOptions{Query: "\u4e2d\u6587", Column: &column}, func(_, col int) bool { return col == 1 }, limit == count/2)
			}
			whole, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "\u4e2d\u6587", Column: &column, Scope: SearchSource})
			if err != nil {
				t.Fatal(err)
			}
			whole = waitSearch(t, manager, whole.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
			page, err := manager.LargeSearchPage(ctx, whole.QueryIdentity, count-1, 1)
			if err != nil || whole.Matches != count || len(page.Matches) != 1 || page.Matches[0].Row != sourceRow(count) || page.Matches[0].ViewRow != nil {
				t.Fatal("whole-source search inherited the filtered view", page, whole, err)
			}
			if format == "xlsx" {
				if _, err := manager.SwitchWorksheetContext(ctx, session.ID, 1, "Other", 0); err != nil {
					t.Fatal(err)
				}
				if _, err := manager.LargeSearchStatus(whole.QueryIdentity); err == nil {
					t.Fatal("old sheet search remained accessible")
				}
			}
			if hashSortSource(t, path) != before {
				t.Fatal("queries mutated the source")
			}
		})
	}
}
