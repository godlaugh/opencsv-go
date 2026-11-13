package document

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func importedStorageFixture(t *testing.T) (string, []byte) {
	t.Helper()
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "First", Records: [][]string{{"id", "value"}, {"1", "first"}}},
		{Name: "Second", Records: [][]string{{"id", "value"}, {"2", "second"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "workbook.xlsx")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path, data
}

func TestImportedWorkbookWorkingStorageLifecycle(t *testing.T) {
	for _, action := range []string{"close", "refresh", "region", "edit-undo", "save-as", "reopen-sheet"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, original := importedStorageFixture(t)
			manager := NewManager()
			defer manager.CloseAll()
			session, err := manager.OpenPath(path, SourceFile, "workbook.xlsx", csvcore.OpenOptions{SheetName: "Second"})
			if err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(session.WorkingPath)
			if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
				t.Fatal("import must own a private regular file", info, err)
			}
			wantValue := "second"
			var savedPaths []string
			for cycle := 0; cycle < 5; cycle++ {
				switch action {
				case "refresh":
					_, err = manager.Refresh(session.ID, true)
				case "region":
					_, err = manager.ReopenWorkbookRegionContext(context.Background(), session.ID, 0, []string{"raw", "ja-jp"}[cycle%2])
				case "edit-undo":
					if err = manager.Edit(session.ID, 1, 1, "changed"); err == nil {
						_, err = manager.Undo(session.ID)
					}
				case "save-as":
					savedPaths = append(savedPaths, filepath.Join(t.TempDir(), "saved.xlsx"))
					_, err = manager.Save(session.ID, savedPaths[len(savedPaths)-1], false)
				case "reopen-sheet":
					if _, err = manager.Close(session.ID, true); err == nil {
						sheet := []string{"First", "Second"}[cycle%2]
						wantValue = []string{"first", "second"}[cycle%2]
						session, err = manager.OpenPath(path, SourceFile, "workbook.xlsx", csvcore.OpenOptions{SheetName: sheet})
					}
				}
				if err != nil {
					t.Fatal(err)
				}
				window, err := manager.Window(session.ID, 1, 1)
				if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != wantValue {
					t.Fatal(window, err)
				}
				entries, err := os.ReadDir(root)
				if err != nil || len(entries) != 1 {
					t.Fatalf("cycle %d: workbook storage accumulates: %v, %v", cycle, entries, err)
				}
			}
			manager.CloseAll()
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 0 {
				t.Fatal("imported working storage survived close", entries, err)
			}
			data, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(data, original) {
				t.Fatal("original workbook changed", err)
			}
			for _, saved := range savedPaths {
				for index, sheet := range []string{"First", "Second"} {
					records, sheets, _, err := xlsx.DecodeFileWithOptions(saved, xlsx.DecodeOptions{SheetName: sheet})
					if err != nil || len(sheets) != 2 || len(records) != 2 || records[1][1] != []string{"first", "second"}[index] {
						t.Fatal("saved workbook changed or removed", records, sheets, err)
					}
				}
			}
		})
	}
}

func TestImportedWorkbookWorkingStorageSavePromotion(t *testing.T) {
	for _, target := range []string{"working-copy", "neighbor.csv", "neighbor.xlsx"} {
		t.Run(target, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, original := importedStorageFixture(t)
			manager := NewManager()
			defer manager.CloseAll()
			session, err := manager.OpenPath(path, SourceFile, "workbook.xlsx", csvcore.OpenOptions{SheetName: "Second"})
			if err != nil {
				t.Fatal(err)
			}
			output := filepath.Join(root, target)
			if target == "working-copy" {
				output = session.WorkingPath
			}
			if _, err := manager.Save(session.ID, output, false); err != nil {
				t.Fatal(err)
			}
			manager.CloseAll()
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(output) {
				t.Fatal("only the explicit save target should survive", entries, err)
			}
			if target == "neighbor.xlsx" {
				records, sheets, _, err := xlsx.DecodeFileWithOptions(output, xlsx.DecodeOptions{SheetName: "Second"})
				if err != nil || len(sheets) != 2 || len(records) != 2 || records[1][1] != "second" {
					t.Fatal(records, sheets, err)
				}
			} else if data, err := os.ReadFile(output); err != nil || string(data) != "id,value\n2,second\n" {
				t.Fatal("saved CSV changed or removed", string(data), err)
			}
			if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, original) {
				t.Fatal("original workbook changed", err)
			}
		})
	}
}

