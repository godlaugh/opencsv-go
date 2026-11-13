package document

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestMaterializedWorkingStorageLifecycle(t *testing.T) {
	for _, ending := range []string{"close", "close-all", "save-as", "save-working", "reload"} {
		t.Run(ending, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path := filepath.Join(t.TempDir(), "opencsv-work-user.csv")
			original := []byte("id,note\n1,small\n")
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			manager := NewManager()
			defer manager.CloseAll()
			session, err := manager.OpenPath(path, SourceFile, "small.csv", csvcore.OpenOptions{IndexRows: -1})
			if err != nil {
				t.Fatal(err)
			}
			for cycle := 0; cycle < 5; cycle++ {
				if err := manager.Edit(session.ID, 1, 1, "changed"); err != nil {
					t.Fatal(err)
				}
				if _, err := manager.Undo(session.ID); err != nil {
					t.Fatal(err)
				}
				window, err := manager.Window(session.ID, 1, 1)
				if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != "small" {
					t.Fatal(window, err)
				}
				entries, err := os.ReadDir(root)
				if err != nil || len(entries) != 1 {
					t.Fatalf("cycle %d: owned working files accumulate: %v, %v", cycle, entries, err)
				}
			}
			var saved string
			switch ending {
			case "close":
				_, err = manager.Close(session.ID, true)
			case "close-all":
				manager.CloseAll()
			case "save-as":
				saved = filepath.Join(t.TempDir(), "saved.csv")
				_, err = manager.Save(session.ID, saved, false)
			case "save-working":
				current, _ := manager.Snapshot(session.ID)
				saved = current.WorkingPath
				_, err = manager.Save(session.ID, saved, false)
			case "reload":
				_, err = manager.Refresh(session.ID, true)
			}
			if err != nil {
				t.Fatal(err)
			}
			entries, err := os.ReadDir(root)
			want := 0
			if ending == "save-working" {
				want = 1
			}
			if err != nil || len(entries) != want {
				t.Fatalf("owned working copy survived %s: %v, %v", ending, entries, err)
			}
			manager.CloseAll()
			for _, preserved := range []string{path, saved} {
				if preserved == "" {
					continue
				}
				data, err := os.ReadFile(preserved)
				if err != nil || string(data) != string(original) {
					t.Fatalf("user file changed or removed: %s: %q, %v", preserved, data, err)
				}
			}
		})
	}
}

func TestMaterializedWorkingStorageFailedAdmission(t *testing.T) {
	root := t.TempDir()
	t.Setenv("TMPDIR", root)
	path := filepath.Join(t.TempDir(), "source.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	doc, err := csvcore.OpenDocument(path, csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	if _, err := manager.materializeRecords("missing", [][]string{{"new", "copy"}}, doc.Metadata, true); err == nil {
		t.Fatal("missing owner admitted a working copy")
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("unadmitted working copy leaked", entries, err)
	}
}

func TestMaterializedWorkingStorageCloseFailureIsNonDestructive(t *testing.T) {
	root := t.TempDir()
	t.Setenv("TMPDIR", root)
	path := filepath.Join(t.TempDir(), "source.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := NewManager()
	defer manager.CloseAll()
	session, err := manager.OpenPath(path, SourceFile, "source.csv", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(session.ID, 1, 1, "changed"); err != nil {
		t.Fatal(err)
	}
	undo, err := manager.Undo(session.ID)
	if err != nil {
		t.Fatal(err)
	}
	copy := undo.Session.WorkingPath
	if err := manager.Edit(session.ID, 1, 1, "unsaved"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Close(session.ID, false); err == nil {
		t.Fatal("dirty document closed")
	}
	if _, err := os.Stat(copy); err != nil {
		t.Fatal("refused close removed working copy", err)
	}
	if err := os.Remove(copy); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(copy, 0700); err != nil {
		t.Fatal(err)
	}
	guard := filepath.Join(copy, "unrelated")
	if err := os.WriteFile(guard, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Close(session.ID, true); err == nil {
		t.Fatal("cleanup failure was hidden")
	}
	if _, ok := manager.Snapshot(session.ID); !ok {
		t.Fatal("failed cleanup discarded owner")
	}
	if data, err := os.ReadFile(guard); err != nil || string(data) != "keep" {
		t.Fatal("recursive cleanup removed unrelated contents", err)
	}
	if err := os.Remove(guard); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(copy); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("original removed", err)
	}
}
