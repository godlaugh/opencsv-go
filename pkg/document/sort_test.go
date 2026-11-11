package document

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestManagerExactSortInputOrderAndEdits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "precise.csv")
	data := "id,value,group\n1,9007199254740993,A\n2,9007199254740992,A\n3,1.0000000000000000002,B\n4,1.0000000000000000001,B\n5,001,A\n6,1.0,A\n7,,C\n8\n"
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{IndexRows: -1, HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		keys []SortKey
		want []string
	}{
		{[]SortKey{{Column: 0, Mode: SortNumber, Descending: true}}, []string{"8", "7", "6", "5", "4", "3", "2", "1"}},
		{[]SortKey{{Column: 1, Mode: SortNumber}}, []string{"6", "5", "4", "3", "2", "1", "8", "7"}},
		{[]SortKey{{Column: 2, Mode: SortText}, {Column: 1, Mode: SortNumber, Descending: true}}, []string{"1", "2", "6", "5", "3", "4", "7", "8"}},
	} {
		if _, err := manager.Sort(session.ID, SortOptions{Keys: step.keys}); err != nil {
			t.Fatal(err)
		}
		assertSortedIDs(t, manager, session.ID, step.want)
	}
	groupColumn := 2
	if count, err := manager.FilterContains(session.ID, FilterOptions{Query: "B", Column: &groupColumn}); err != nil || count != 2 {
		t.Fatalf("filter rows=%d, err=%v", count, err)
	}
	if err := manager.Edit(session.ID, 4, 1, "9007199254740994"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Sort(session.ID, SortOptions{Column: 1, Numeric: true, Descending: true}); err != nil {
		t.Fatal(err)
	}
	assertSortedIDs(t, manager, session.ID, []string{"4", "3"})
	window, err := manager.Window(session.ID, 0, 10)
	if err != nil || !slices.Equal(window.SourceRows, []int{4, 3}) || window.Rows[0][1] != "9007199254740994" {
		t.Fatalf("edited sorted window = %+v, err=%v", window, err)
	}
	for _, options := range []SortOptions{
		{Mode: "invalid"}, {Column: -1}, {Keys: make([]SortKey, 65)},
		{Keys: []SortKey{{Column: 0}, {Column: 1, Mode: "invalid"}}},
	} {
		if _, err := manager.Sort(session.ID, options); err == nil {
			t.Fatalf("invalid sort admitted: %+v", options)
		}
		assertSortedIDs(t, manager, session.ID, []string{"4", "3"})
	}
	if _, err := manager.ClearView(session.ID); err != nil {
		t.Fatal(err)
	}
	window, err = manager.Window(session.ID, 0, 9)
	if err != nil || len(window.Rows) != 9 || window.Rows[5][1] != "001" || window.Rows[6][1] != "1.0" {
		t.Fatalf("source values were rewritten: %+v, err=%v", window, err)
	}
	unchanged, err := os.ReadFile(path)
	if err != nil || string(unchanged) != data {
		t.Fatalf("query/edit changed the original without saving: %v", err)
	}
}

func TestManagerSortMissingValuesWithoutHeader(t *testing.T) {
	path := filepath.Join(t.TempDir(), "no-header.csv")
	if err := os.WriteFile(path, []byte("100,2\n200\n300,\n400,01\n500,1.0\n600,0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	header := false
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{IndexRows: -1, HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		descending bool
		want       []string
	}{
		{false, []string{"600", "400", "500", "100", "200", "300"}},
		{true, []string{"100", "400", "500", "600", "200", "300"}},
	} {
		if _, err := manager.Sort(session.ID, SortOptions{Column: 1, Mode: SortAuto, Descending: step.descending}); err != nil {
			t.Fatal(err)
		}
		assertSortedIDs(t, manager, session.ID, step.want)
	}
	if _, err := manager.Sort(session.ID, SortOptions{Column: 5, Mode: SortNumber}); err != nil {
		t.Fatal(err)
	}
	assertSortedIDs(t, manager, session.ID, []string{"100", "400", "500", "600", "200", "300"})
}
