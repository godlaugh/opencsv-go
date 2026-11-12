package document

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"io"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeFilterCellCapturesCompleteContainsLiteral(t *testing.T) {
	for _, encoding := range []csvcore.EncodingInfo{{Name: csvcore.EncodingUTF8}, {Name: csvcore.EncodingUTF16LE, HasBOM: true}} {
		t.Run(string(encoding.Name), func(t *testing.T) {
			ctx := context.Background()
			prefix := strings.Repeat("x", 5<<20) + "\u4e2d\U0001f680\n\"quoted\",%_"
			path := longQueryCSV(t, encoding, prefix)
			var additional bytes.Buffer
			writer := csv.NewWriter(&additional)
			if err := writer.WriteAll([][]string{{"204", "before" + prefix + "tail-a-after", "long"}, {"205", strings.ToUpper(prefix + "tail-a"), "long"}}); err != nil {
				t.Fatal(err)
			}
			encoding.HasBOM = false
			data, err := csvcore.EncodeFromUTF8(additional.Bytes(), encoding)
			if err != nil {
				t.Fatal(err)
			}
			file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			_, err = file.Write(data)
			if err = errors.Join(err, file.Close()); err != nil {
				t.Fatal(err)
			}
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			column := 1
			for _, sensitive := range []bool{false, true} {
				if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
					t.Fatal(err)
				}
				job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
				if err != nil {
					t.Fatal(err)
				}
				sorted := waitSort(t, manager, job.QueryIdentity)
				// Descending source ID 202 is at visible row 3, not source row 3.
				ref := &LargeQueryCell{QueryIdentity: sorted.Result.QueryIdentity, Row: 3, Column: 1}
				if _, err := manager.ReadLargeCopyWindow(ctx, ref.QueryIdentity, ref.Row, 1, []int{1}, csvcore.MaxSelectedCellBytes); !errors.Is(err, csvcore.ErrSelectedCellLimit) {
					t.Fatal("copy guard", err)
				}
				status, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "contains", QueryCell: ref, Column: &column, CaseSensitive: sensitive})
				if err != nil || status.PendingSort == nil {
					t.Fatal(status, err)
				}
				finished := waitSort(t, manager, *status.PendingSort)
				want := []int64{205, 204, 202}
				if sensitive {
					want = []int64{204, 202}
				}
				assertSortedMap(t, manager, *finished.Result, want)
				manager.mu.Lock()
				captured := cloneLargeFilter(manager.sessions[session.ID].large.view.filter)
				manager.mu.Unlock()
				if captured.QueryCell != nil || captured.Query != prefix+"tail-a" || captured.CaseSensitive != sensitive {
					t.Fatal("reference persisted or literal changed")
				}
				if ref.QueryIdentity != sorted.Result.QueryIdentity {
					t.Fatal("caller reference mutated")
				}
				if _, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{QueryCell: ref}); !errors.Is(err, ErrQueryIdentity) {
					t.Fatal("old view seed accepted", err)
				}
				// The captured condition still means the literal after its input view retires.
				if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
					t.Fatal(err)
				}
				replay, err := manager.StartLargeFilter(ctx, session.ID, 1, *captured)
				if err != nil {
					t.Fatal(err)
				}
				replay = waitView(t, manager, replay.QueryIdentity, func(s LargeViewStatus) bool { return s.State == "ready" })
				copy, err := manager.ReadLargeCopyWindow(ctx, replay.QueryIdentity, 0, int(replay.Rows), []int{0}, 50)
				wantRows := [][]string{{"202"}, {"204"}, {"205"}}
				if sensitive {
					wantRows = wantRows[:2]
				}
				if err != nil || !reflect.DeepEqual(copy.Rows, wantRows) {
					t.Fatal(copy.Rows, err)
				}
			}
			if hashSortSource(t, path) != before {
				t.Fatal("source changed")
			}
		})
	}
}

