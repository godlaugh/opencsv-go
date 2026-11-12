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

func expectedSemanticRow(id int) []string {
	if id == 0 {
		return []string{"id", "date", "amount", "name", "flag", "error", "cached", "missing", "merged", "sparse", "time", "custom", "number", "iso", "month", "elapsed", "conditional", "literal", "regional_date", "regional_time", "thai_datetime", "thai_elapsed", "ambiguous"}
	}
	if id == 2 {
		return make([]string, 23)
	}
	date := time.Date(2011, 7, 5, 0, 0, 0, 0, time.UTC).AddDate(0, 0, (id-1)%10).Format("2006-01-02")
	row := []string{fmt.Sprint(id), date, fmt.Sprintf("%d.25", id%7-3), "\u4e2d\u6587 name", "FALSE", "ok", fmt.Sprint(id + 1), "present", "", "", "12:00:00", date + " 12:00:00", "0.125", "2011-07-05T01:02:03Z", date, fmt.Sprintf("%d.25", id%7-3), date, "123.4500", date, "12:00:00", date + " 12:00:00", fmt.Sprintf("%d.25", id%7-3), "42.1250"}
	if id%2 == 0 {
		row[3], row[4] = "Tokyo city", "TRUE"
		row[16] = "42"
	}
	if id%7 == 0 {
		row[5] = "#N/A"
	}
	if id%13 == 0 {
		row[7] = ""
	}
	if id == 1 {
		row[8] = "merged"
	} else if id%2 != 0 {
		row[9] = "stored"
	}
	return row
}

func TestSemanticFixtureOrdinaryOpenAndWorksheetIsolation(t *testing.T) {
	for _, large := range []bool{false, true} {
		for _, date1904 := range []bool{false, true} {
			t.Run(fmt.Sprintf("large=%t/1904=%t", large, date1904), func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "semantics.xlsx")
				if _, err := generateSemanticsUIFixture(path, large, date1904); err != nil {
					t.Fatal(err)
				}
				if _, err := generateSemanticsUIFixture(path, large, date1904); err == nil {
					t.Fatal("fixture overwritten")
				}
				before, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				manager := document.NewManager()
				defer manager.CloseAll()
				header := true
				session, err := manager.OpenPath(path, document.SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
				if err != nil {
					t.Fatal(err)
				}
				if (session.LargeRead != nil) != large || len(session.Document.Metadata.Workbook.Sheets) != 3 {
					t.Fatal("wrong route or worksheet list", session)
				}
				checkRows := func(rows [][]string, start int) {
					for i, row := range rows {
						padded := make([]string, len(expectedSemanticRow(0)))
						copy(padded, row)
						if len(row) > len(padded) || !reflect.DeepEqual(padded, expectedSemanticRow(start+i)) {
							t.Fatalf("row %d: %q, want %q", start+i, row, expectedSemanticRow(start+i))
						}
					}
				}
				checkRows(session.Document.Preview, 0)
				if large {
					waitFormulaIndex(t, manager, session.ID, 1, 24)
					status, err := manager.IndexStatus(session.ID)
					if err != nil || status.AmbiguousNumberFormats != 319 {
						t.Fatal(status, err)
					}
				} else if session.Document.Metadata.Workbook.MissingFormulaCaches != 24 {
					t.Fatal(session.Document.Metadata.Workbook)
				} else if session.Document.Metadata.Workbook.AmbiguousNumberFormats != 319 {
					t.Fatal(session.Document.Metadata.Workbook)
				}
				for start := 0; start < 321; start += 80 {
					var rows [][]string
					if large {
						window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, start, min(80, 321-start))
						if err != nil {
							t.Fatal(err)
						}
						rows = window.Rows
					} else {
						window, err := manager.Window(session.ID, start, min(80, 321-start))
						if err != nil {
							t.Fatal(err)
						}
						rows = window.Rows
					}
					if len(rows) != min(80, 321-start) {
						t.Fatal("worksheet truncated", start, len(rows))
					}
					checkRows(rows, start)
				}
				var other *document.Session
				if large {
					if _, err := manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Unused", 0); err == nil {
						t.Fatal("unreadable selected sheet accepted")
					}
					retained, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 320, 1)
					if err != nil {
						t.Fatal(err)
					}
					checkRows(retained.Rows, 320)
					other, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 1, "Other", 0)
				} else {
					other, err = manager.OpenPath(path, document.SourceFile, "", csvcore.OpenOptions{HasHeader: &header, SheetName: "Other"})
				}
				if err != nil {
					t.Fatal(err)
				}
				date := "1900-01-01"
				if date1904 {
					date = "1904-01-01"
				}
				if !reflect.DeepEqual(other.Document.Preview[1], []string{"900", date, "", "Other"}) {
					t.Fatal("worksheet epoch changed", other.Document.Preview)
				}
				manager.CloseAll()
				after, err := os.ReadFile(path)
				if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
					t.Fatal("source modified", err)
				}
			})
		}
	}
}