func TestImportedWorkbookWorkingStorageBorrowedPath(t *testing.T) {
	root := t.TempDir()
	t.Setenv("TMPDIR", root)
	path, _ := importedStorageFixture(t)
	borrowed := filepath.Join(root, "opencsv-xlsx-user.csv")
	data := []byte("id,value\n1,first\n")
	if err := os.WriteFile(borrowed, data, 0600); err != nil {
		t.Fatal(err)
	}
	doc, err := csvcore.OpenDocument(borrowed, csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	doc.Metadata.Path = path
	doc.Metadata.Workbook = &csvcore.WorkbookInfo{SelectedSheetName: "First"}
	manager := NewManager()
	defer manager.CloseAll()
	session := manager.Add(doc, SourceFile, "workbook.xlsx", path, borrowed)
	if session == nil {
		t.Fatal("borrowed document was not admitted")
	}
	if err := manager.Edit(session.ID, 1, 1, "changed"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Undo(session.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Refresh(session.ID, true); err != nil {
		t.Fatal(err)
	}
	manager.CloseAll()
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(borrowed) {
		t.Fatal("borrowed path was inferred to be disposable", entries, err)
	}
	if got, err := os.ReadFile(borrowed); err != nil || !bytes.Equal(got, data) {
		t.Fatal("borrowed data changed", err)
	}
}

func TestImportedWorkbookWorkingStorageRefreshFailure(t *testing.T) {
	for _, failure := range []string{"cancel", "cleanup"} {
		t.Run(failure, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, _ := importedStorageFixture(t)
			manager := NewManager()
			defer manager.CloseAll()
			session, err := manager.OpenPath(path, SourceFile, "workbook.xlsx", csvcore.OpenOptions{SheetName: "Second"})
			if err != nil {
				t.Fatal(err)
			}
			copyData, err := os.ReadFile(session.WorkingPath)
			if err != nil {
				t.Fatal(err)
			}
			var ctx context.Context = &importedAdmissionContext{Context: context.Background(), admit: func() error { return context.Canceled }}
			guard := filepath.Join(session.WorkingPath, "unrelated")
			if failure == "cleanup" {
				ctx = context.Background()
				if err := os.Remove(session.WorkingPath); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(session.WorkingPath, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(guard, []byte("keep"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := manager.refreshContext(ctx, session.ID, true, nil); err == nil {
				t.Fatal("failed refresh was admitted")
			} else if failure == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			current, ok := manager.Snapshot(session.ID)
			if !ok || current.WorkingPath != session.WorkingPath || current.ownedWorkingPath != session.WorkingPath {
				t.Fatal("failed refresh lost its prior owner", current)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 1 || entries[0].Name() != filepath.Base(session.WorkingPath) {
				t.Fatal("failed refresh leaked its new copy", entries, err)
			}
			if failure == "cleanup" {
				if data, err := os.ReadFile(guard); err != nil || string(data) != "keep" {
					t.Fatal("recursive cleanup removed unrelated contents", err)
				}
				if err := os.Remove(guard); err != nil {
					t.Fatal(err)
				}
				if err := os.Remove(session.WorkingPath); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(session.WorkingPath, copyData, 0600); err != nil {
					t.Fatal(err)
				}
			}
			window, err := manager.Window(session.ID, 1, 1)
			if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != "second" {
				t.Fatal("failed refresh damaged the existing document", window, err)
			}
			manager.CloseAll()
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal("retry close left working storage", entries, err)
			}
		})
	}
}

type importedAdmissionContext struct {
	context.Context
	checks int
	admit  func() error
}

func (ctx *importedAdmissionContext) Err() error {
	ctx.checks++
	if ctx.checks == 2 {
		return ctx.admit()
	}
	return nil
}

func TestImportedWorkbookWorkingStorageFailedAdmission(t *testing.T) {
	for _, mode := range []string{"cancel", "close-manager", "invalid-csv-options"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, original := importedStorageFixture(t)
			manager := NewManager()
			defer manager.CloseAll()
			options := csvcore.OpenOptions{}
			ctx := &importedAdmissionContext{Context: context.Background(), admit: func() error {
				if mode == "cancel" {
					return context.Canceled
				}
				manager.CloseAll()
				return nil
			}}
			var openContext context.Context = ctx
			if mode == "invalid-csv-options" {
				delimiter := '\n'
				options.Delimiter = &delimiter
				openContext = context.Background()
			}
			_, err := manager.OpenPathContext(openContext, path, SourceFile, "workbook.xlsx", options)
			if err == nil {
				t.Fatal("invalid admission succeeded")
			}
			if mode == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if mode == "close-manager" && !errors.Is(err, ErrManagerClosed) {
				t.Fatal(err)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 0 {
				t.Fatal("unadmitted workbook cache survived", entries, err)
			}
			data, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(data, original) {
				t.Fatal("original workbook changed", err)
			}
		})
	}
}
