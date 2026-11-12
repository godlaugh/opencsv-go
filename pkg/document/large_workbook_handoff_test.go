package document

import (
	"archive/zip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
)

func sharedWorkbookFixture(t *testing.T, rows, padding int) (string, int64, int64) {
	t.Helper()
	var shared, sheet strings.Builder
	shared.WriteString(`<sst>`)
	for value := 0; value < 2000; value++ {
		fmt.Fprintf(&shared, `<si><t>shared-%04d</t></si>`, value)
	}
	shared.WriteString(`</sst>`)
	sheet.WriteString(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>value</t></is></c></row>`)
	for row := 1; row <= rows; row++ {
		fmt.Fprintf(&sheet, `<row r="%d"><c r="A%d"><v>%d</v></c><c r="B%d" t="s"><v>%d</v></c></row>`, row+1, row+1, row, row+1, row*17%2000)
	}
	sheet.WriteString(`</sheetData></worksheet>`)
	path := filepath.Join(t.TempDir(), "shared.xlsx")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	archive := zip.NewWriter(file)
	for _, part := range []struct{ name, value string }{
		{"xl/workbook.xml", `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`},
		{"xl/sharedStrings.xml", shared.String()},
		{"xl/worksheets/sheet1.xml", sheet.String()},
		{"xl/media/padding", strings.Repeat("x", padding)},
		{"xl/worksheets/sheet2.xml", `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>1999</v></c></row></sheetData></worksheet>`},
	} {
		writer, err := archive.CreateHeader(&zip.FileHeader{Name: part.name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(writer, part.value); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	for _, part := range reader.File {
		if part.Name == "xl/sharedStrings.xml" {
			offset, err := part.DataOffset()
			if err != nil {
				t.Fatal(err)
			}
			return path, offset, offset + int64(part.CompressedSize64)
		}
	}
	t.Fatal("missing shared strings")
	return "", 0, 0
}

type workbookReadTracker struct {
	file        *os.File
	start, end  int64
	sharedBytes atomic.Int64
	mu          sync.Mutex
	blocked     context.Context
	entered     chan struct{}
	once        sync.Once
}

func (reader *workbookReadTracker) ReadAt(data []byte, offset int64) (int, error) {
	reader.mu.Lock()
	blocked := reader.blocked
	reader.mu.Unlock()
	if blocked != nil {
		reader.once.Do(func() { close(reader.entered) })
		<-blocked.Done()
		return 0, blocked.Err()
	}
	n, err := reader.file.ReadAt(data, offset)
	reader.sharedBytes.Add(max(0, min(offset+int64(n), reader.end)-max(offset, reader.start)))
	return n, err
}

func queuedSharedWorkbook(t *testing.T, manager *Manager, ctx context.Context, path string) (*Session, *workbookReadState, *indexJob) {
	t.Helper()
	manager.indexSlots <- struct{}{}
	session, err := manager.OpenLargeWorkbookPathContext(ctx, path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		<-manager.indexSlots
		t.Fatal(err)
	}
	manager.mu.Lock()
	large := manager.sessions[session.ID].large
	state, job := large.workbook, large.job
	manager.mu.Unlock()
	return session, state, job
}

func joinWorkbook(t *testing.T, job *indexJob) {
	t.Helper()
	select {
	case <-job.done:
	case <-time.After(5 * time.Second):
		t.Fatal("workbook producer did not join")
	}
}

func assertWorkbookReleased(t *testing.T, state *workbookReadState, owned *preparedWorkbook, cache string) {
	t.Helper()
	if state.prepared != nil || owned.ctx.Err() == nil {
		t.Fatal("completed job retained its workbook or source lifetime")
	}
	if owned.file != nil {
		if _, err := owned.file.Stat(); !errors.Is(err, os.ErrClosed) {
			t.Fatal("workbook source descriptor remains open", err)
		}
	}
	if _, err := os.Stat(cache); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("shared-string cache remains", cache, err)
	}
}

func workbookCache(t *testing.T, root string) string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(root, "opencsv-strings-*"))
	if err != nil || len(paths) != 1 {
		t.Fatal("expected one retained shared-string cache", paths, err)
	}
	return paths[0]
}

func TestLargeWorkbookHandoffReusesSharedStringsAfterRequestEnds(t *testing.T) {
	for _, rows := range []int{20, 2000} {
		t.Run(fmt.Sprint(rows), func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, start, end := sharedWorkbookFixture(t, rows, 0)
			manager := largeTestManager(t)
			var reader *workbookReadTracker
			manager.previewSource = func(file *os.File) io.ReaderAt {
				reader = &workbookReadTracker{file: file, start: start, end: end}
				return reader
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			session, state, job := queuedSharedWorkbook(t, manager, ctx, path)
			owned, cache := state.prepared, workbookCache(t, root)
			reads := reader.sharedBytes.Load()
			if reads < end-start {
				t.Fatal("preview did not read the complete shared-string table", reads)
			}
			cancel()
			if owned.ctx.Err() != nil {
				t.Fatal("open request owns the admitted reader")
			}
			<-manager.indexSlots
			joinWorkbook(t, job)
			ready := waitIndexState(t, manager, session.ID, "ready")
			if ready.IndexedRows != rows+1 || !ready.TotalRowsFinal || reader.sharedBytes.Load() != reads {
				t.Fatal("shared strings reread or final count incorrect", ready, reads, reader.sharedBytes.Load())
			}
			assertWorkbookReleased(t, state, owned, cache)
			for start := 1; start <= rows; start += 160 {
				window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, start, min(160, rows-start+1))
				if err != nil {
					t.Fatal(err)
				}
				for index, values := range window.Rows {
					row := start + index
					if len(values) != 2 || values[0] != fmt.Sprint(row) || values[1] != fmt.Sprintf("shared-%04d", row*17%2000) || window.SourceRows[index] != row {
						t.Fatal("handed-off worksheet changed", row, values, window.SourceRows[index])
					}
				}
			}
		})
	}
}

func TestLargeWorkbookHandoffCancellationAndReplacement(t *testing.T) {
	for _, action := range []string{"queued-cancel", "cancel", "close", "retry", "switch", "failed-switch"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, start, end := sharedWorkbookFixture(t, 2000, 0)
			manager := largeTestManager(t)
			created := make(chan *workbookReadTracker, 4)
			manager.previewSource = func(file *os.File) io.ReaderAt {
				reader := &workbookReadTracker{file: file, start: start, end: end, entered: make(chan struct{})}
				created <- reader
				return reader
			}
			session, state, job := queuedSharedWorkbook(t, manager, context.Background(), path)
			owned, cache, reader := state.prepared, workbookCache(t, root), <-created
			if action != "queued-cancel" {
				reader.mu.Lock()
				reader.blocked = owned.ctx
				reader.mu.Unlock()
				<-manager.indexSlots
				select {
				case <-reader.entered:
				case <-time.After(5 * time.Second):
					t.Fatal("index did not use the preview reader")
				}
			} else {
				defer func() { <-manager.indexSlots }()
			}
			started := time.Now()
			var next *Session
			var err error
			switch action {
			case "queued-cancel", "cancel":
				var status LargeReadStatus
				status, err = manager.CancelIndex(session.ID, 1)
				if status.State != "cancelled" || status.TotalRowsFinal {
					t.Fatal(status)
				}
			case "close":
				_, err = manager.Close(session.ID, true)
			case "retry":
				next, err = manager.RetryIndexContext(context.Background(), session.ID, 1)
			case "switch", "failed-switch":
				name := "Other"
				if action == "failed-switch" {
					name = "missing"
				}
				next, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 1, name, 0)
				if action == "failed-switch" {
					if err == nil {
						t.Fatal("missing sheet accepted")
					}
					err = nil
				}
			}
			if err != nil || time.Since(started) >= time.Second {
				t.Fatal("handoff cancellation did not join promptly", err, time.Since(started))
			}
			joinWorkbook(t, job)
			assertWorkbookReleased(t, state, owned, cache)
			if next != nil {
				ready := waitIndexState(t, manager, session.ID, "ready")
				if next.LargeRead.Generation != 2 || ready.Generation != 2 {
					t.Fatal("replacement reused generation", next, ready)
				}
				if _, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 0, 1); !errors.Is(err, ErrIndexGeneration) {
					t.Fatal("old window survived replacement", err)
				}
				row, expected := 2000, "2000"
				if action == "switch" {
					row, expected = 0, "shared-1999"
				}
				window, err := manager.ReadLargeWindow(context.Background(), session.ID, 2, row, 1)
				if err != nil || len(window.Rows) != 1 || window.Rows[0][0] != expected {
					t.Fatal("replacement data incorrect", window, err)
				}
			} else if action != "close" {
				window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 159, 1)
				if err != nil || window.TotalRowsFinal || window.Rows[0][0] != "159" {
					t.Fatal("cancellation lost readable prefix", window, err)
				}
			}
			paths, err := filepath.Glob(filepath.Join(root, "opencsv-strings-*"))
			if err != nil || len(paths) != 0 {
				t.Fatal("replacement leaked shared strings", paths, err)
			}
		})
	}
}

func TestLargeWorkbookHandoffRejectsChangedSource(t *testing.T) {
	for _, change := range []string{"delete", "replace", "modify"} {
		t.Run(change, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, _, _ := sharedWorkbookFixture(t, 2000, 0)
			manager := largeTestManager(t)
			session, state, job := queuedSharedWorkbook(t, manager, context.Background(), path)
			owned, cache := state.prepared, workbookCache(t, root)
			switch change {
			case "delete":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			case "replace":
				replacement, _, _ := sharedWorkbookFixture(t, 2000, 0)
				if err := os.Rename(replacement, path); err != nil {
					t.Fatal(err)
				}
			case "modify":
				info, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				modified := info.ModTime().Add(time.Second)
				if err := os.Chtimes(path, modified, modified); err != nil {
					t.Fatal(err)
				}
			}
			<-manager.indexSlots
			joinWorkbook(t, job)
			status, err := manager.IndexStatus(session.ID)
			if err != nil || status.State != "stale" || status.TotalRowsFinal || status.AvailableRows != 0 {
				t.Fatal("old retained descriptor bypassed source validation", status, err)
			}
			assertWorkbookReleased(t, state, owned, cache)
		})
	}
}

func TestLargeWorkbookHandoffFailureReleasesUnadmittedResources(t *testing.T) {
	for _, mode := range []string{"manager-closed", "missing-sheet", "cancel-preview"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, _, _ := sharedWorkbookFixture(t, 2000, 0)
			manager := largeTestManager(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var file *os.File
			manager.previewSource = func(source *os.File) io.ReaderAt {
				file = source
				if mode == "cancel-preview" {
					cancel()
				}
				return source
			}
			options := csvcore.OpenOptions{}
			if mode == "manager-closed" {
				manager.CloseAll()
			} else if mode == "missing-sheet" {
				options.SheetName = "missing"
			}
			if _, err := manager.OpenLargeWorkbookPathContext(ctx, path, SourceFile, "", options); err == nil {
				t.Fatal("failed request admitted")
			}
			if file == nil {
				t.Fatal("request did not acquire a reader")
			}
			if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("unadmitted source remains open", err)
			}
			paths, err := filepath.Glob(filepath.Join(root, "opencsv-*"))
			if err != nil || len(paths) != 0 {
				t.Fatal("unadmitted cache remains", paths, err)
			}
		})
	}
}

func TestLargeWorkbookRangeHandoffAfterRequestEnds(t *testing.T) {
	for _, action := range []string{"complete", "cancel", "close"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("TMPDIR", root)
			path, _, _ := sharedWorkbookFixture(t, 50000, 2*int(bytesource.BlockBytes))
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			source, err := bytesource.NewRanges(root, info.Size())
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = source.Close() })
			manager := largeTestManager(t)
			manager.indexSlots <- struct{}{}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			pumpCtx, stopPump := context.WithCancel(context.Background())
			pumpDone := make(chan error, 1)
			go func() {
				for {
					requests, err := source.Next(pumpCtx)
					if err != nil {
						pumpDone <- err
						return
					}
					for _, request := range requests {
						if err = source.Write(pumpCtx, request.Block, io.NopCloser(io.NewSectionReader(file, request.Offset, request.Length))); err != nil {
							pumpDone <- err
							return
						}
					}
				}
			}()
			session, err := manager.OpenRangeContext(ctx, source, "browser.xlsx")
			stopPump()
			pumpErr := <-pumpDone
			if err != nil || !errors.Is(pumpErr, context.Canceled) {
				<-manager.indexSlots
				t.Fatal(session, err, pumpErr)
			}
			manager.mu.Lock()
			large := manager.sessions[session.ID].large
			state, job := large.workbook, large.job
			manager.mu.Unlock()
			owned, cache := state.prepared, workbookCache(t, root)
			if source.Status().Sealed {
				t.Fatal("preview uploaded the whole workbook")
			}
			cancel()
			<-manager.indexSlots
			demandCtx, stopDemand := context.WithTimeout(context.Background(), 5*time.Second)
			defer stopDemand()
			requests, err := source.Next(demandCtx)
			if err != nil || len(requests) == 0 || requests[0].Block != 1 {
				t.Fatal("background did not request the missing worksheet range", requests, err)
			}
			started := time.Now()
			switch action {
			case "complete":
				for _, request := range requests {
					if err := source.Write(demandCtx, request.Block, io.NopCloser(io.NewSectionReader(file, request.Offset, request.Length))); err != nil {
						t.Fatal(err)
					}
				}
				joinWorkbook(t, job)
				ready := waitIndexState(t, manager, session.ID, "ready")
				window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 50000, 1)
				if err != nil || ready.IndexedRows != 50001 || !ready.TotalRowsFinal || window.Rows[0][1] != "shared-0000" {
					t.Fatal("range handoff lost final data", ready, window, err)
				}
			case "cancel":
				status, err := manager.CancelIndex(session.ID, 1)
				if err != nil || status.State != "cancelled" || status.TotalRowsFinal {
					t.Fatal(status, err)
				}
			case "close":
				if _, err := manager.Close(session.ID, true); err != nil {
					t.Fatal(err)
				}
			}
			if action != "complete" && time.Since(started) >= time.Second {
				t.Fatal("blocked range reader did not join promptly", time.Since(started))
			}
			joinWorkbook(t, job)
			assertWorkbookReleased(t, state, owned, cache)
			if action != "close" {
				if _, err := manager.Close(session.ID, true); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case <-source.Done():
			default:
				t.Fatal("admitted range source survived close")
			}
		})
	}
}