func TestLargeFilterCellInvalidInputsPreserveView(t *testing.T) {
	ctx := context.Background()
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	view, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*LargeFilterOptions){
		func(o *LargeFilterOptions) { o.QueryCell.DocumentID = "other" },
		func(o *LargeFilterOptions) { o.QueryCell.Generation++ },
		func(o *LargeFilterOptions) { o.QueryCell.Worksheet = "wrong" },
		func(o *LargeFilterOptions) { o.QueryCell.ViewVersion++ },
		func(o *LargeFilterOptions) { o.QueryCell.JobID++ },
		func(o *LargeFilterOptions) { o.QueryCell.Row = -1 },
		func(o *LargeFilterOptions) { o.QueryCell.Row = int(view.Rows) },
		func(o *LargeFilterOptions) { o.QueryCell.Column = -1 },
		func(o *LargeFilterOptions) { o.QueryCell.Column = 999 },
		func(o *LargeFilterOptions) { o.Mode = "values" },
		func(o *LargeFilterOptions) { o.Query = "also a literal" },
		func(o *LargeFilterOptions) { o.Expression = "id > 0" },
		func(o *LargeFilterOptions) { o.Values = []string{"other"} },
		func(o *LargeFilterOptions) { o.IncludeBlank = true },
		func(o *LargeFilterOptions) { o.ExcludeValues = true },
	} {
		options := LargeFilterOptions{QueryCell: &LargeQueryCell{QueryIdentity: view.QueryIdentity, Row: 0, Column: 1}}
		change(&options)
		if _, err := manager.StartLargeFilter(ctx, session.ID, 1, options); err == nil {
			t.Fatal("invalid seed accepted", options)
		}
		if _, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0}}, Filter: &options}); err == nil {
			t.Fatal("invalid combined seed accepted", options)
		}
		after, err := manager.CurrentLargeView(session.ID, 1)
		if err != nil || after.QueryIdentity != view.QueryIdentity || after.Active {
			t.Fatal(after, err)
		}
	}
}

func TestLargeFilterCellWorkbookSheetIdentity(t *testing.T) {
	ctx := context.Background()
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	view, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	column := 8
	options := LargeFilterOptions{Column: &column, QueryCell: &LargeQueryCell{QueryIdentity: view.QueryIdentity, Row: 299, Column: 8}}
	status, err := manager.StartLargeFilter(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	status = waitView(t, manager, status.QueryIdentity, func(s LargeViewStatus) bool { return s.State == "ready" })
	window, err := manager.ReadLargeViewWindow(ctx, status.QueryIdentity, 0, 1)
	if err != nil || status.Rows != 1 || !reflect.DeepEqual(window.SourceRows, []int{300}) || window.Rows[0][8] != "CR\r\nLF" {
		t.Fatal(window, err)
	}
	if _, err := manager.SwitchWorksheetContext(ctx, session.ID, 1, "Other", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.StartLargeFilter(ctx, session.ID, 2, options); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old sheet seed admitted", err)
	}
}

func TestLargeFilterCellBlockedReadLifecycle(t *testing.T) {
	for _, action := range []string{"request", "filter", "sort", "retry", "close", "stale"} {
		t.Run(action, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			manager := largeTestManager(t)
			path := largeTestFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			view, err := manager.CurrentLargeView(session.ID, 1)
			if err != nil {
				t.Fatal(err)
			}
			created := make(chan *heldWindowReader, 1)
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				created <- reader
				return reader
			}
			done := make(chan error, 1)
			go func() {
				_, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{QueryCell: &LargeQueryCell{QueryIdentity: view.QueryIdentity, Row: 0, Column: 1}})
				done <- err
			}()
			var reader *heldWindowReader
			select {
			case reader = <-created:
			case <-time.After(time.Second):
				t.Fatal("seed read not started")
			}
			select {
			case <-reader.entered:
			case <-time.After(time.Second):
				t.Fatal("seed read not blocked")
			}
			switch action {
			case "request":
				cancel()
			case "filter":
				_, err = manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "absent"})
				close(reader.release)
			case "sort":
				var job LargeSortStatus
				job, err = manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber}}})
				if err == nil {
					waitSort(t, manager, job.QueryIdentity)
				}
				close(reader.release)
			case "retry":
				_, err = manager.RetryIndexContext(ctx, session.ID, 1)
			case "close":
				_, err = manager.Close(session.ID, true)
			case "stale":
				changed := time.Now().Add(time.Second)
				if err = os.Chtimes(path, changed, changed); err == nil {
					_, err = manager.IndexStatus(session.ID)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) && !errors.Is(err, ErrQueryIdentity) && !errors.Is(err, ErrIndexGeneration) && !errors.Is(err, ErrLargeSourceStale) {
					t.Fatal("late seed accepted", err)
				}
			case <-time.After(time.Second):
				t.Fatal("seed reader did not join")
			}
			if _, err := reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("seed file retained", err)
			}
		})
	}
}
