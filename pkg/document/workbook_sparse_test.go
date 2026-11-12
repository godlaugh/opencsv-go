package document

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestSmallWorkbookBlankRowsPreserveEditAndSaveCoordinates(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sparse.xlsx")
	data, err := xlsx.EncodeWorkbook([][]string{{"value"}, nil, {"one"}, {""}, nil, {"two"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	defer manager.CloseAll()
	header := true
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"value"}, {""}, {"one"}, {""}, {""}, {"two"}}
	window, err := manager.Window(session.ID, 0, 10)
	if err != nil || !reflect.DeepEqual(window.Rows, want) || !reflect.DeepEqual(window.SourceRows, []int{0, 1, 2, 3, 4, 5}) {
		t.Fatal(window, err)
	}
	if err := manager.Edit(session.ID, 5, 0, "changed"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Save(session.ID, "", false); err != nil {
		t.Fatal(err)
	}
	want[5][0] = "changed"
	saved, err := xlsx.DecodeFile(path)
	if err != nil || !reflect.DeepEqual(saved, want) {
		t.Fatal("save moved the edit to a different source row", saved, err)
	}
}
