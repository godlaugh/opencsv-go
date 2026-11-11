package document

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func largeWorkbookFixture(t *testing.T, malformed bool) string {
	t.Helper()
	var sheet strings.Builder
	sheet.WriteString(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c></row>`)
	for row := 3; row <= 301; row++ {
		fmt.Fprintf(&sheet, `<row r="%d"><c r="A%d"><v>%d</v></c>`, row, row, row-1)
		if row == 301 {
			sheet.WriteString(`<c r="H301"><f>1+1</f></c><c r="I301" t="inlineStr"><is><t>CR&#13;&#10;LF</t></is></c>`)
		}
		sheet.WriteString(`</row>`)
	}
	if malformed {
		sheet.WriteString(`<broken`)
	} else {
		sheet.WriteString(`</sheetData></worksheet>`)
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for _, part := range []struct{ name, value string }{
		{"xl/workbook.xml", `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`},
		{"xl/worksheets/sheet1.xml", sheet.String()},
		{"xl/worksheets/sheet2.xml", `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>other</t></is></c></row></sheetData></worksheet>`},
		// Highly compressed unrelated data catches compressed-size-only routing.
		{"xl/media/padding", strings.Repeat("x", int(LargeFileThreshold))},
	} {
		writer, err := archive.Create(part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = writer.Write([]byte(part.value)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "book.xlsx")
	if err := os.WriteFile(path, buffer.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLargeWorkbookOpenCancelRetrySwitchAndClose(t *testing.T) {
	path := largeWorkbookFixture(t, false)
	before, _ := os.ReadFile(path)
	manager := largeTestManager(t)
	manager.indexSlots <- struct{}{}
	ctx := context.Background()
	session, err := manager.OpenPathContext(ctx, path, SourceUpload, "uploaded.xlsx", csvcore.OpenOptions{IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if session.LargeRead == nil || !session.ReadOnly || session.OriginalPath != "" || session.WorkingPath != path || session.Document.Metadata.SizeBytes > LargeFileThreshold {
		t.Fatalf("expanded workbook incorrectly routed: %+v", session)
	}
	if session.LargeRead.AvailableRows != 160 || session.LargeRead.WorkBytes <= 0 || session.LargeRead.ProcessedBytes != 0 {
		t.Fatal(session.LargeRead)
	}
	window, err := manager.ReadLargeWindow(ctx, session.ID, 1, 0, 4)
	if err != nil || len(window.Rows[1]) != 0 || window.Rows[2][0] != "2" {
		t.Fatal(window, err)
	}
	if status, err := manager.CancelIndex(session.ID, 1); err != nil || status.State != "cancelled" {
		t.Fatal(status, err)
	}
	if _, err = manager.ReadLargeWindow(ctx, session.ID, 1, 150, 10); err != nil {
		t.Fatal(err)
	}
	<-manager.indexSlots
	session, err = manager.RetryIndexContext(ctx, session.ID, 1)
	if err != nil || session.LargeRead.Generation != 2 {
		t.Fatal(session, err)
	}
	ready := waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != 301 || ready.Columns != 9 || ready.MissingFormulaCaches != 1 || ready.ProcessedWorkBytes != ready.WorkBytes {
		t.Fatal(ready)
	}
	window, err = manager.ReadLargeWindow(ctx, session.ID, 2, 300, 1)
	if err != nil || window.Rows[0][0] != "300" || window.Rows[0][8] != "CR\r\nLF" || !window.TotalRowsFinal {
		t.Fatal(window, err)
	}
	if _, err = manager.ReadLargeWindow(ctx, session.ID, 1, 0, 1); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal(err)
	}
	if _, err = manager.SwitchWorksheetContext(ctx, session.ID, 2, "missing", 0); err == nil {
		t.Fatal("unknown sheet accepted")
	}
	window, err = manager.ReadLargeWindow(ctx, session.ID, 2, 300, 1)
	if err != nil || window.Rows[0][0] != "300" {
		t.Fatal("failed switch lost previous prefix", window, err)
	}
	session, err = manager.SwitchWorksheetContext(ctx, session.ID, 2, "Other", 0)
	if err != nil {
		t.Fatal(err)
	}
	ready = waitIndexState(t, manager, session.ID, "ready")
	if ready.Generation != 3 || ready.IndexedRows != 1 || session.Document.Metadata.Workbook.SelectedSheetName != "Other" {
		t.Fatal(session, ready)
	}
	window, err = manager.ReadLargeWindow(ctx, session.ID, 3, 0, 1)
	if err != nil || window.Rows[0][0] != "other" {
		t.Fatal(window, err)
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
		t.Fatal("source changed or removed", err)
	}
}

func TestLargeWorkbookMalformedSuffixRetainsPrefixAndInvalidatesChangedSource(t *testing.T) {
	path := largeWorkbookFixture(t, true)
	manager := largeTestManager(t)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitIndexState(t, manager, session.ID, "failed")
	if failed.TotalRowsFinal || failed.AvailableRows != 301 || failed.Error == "" {
		t.Fatal(failed)
	}
	window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 300, 1)
	if err != nil || window.Rows[0][0] != "300" || window.TotalRowsFinal {
		t.Fatal(window, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ReadLargeWindow(context.Background(), session.ID, 1, 0, 1); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal(err)
	}
	status, err := manager.IndexStatus(session.ID)
	if err != nil || status.State != "stale" || status.AvailableRows != 0 {
		t.Fatal(status, err)
	}
}
