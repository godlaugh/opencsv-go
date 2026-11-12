package document

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeCopySourceFilterSortAndGenerations(t *testing.T) {
	for _, encoding := range []csvcore.EncodingInfo{{Name: csvcore.EncodingUTF8}, {Name: csvcore.EncodingUTF16LE, HasBOM: true}} {
		t.Run(string(encoding.Name), func(t *testing.T) {
			path := largeFilterFixture(t)
			if encoding.Name != csvcore.EncodingUTF8 {
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				raw, err = csvcore.EncodeFromUTF8(raw, encoding)
				if err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(path, raw, 0600); err != nil {
					t.Fatal(err)
				}
			}
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			ctx := context.Background()
			status, err := manager.CurrentLargeView(session.ID, 1)
			if err != nil {
				t.Fatal(err)
			}
			check := func(identity QueryIdentity, start int, sources []int) {
				t.Helper()
				result, err := manager.ReadLargeCopyWindow(ctx, identity, start, len(sources), []int{1, 0, 19}, 4096)
				if err != nil || result.Status.QueryIdentity != identity || !reflect.DeepEqual(result.SourceRows, sources) || !reflect.DeepEqual(result.Columns, []int{1, 0, 19}) {
					t.Fatal(result, err)
				}
				var bytes int64
				for i, source := range sources {
					want := []string{"group_" + strconv.Itoa(source%4), strconv.Itoa(source), ""}
					if !reflect.DeepEqual(result.Rows[i], want) {
						t.Fatal(result.Rows[i], want)
					}
					bytes += int64(len(want[0]) + len(want[1]))
				}
				if result.Bytes != bytes {
					t.Fatal(result.Bytes, bytes)
				}
			}
			check(status.QueryIdentity, 0, []int{1, 2, 3})
			filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "sql", Expression: "CAST(id AS number) >= 99980"})
			if err != nil {
				t.Fatal(err)
			}
			filtered := waitView(t, manager, filter.QueryIdentity, func(s LargeViewStatus) bool { return s.State == "ready" })
			check(filtered.QueryIdentity, 19, []int{99999, 100000})
			if _, err = manager.ReadLargeCopyWindow(ctx, status.QueryIdentity, 0, 1, []int{0}, 10); !errors.Is(err, ErrQueryIdentity) {
				t.Fatal("old view copied", err)
			}
			sort, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
			if err != nil {
				t.Fatal(err)
			}
			sorted := waitSort(t, manager, sort.QueryIdentity)
			check(sorted.Result.QueryIdentity, 0, []int{100000, 99999, 99998})
			if _, err = manager.ReadLargeCopyWindow(ctx, sorted.Result.QueryIdentity, 20, 2, []int{0}, 20); !errors.Is(err, ErrIncompleteSource) {
				t.Fatal("partial copy accepted", err)
			}
			if _, err = manager.ReadLargeCopyWindow(ctx, sorted.Result.QueryIdentity, 0, 1, []int{0}, 5); !errors.Is(err, csvcore.ErrSelectedCellLimit) {
				t.Fatal("budget ignored", err)
			}
			if _, err = manager.RetryIndexContext(ctx, session.ID, 1); err != nil {
				t.Fatal(err)
			}
			if _, err = manager.ReadLargeCopyWindow(ctx, sorted.Result.QueryIdentity, 0, 1, []int{0}, 10); !errors.Is(err, ErrIndexGeneration) {
				t.Fatal("old generation copied", err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			status, err = manager.CurrentLargeView(session.ID, 2)
			if err != nil {
				t.Fatal(err)
			}
			if hashSortSource(t, path) != before {
				t.Fatal("copy changed source")
			}
			changed := time.Now().Add(time.Second)
			if err = os.Chtimes(path, changed, changed); err != nil {
				t.Fatal(err)
			}
			if _, err = manager.ReadLargeCopyWindow(ctx, status.QueryIdentity, 0, 1, []int{0}, 10); !errors.Is(err, ErrLargeSourceStale) {
				t.Fatal("stale source copied", err)
			}
		})
	}
}

func TestLargeCopyWorkbookSparseCellsAndWorksheetIdentity(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	view, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.ReadLargeCopyWindow(context.Background(), view.QueryIdentity, 300, 1, []int{8, 0, 19}, 9)
	if err != nil || !reflect.DeepEqual(result.Rows, [][]string{{"CR\r\nLF", "300", ""}}) || result.Bytes != 9 {
		t.Fatal(result, err)
	}
	if _, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Other", 1); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ReadLargeCopyWindow(context.Background(), view.QueryIdentity, 0, 1, []int{0}, 10); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("old sheet copied", err)
	}
}

func TestLargeCopyWorkbookRowBeyondWholeWindowBudget(t *testing.T) {
	for _, shortRows := range []int{0, 199} {
		t.Run(fmt.Sprint(shortRows), func(t *testing.T) { testWideWorkbookDisplayAndCopy(t, shortRows) })
	}
}

