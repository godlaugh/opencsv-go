package document

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func longQueryCSV(t *testing.T, encoding csvcore.EncodingInfo, prefix string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "long-records.csv")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	buffer := bufio.NewWriter(file)
	bom, err := csvcore.EncodeFromUTF8(nil, encoding)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = buffer.Write(bom); err != nil {
		t.Fatal(err)
	}
	encoding.HasBOM = false
	write := func(record []string) {
		t.Helper()
		var row bytes.Buffer
		if err := csv.NewWriter(&row).WriteAll([][]string{record}); err != nil {
			t.Fatal(err)
		}
		data, err := csvcore.EncodeFromUTF8(row.Bytes(), encoding)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := buffer.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	write([]string{"id", "value", "tag"})
	for row := 1; row <= 200; row++ {
		write([]string{strconv.Itoa(row), "short", "ordinary"})
	}
	for i, suffix := range []string{"tail-c", "tail-a", "tail-b"} {
		write([]string{strconv.Itoa(201 + i), prefix + suffix, "long"})
	}
	if err := buffer.Flush(); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLongCSVCompleteQueryValuesBeyondTransportBudget(t *testing.T) {
	for _, encoding := range []csvcore.EncodingInfo{{Name: csvcore.EncodingUTF8}, {Name: csvcore.EncodingUTF16LE, HasBOM: true}} {
		t.Run(string(encoding.Name), func(t *testing.T) {
			ctx := context.Background()
			prefix := strings.Repeat("x", 5<<20) + "\u4e2d\U0001f680\n\"quoted\","
			path := longQueryCSV(t, encoding, prefix)
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil || session.LargeRead == nil {
				t.Fatal("ordinary large path open", err)
			}
			ready := waitIndexState(t, manager, session.ID, "ready")
			if !ready.TotalRowsFinal || ready.IndexedRows != 204 {
				t.Fatal("long rows were not indexed completely", ready)
			}
			if _, err := manager.ReadLargeWindow(ctx, session.ID, 1, 201, 1); !errors.Is(err, csvcore.ErrIndexWindowLimit) {
				t.Fatal("whole-row transport budget changed", err)
			}
			column := 1
			checkSearch := func(expectedView *int) {
				t.Helper()
				search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "tail-c", Column: &column, CaseSensitive: true})
				if err != nil {
					t.Fatal(err)
				}
				found := waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
				page, err := manager.LargeSearchPage(ctx, found.QueryIdentity, 0, 10)
				if err != nil || found.Matches != 1 || len(page.Matches) != 1 {
					t.Fatal("complete tail match", found, err)
				}
				match := page.Matches[0]
				start := len(utf16.Encode([]rune(prefix)))
				if match.Row != 201 || match.Col != 1 || !reflect.DeepEqual(match.Ranges, []TextRange{{Start: start, End: start + len("tail-c")}}) ||
					!reflect.DeepEqual(match.ViewRow, expectedView) || match.Value != "" {
					t.Fatal("locator/range differs from independent source oracle", match)
				}
				fragment, err := manager.ReadLargeCellPage(ctx, session.ID, 1, 201, 1, start-3, 32)
				if err != nil || fragment.Value != prefix[len(prefix)-3:]+"tail-c" || fragment.TotalBytes != int64(len(prefix)+len("tail-c")) || fragment.More {
					t.Fatal("tail fragment", fragment, err)
				}
			}
			checkSearch(nil)
			tag := 2
			filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "long", Column: &tag})
			if err != nil {
				t.Fatal(err)
			}
			filtered := waitView(t, manager, filter.QueryIdentity, func(status LargeViewStatus) bool { return status.TotalFinal })
			if filtered.Rows != 3 {
				t.Fatal(filtered)
			}
			job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: SortText}}})
			if err != nil {
				t.Fatal(err)
			}
			sorted := waitSort(t, manager, job.QueryIdentity)
			assertSortedMap(t, manager, *sorted.Result, []int64{202, 203, 201})
			viewRow := 2
			checkSearch(&viewRow)
			copy, err := manager.ReadLargeCopyWindow(ctx, sorted.Result.QueryIdentity, 0, 3, []int{2, 0}, 21)
			if err != nil || !reflect.DeepEqual(copy.Rows, [][]string{{"long", "202"}, {"long", "203"}, {"long", "201"}}) || copy.Bytes != 21 {
				t.Fatal("mapped selected-column copy", copy, err)
			}
			if _, err := manager.ReadLargeCopyWindow(ctx, sorted.Result.QueryIdentity, 0, 1, []int{1}, csvcore.MaxSelectedCellBytes); !errors.Is(err, csvcore.ErrSelectedCellLimit) {
				t.Fatal("oversized complete value copied", err)
			}
			cleared, err := manager.ClearLargeView(session.ID, 1)
			if err != nil || cleared.Active || cleared.Rows != 203 {
				t.Fatal(cleared, err)
			}
			copy, err = manager.ReadLargeCopyWindow(ctx, cleared.QueryIdentity, 200, 1, []int{0}, 3)
			if err != nil || !reflect.DeepEqual(copy.Rows, [][]string{{"201"}}) || copy.SourceRows[0] != 201 {
				t.Fatal("clear did not restore source coordinates", copy, err)
			}
			if hashSortSource(t, path) != before {
				t.Fatal("query modified source")
			}
			if _, err = manager.Close(session.ID, true); err != nil {
				t.Fatal(err)
			}
		})
	}
}
