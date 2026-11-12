package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/document"
)

func TestFormulaFixtureDocumentValuesCountsAndGenerations(t *testing.T) {
	for _, large := range []bool{false, true} {
		t.Run(fmt.Sprint(large), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "formulas.xlsx")
			if _, err := generateFormulaSheetUIFixture(path, large); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := generateFormulaSheetUIFixture(path, large); err == nil {
				t.Fatal("fixture overwritten")
			}
			manager := document.NewManager()
			defer manager.CloseAll()
			header := true
			session, err := manager.OpenPath(path, document.SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
			if err != nil {
				t.Fatal(err)
			}
			if (session.LargeRead != nil) != large {
				t.Fatal("wrong open route", session.LargeRead)
			}
			want := [][]string{{"id", "result"}}
			for id := 1; id <= 300; id++ {
				value := "10"
				switch id {
				case 1:
					value = "0"
				case 3:
					value = "FALSE"
				case 2, 4, 5, 300:
					value = ""
				}
				want = append(want, []string{fmt.Sprint(id), value})
			}
			if !reflect.DeepEqual(session.Document.Preview, want[:len(session.Document.Preview)]) {
				t.Fatal("preview fabricated formula results")
			}
			if large {
				if session.LargeRead.MissingFormulaCaches != 2 || session.LargeRead.TotalRowsFinal {
					t.Fatal("preview count claims unseen tail", session.LargeRead)
				}
				waitFormulaIndex(t, manager, session.ID, 1, 3)
				for start := 0; start < len(want); start += 160 {
					window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, start, min(160, len(want)-start))
					if err != nil || !reflect.DeepEqual(window.Rows, want[start:min(start+160, len(want))]) {
						t.Fatal("full worksheet values changed", start, window.Rows, err)
					}
				}
				if _, err := manager.RetryIndexContext(context.Background(), session.ID, 1); err != nil {
					t.Fatal(err)
				}
				waitFormulaIndex(t, manager, session.ID, 2, 3)
				if _, err := manager.SwitchWorksheetContext(context.Background(), session.ID, 2, "Other", 0); err != nil {
					t.Fatal(err)
				}
				waitFormulaIndex(t, manager, session.ID, 3, 0)
				if _, err := manager.ReadLargeWindow(context.Background(), session.ID, 2, 0, 1); err == nil {
					t.Fatal("old worksheet generation accepted")
				}
				if _, err := manager.SwitchWorksheetContext(context.Background(), session.ID, 3, "Data", 0); err != nil {
					t.Fatal(err)
				}
				waitFormulaIndex(t, manager, session.ID, 4, 3)
			} else {
				if session.Document.Metadata.Workbook.MissingFormulaCaches != 3 {
					t.Fatal(session.Document.Metadata.Workbook)
				}
				window, err := manager.Window(session.ID, 0, len(want))
				if err != nil || !reflect.DeepEqual(window.Rows, want) {
					t.Fatal("small worksheet values changed", window.Rows, err)
				}
				other, err := manager.OpenPath(path, document.SourceFile, "", csvcore.OpenOptions{HasHeader: &header, SheetName: "Other"})
				if err != nil || other.Document.Metadata.Workbook.MissingFormulaCaches != 0 {
					t.Fatal(other, err)
				}
			}
			manager.CloseAll()
			after, err := os.ReadFile(path)
			if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
				t.Fatal("source changed", err)
			}
		})
	}
}

func waitFormulaIndex(t *testing.T, manager *document.Manager, id string, generation uint64, missing int64) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		status, err := manager.IndexStatus(id)
		if err != nil || status.State == "failed" || time.Now().After(deadline) {
			t.Fatal(status, err)
		}
		if status.State == "ready" {
			if status.Generation != generation || status.MissingFormulaCaches != missing || !status.TotalRowsFinal {
				t.Fatal("wrong formula count or worksheet generation", status)
			}
			return
		}
		time.Sleep(time.Millisecond)
	}
}
