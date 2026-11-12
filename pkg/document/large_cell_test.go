package document

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeCellPageAcrossSourcesAndGenerations(t *testing.T) {
	value := strings.Repeat("a", 180000) + "\u4e2d\U0001f600\u6587needle" + strings.Repeat("z", 180000)
	for _, encoding := range []csvcore.EncodingInfo{{Name: csvcore.EncodingUTF8}, {Name: csvcore.EncodingUTF16BE, HasBOM: true}} {
		t.Run(string(encoding.Name), func(t *testing.T) {
			path := largeTestFixture(t)
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			raw = append(raw, []byte("last,"+value+","+strings.Repeat("unrelated", 40000))...)
			encoded, err := csvcore.EncodeFromUTF8(raw, encoding)
			if err != nil {
				t.Fatal(err)
			}
			if err = os.WriteFile(path, encoded, 0600); err != nil {
				t.Fatal(err)
			}
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			var joined strings.Builder
			for offset := 0; ; {
				page, err := manager.ReadLargeCellPage(context.Background(), session.ID, 1, largeTestRows+1, 1, offset, csvcore.MaxCellPageUnits)
				if err != nil || page.DocumentID != session.ID || page.Generation != 1 || page.Row != largeTestRows+1 || page.Column != 1 || page.Offset != offset || page.TotalBytes != int64(len(value)) {
					t.Fatal(page, err)
				}
				joined.WriteString(page.Value)
				if !page.More {
					if page.NextOffset != len(utf16.Encode([]rune(value))) {
						t.Fatal(page)
					}
					break
				}
				offset = page.NextOffset
			}
			if joined.String() != value {
				t.Fatal("paged value differs")
			}
			page, err := manager.ReadLargeCellPage(context.Background(), session.ID, 1, largeTestRows+1, 1, 180002, 10)
			if err != nil || page.Offset != 180001 || page.Value != "\U0001f600\u6587needlez" {
				t.Fatal(page, err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if _, err = manager.ReadLargeCellPage(ctx, session.ID, 1, 1, 1, 0, 10); !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if _, err = manager.RetryIndexContext(context.Background(), session.ID, 1); err != nil {
				t.Fatal(err)
			}
			if _, err = manager.ReadLargeCellPage(context.Background(), session.ID, 1, 1, 1, 0, 10); !errors.Is(err, ErrIndexGeneration) {
				t.Fatal("old generation accepted", err)
			}
			waitIndexState(t, manager, session.ID, "ready")
			if hashSortSource(t, path) != before {
				t.Fatal("cell paging changed source")
			}
			changed := time.Now().Add(time.Second)
			if err = os.Chtimes(path, changed, changed); err != nil {
				t.Fatal(err)
			}
			if _, err = manager.ReadLargeCellPage(context.Background(), session.ID, 2, 1, 1, 0, 10); !errors.Is(err, ErrLargeSourceStale) {
				t.Fatal("changed source accepted", err)
			}
		})
	}
}

func TestLargeCellPageWorkbookSparseAndSheetSwitch(t *testing.T) {
	manager := largeTestManager(t)
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitIndexState(t, manager, session.ID, "ready")
	page, err := manager.ReadLargeCellPage(context.Background(), session.ID, ready.Generation, 300, 8, 2, 7)
	if err != nil || page.Value != "\r\nLF" || page.More {
		t.Fatal(page, err)
	}
	page, err = manager.ReadLargeCellPage(context.Background(), session.ID, ready.Generation, 1, 99, 0, 7)
	if err != nil || page.Value != "" || page.TotalBytes != 0 || page.More {
		t.Fatal(page, err)
	}
	if _, err = manager.SwitchWorksheetContext(context.Background(), session.ID, ready.Generation, "Other", 1); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ReadLargeCellPage(context.Background(), session.ID, ready.Generation, 0, 0, 0, 7); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal(err)
	}
	ready = waitIndexState(t, manager, session.ID, "ready")
	page, err = manager.ReadLargeCellPage(context.Background(), session.ID, ready.Generation, 0, 0, 0, 7)
	if err != nil || page.Value != "other" {
		t.Fatal(page, err)
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ReadLargeCellPage(context.Background(), session.ID, ready.Generation, 0, 0, 0, 7); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal(err)
	}
}

func TestLargeCellPageLifecycleJoinsBlockedRead(t *testing.T) {
	for _, action := range []string{"cancel", "retry", "close", "stale"} {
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
			done := make(chan error, 1)
			go func() {
				_, err := manager.ReadLargeCellPage(context.Background(), session.ID, 1, 1, 1, 0, 20)
				done <- err
			}()
			var reader *heldWindowReader
			select {
			case reader = <-created:
			case <-time.After(time.Second):
				t.Fatal("cell reader did not start")
			}
			select {
			case <-reader.entered:
			case <-time.After(time.Second):
				t.Fatal("cell reader did not reach barrier")
			}
			switch action {
			case "cancel":
				_, err = manager.CancelIndex(session.ID, 1)
			case "retry":
				_, err = manager.RetryIndexContext(context.Background(), session.ID, 1)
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
			case failure := <-done:
				if !errors.Is(failure, context.Canceled) && !errors.Is(failure, ErrIndexGeneration) && !errors.Is(failure, ErrLargeSourceStale) {
					t.Fatal("late cell page was published", failure)
				}
			case <-time.After(time.Second):
				t.Fatal("cell reader remained live")
			}
			if _, err := reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("owned cell reader remained open", err)
			}
		})
	}
}