func testWideWorkbookDisplayAndCopy(t *testing.T, shortRows int) {
	path := filepath.Join(t.TempDir(), "wide.xlsx")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	for _, part := range []struct{ name, value string }{
		{"xl/workbook.xml", `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Wide" sheetId="1" r:id="r1"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>`},
		{"xl/media/unused", strings.Repeat("p", 2<<20)},
	} {
		writer, err := archive.Create(part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(writer, part.value); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := archive.Create("xl/worksheets/sheet1.xml")
	if err != nil {
		t.Fatal(err)
	}
	write := func(value string) {
		t.Helper()
		if _, err := io.WriteString(writer, value); err != nil {
			t.Fatal(err)
		}
	}
	write(`<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>id</t></is></c></row>`)
	for row := 2; row <= shortRows+1; row++ {
		write(fmt.Sprintf(`<row r="%d"><c><v>%d</v></c></row>`, row, row-1))
	}
	write(fmt.Sprintf(`<row r="%d">`, shortRows+2))
	for col := 0; col < 256; col++ {
		value := strings.Repeat("x", 32767)
		if col == 0 {
			value = "last-row"
		} else if col == 255 {
			value = "tail"
		}
		write(`<c t="inlineStr"><is><t>` + value + `</t></is></c>`)
	}
	write(`</row></sheetData></worksheet>`)
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	before := hashSortSource(t, path)
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil || session.LargeRead == nil {
		t.Fatal(session, err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	if _, err = manager.ReadLargeWindow(context.Background(), session.ID, 1, shortRows+1, 1); !errors.Is(err, csvcore.ErrIndexWindowLimit) {
		t.Fatal("full-value transport budget must remain unchanged", err)
	}
	shown, err := manager.ReadLargeDisplayWindow(context.Background(), session.ID, 1, shortRows+1, 1)
	if err != nil || len(shown.Rows) != 1 || len(shown.Rows[0]) != 256 || shown.Rows[0][255] != "tail" || len(shown.TruncatedCells) != 254 {
		t.Fatal("wide worksheet display", err)
	}
	if shortRows == 0 && (len(session.Document.Preview) != 2 || len(session.Document.PreviewTruncated) != 254) {
		t.Fatal("first wide worksheet row missing from preview")
	}
	view, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	copy, err := manager.ReadLargeCopyWindow(context.Background(), view.QueryIdentity, shortRows, 1, []int{255, 0}, 12)
	if err != nil || !reflect.DeepEqual(copy.Rows, [][]string{{"tail", "last-row"}}) || copy.Bytes != 12 || copy.SourceRows[0] != shortRows+1 {
		t.Fatal(copy, err)
	}
	column := 255
	search, err := manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "tail", Column: &column, WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	found := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	page, err := manager.LargeSearchPage(context.Background(), found.QueryIdentity, 0, 10)
	if err != nil || found.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != shortRows+1 || page.Matches[0].Col != 255 {
		t.Fatal("whole wide worksheet row must be queryable", found, page, err)
	}
	filter, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "tail", Column: &column})
	if err != nil {
		t.Fatal(err)
	}
	filtered := waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.TotalFinal })
	if filtered.Rows != 1 {
		t.Fatal(filtered)
	}
	job, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: SortText}}})
	if err != nil {
		t.Fatal(err)
	}
	sorted := waitSort(t, manager, job.QueryIdentity)
	assertSortedMap(t, manager, *sorted.Result, []int64{int64(shortRows + 1)})
	mapped, err := manager.ReadLargeViewDisplayWindow(context.Background(), sorted.Result.QueryIdentity, 0, 1)
	if err != nil || len(mapped.Rows) != 1 || mapped.SourceRows[0] != shortRows+1 || mapped.Rows[0][255] != "tail" || len(mapped.TruncatedCells) != 254 {
		t.Fatal("sorted wide display", err)
	}
	search, err = manager.StartLargeSearch(context.Background(), session.ID, 1, FindOptions{Query: "tail", Column: &column, WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	found = waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	page, err = manager.LargeSearchPage(context.Background(), found.QueryIdentity, 0, 10)
	if err != nil || len(page.Matches) != 1 || page.Matches[0].ViewRow == nil || *page.Matches[0].ViewRow != 0 {
		t.Fatal("sorted worksheet tail match", page, err)
	}
	if hashSortSource(t, path) != before {
		t.Fatal("copy modified workbook")
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
}

func TestLargeCopyLifecycleJoinsBlockedSource(t *testing.T) {
	for _, action := range []string{"request", "filter", "cancel", "retry", "encoding", "close", "stale"} {
		t.Run(action, func(t *testing.T) {
			manager := largeTestManager(t)
			path := largeTestFixture(t)
			indexes := holdIndexFiles(manager)
			created := make(chan *heldWindowReader, 1)
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				created <- reader
				return reader
			}
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			_ = nextHeldFile(t, indexes)
			view, err := manager.CurrentLargeView(session.ID, 1)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() {
				_, err := manager.ReadLargeCopyWindow(ctx, view.QueryIdentity, 0, 1, []int{0}, 100)
				done <- err
			}()
			var reader *heldWindowReader
			select {
			case reader = <-created:
			case <-time.After(time.Second):
				t.Fatal("reader did not start")
			}
			select {
			case <-reader.entered:
			case <-time.After(time.Second):
				t.Fatal("reader did not block")
			}
			start := time.Now()
			switch action {
			case "request":
				cancel()
			case "filter":
				_, err = manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "absent"})
				close(reader.release)
			case "cancel":
				_, err = manager.CancelIndex(session.ID, 1)
			case "retry":
				_, err = manager.RetryIndexContext(ctx, session.ID, 1)
			case "encoding":
				_, err = manager.ReopenLargeEncodingContext(ctx, session.ID, 1, "utf-8")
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
			case err = <-done:
				if !errors.Is(err, context.Canceled) && !errors.Is(err, ErrIndexGeneration) && !errors.Is(err, ErrLargeSourceStale) && !errors.Is(err, ErrQueryIdentity) {
					t.Fatal("late copy escaped", err)
				}
			case <-time.After(time.Second):
				t.Fatal("copy reader remained live")
			}
			if time.Since(start) >= time.Second {
				t.Fatal("copy cancellation took too long")
			}
			if _, err = reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("copy source remained open", err)
			}
		})
	}
}
