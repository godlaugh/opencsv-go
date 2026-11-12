package document

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

const largeTestRows = 100000
const largeTestValue = "read-only-value-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

func largeTestFixture(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "large.csv")
	data := "id,note\n" + strings.Repeat("1,"+largeTestValue+"\n", largeTestRows)
	if int64(len(data)) <= LargeFileThreshold {
		t.Fatal("fixture is not large")
	}
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func largeTestManager(t *testing.T) *Manager {
	t.Helper()
	manager := NewManager()
	t.Cleanup(func() {
		manager.mu.Lock()
		var ids []string
		for id := range manager.sessions {
			ids = append(ids, id)
		}
		manager.mu.Unlock()
		for _, id := range ids {
			_, _ = manager.Close(id, true)
		}
	})
	return manager
}

type heldIndexFile struct {
	file       *os.File
	entered    chan struct{}
	release    chan struct{}
	closed     chan struct{}
	enterOnce  sync.Once
	closeOnce  sync.Once
	reads      atomic.Int64
	blockAfter int64
}

func (f *heldIndexFile) Read(p []byte) (int, error) {
	if f.reads.Load() < f.blockAfter {
		n, err := f.file.Read(p)
		f.reads.Add(int64(n))
		return n, err
	}
	f.enterOnce.Do(func() { close(f.entered) })
	select {
	case <-f.release:
	case <-f.closed:
		return 0, os.ErrClosed
	}
	n, err := f.file.Read(p)
	f.reads.Add(int64(n))
	return n, err
}
func (f *heldIndexFile) Close() error {
	f.closeOnce.Do(func() { close(f.closed); _ = f.file.Close() })
	return nil
}

func holdIndexFiles(manager *Manager) <-chan *heldIndexFile {
	created := make(chan *heldIndexFile, 8)
	manager.indexSource = func(file *os.File) io.ReadCloser {
		f := &heldIndexFile{file: file, entered: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})}
		created <- f
		return f
	}
	return created
}

func nextHeldFile(t *testing.T, created <-chan *heldIndexFile) *heldIndexFile {
	t.Helper()
	select {
	case file := <-created:
		select {
		case <-file.entered:
			return file
		case <-time.After(5 * time.Second):
			t.Fatal("index read did not start")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("index worker did not start")
	}
	return nil
}

func waitIndexState(t *testing.T, manager *Manager, id, state string) LargeReadStatus {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var previous LargeReadStatus
	for time.Now().Before(deadline) {
		status, err := manager.IndexStatus(id)
		if err != nil {
			t.Fatal(err)
		}
		if previous.Generation == status.Generation && (status.ProcessedBytes < previous.ProcessedBytes || status.IndexedRows < previous.IndexedRows) {
			t.Fatalf("non-monotonic progress: %+v -> %+v", previous, status)
		}
		previous = status
		if status.State == state {
			return status
		}
		if status.State == "failed" || status.State == "stale" {
			t.Fatalf("unexpected status: %+v", status)
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("index did not become %s", state)
	return LargeReadStatus{}
}

func TestLargeReadPreviewQueueCancelRetryAndSmallTab(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	created := holdIndexFiles(manager)
	first, err := manager.OpenLargePathContext(context.Background(), path, "first", csvcore.OpenOptions{IndexRows: -1, PreviewRows: 160})
	if err != nil {
		t.Fatal(err)
	}
	blocked := nextHeldFile(t, created)
	if len(first.Document.Preview) != 160 || first.Document.Preview[1][1] != largeTestValue || blocked.reads.Load() != 0 {
		t.Fatal("preview waited for background file reads")
	}
	window, err := manager.ReadLargeWindow(context.Background(), first.ID, 1, 159, 3)
	if err != nil || !window.Pending || len(window.Rows) != 1 || window.TotalRowsFinal {
		t.Fatalf("window=%+v err=%v", window, err)
	}
	second, err := manager.OpenLargePathContext(context.Background(), path, "second", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status, _ := manager.IndexStatus(second.ID)
	if status.State != "queued" || len(manager.indexSlots) != 1 {
		t.Fatalf("queue not bounded: %+v", status)
	}
	select {
	case <-created:
		t.Fatal("second job read while first held the only slot")
	default:
	}
	smallPath := filepath.Join(t.TempDir(), "small.csv")
	if err := os.WriteFile(smallPath, []byte("id,name\n1,Ada\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	small, err := manager.OpenPath(smallPath, SourceFile, "small", csvcore.OpenOptions{IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(small.ID, 1, 1, "Bob"); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	status, err = manager.CancelIndex(first.ID, 1)
	if err != nil || status.State != "cancelled" || time.Since(started) > time.Second {
		t.Fatalf("cancel=%+v err=%v", status, err)
	}
	if _, err := blocked.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("cancel returned before descriptor closure")
	}
	if blocked.reads.Load() != 0 {
		t.Fatal("cancelled reader consumed file data")
	}
	window, err = manager.ReadLargeWindow(context.Background(), first.ID, 1, 1, 1)
	if err != nil || window.Rows[0][1] != largeTestValue {
		t.Fatalf("cancel lost valid preview: %v", err)
	}
	secondFile := nextHeldFile(t, created)
	if _, err := manager.Close(second.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := secondFile.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("close leaked descriptor")
	}
	retried, err := manager.RetryIndexContext(context.Background(), first.ID, 1)
	if err != nil || retried.LargeRead.Generation != 2 {
		t.Fatalf("retry err=%v", err)
	}
	if _, err := manager.CancelIndex(first.ID, 1); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("late cancel affected new generation")
	}
	if _, err := manager.ReadLargeWindow(context.Background(), first.ID, 1, 0, 1); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("late window accepted")
	}
	retryFile := nextHeldFile(t, created)
	close(retryFile.release)
	ready := waitIndexState(t, manager, first.ID, "ready")
	if _, err := retryFile.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("ready was published before closing the reader")
	}
	if ready.IndexedRows != largeTestRows+1 || ready.ProcessedBytes != ready.FileBytes || !ready.TotalRowsFinal {
		t.Fatalf("ready=%+v", ready)
	}
	for _, start := range []int{1, largeTestRows / 2, largeTestRows} {
		window, err := manager.ReadLargeWindow(context.Background(), first.ID, 2, start, 1)
		if err != nil || window.Rows[0][1] != largeTestValue || window.SourceRows[0] != start || !window.TotalRowsFinal {
			t.Fatalf("start=%d err=%v", start, err)
		}
	}
}

func TestLargeReadSourceChangesInvalidateOffsets(t *testing.T) {
	for _, kind := range []string{"replace", "truncate", "delete", "same-size"} {
		t.Run(kind, func(t *testing.T) {
			path := largeTestFixture(t)
			manager := largeTestManager(t)
			created := holdIndexFiles(manager)
			session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			held := nextHeldFile(t, created)
			switch kind {
			case "replace":
				data, _ := os.ReadFile(path)
				if err := os.WriteFile(path+".new", data, 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(path+".new", path); err != nil {
					t.Fatal(err)
				}
			case "truncate":
				if err := os.Truncate(path, 20); err != nil {
					t.Fatal(err)
				}
			case "delete":
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			case "same-size":
				file, err := os.OpenFile(path, os.O_WRONLY, 0)
				if err != nil {
					t.Fatal(err)
				}
				_, err = file.WriteAt([]byte("Z"), 12)
				_ = file.Close()
				if err != nil {
					t.Fatal(err)
				}
				changed := time.Now().Add(time.Second)
				if err := os.Chtimes(path, changed, changed); err != nil {
					t.Fatal(err)
				}
			}
			status, err := manager.IndexStatus(session.ID)
			if err != nil || status.State != "stale" || status.AvailableRows != 0 || status.TotalRowsFinal {
				t.Fatalf("status=%+v err=%v", status, err)
			}
			if _, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1); !errors.Is(err, ErrLargeSourceStale) {
				t.Fatalf("stale read: %v", err)
			}
			if _, err := manager.CancelIndex(session.ID, 1); err != nil {
				t.Fatal(err)
			}
			if _, err := held.file.Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("stale worker descriptor leaked")
			}
			copy, _ := manager.Snapshot(session.ID)
			if len(copy.Document.Preview) != 0 || copy.Document.RowIndex.Rows != 0 {
				t.Fatal("stale data remained published")
			}
		})
	}
}

type heldWindowReader struct {
	file    *os.File
	ctx     context.Context
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (r *heldWindowReader) ReadAt(p []byte, offset int64) (int, error) {
	r.once.Do(func() { close(r.entered) })
	select {
	case <-r.release:
		return r.file.ReadAt(p, offset)
	case <-r.ctx.Done():
		return 0, r.ctx.Err()
	}
}

func TestLargeReadCancelStopsOutstandingWindow(t *testing.T) {
	testWindowCancellation(t, false)
}

func TestLargeDisplayCancellationJoinsReader(t *testing.T) {
	testWindowCancellation(t, true)
}

func testWindowCancellation(t *testing.T, display bool) {
	manager := largeTestManager(t)
	path := largeTestFixture(t)
	created := holdIndexFiles(manager)
	windowCreated := make(chan *heldWindowReader, 1)
	manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
		reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
		windowCreated <- reader
		return reader
	}
	session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = nextHeldFile(t, created)
	windowDone := make(chan error, 1)
	go func() {
		read := manager.ReadLargeWindow
		if display {
			read = manager.ReadLargeDisplayWindow
		}
		_, err := read(context.Background(), session.ID, 1, 1, 1)
		windowDone <- err
	}()
	var reader *heldWindowReader
	select {
	case reader = <-windowCreated:
	case <-time.After(time.Second):
		t.Fatal("window did not start")
	}
	select {
	case <-reader.entered:
	case <-time.After(time.Second):
		t.Fatal("window did not reach barrier")
	}
	if _, err := manager.CancelIndex(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-windowDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("window leaked after cancel")
	}
	if _, err := reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("window descriptor remained open")
	}
}

func TestLargeReadGuardsCompactSnapshotsAndFiveCleanupCycles(t *testing.T) {
	path := largeTestFixture(t)
	before, _ := os.ReadFile(path)
	hash := sha256.Sum256(before)
	manager := largeTestManager(t)
	created := holdIndexFiles(manager)
	for cycle := 0; cycle < 5; cycle++ {
		session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
		if err != nil {
			t.Fatal(err)
		}
		held := nextHeldFile(t, created)
		if !session.ReadOnly || session.LargeRead == nil {
			t.Fatal("missing mandatory read-only mode")
		}
		if _, err := manager.SetReadOnly(session.ID, false); !errors.Is(err, ErrLargeReadOnly) {
			t.Fatal("read-only toggle removed large limits")
		}
		if err := manager.Edit(session.ID, 1, 1, "changed"); err == nil {
			t.Fatal("edit permitted")
		}
		if _, _, err := manager.Records(session.ID); !errors.Is(err, ErrLargeReadOnly) {
			t.Fatal("materialization permitted")
		}
		if _, err := manager.Window(session.ID, 1000, 1); err == nil {
			t.Fatal("legacy window fallback permitted")
		}
		if _, err := manager.Save(session.ID, path+".copy", false); err == nil {
			t.Fatal("save as permitted")
		}
		if _, err := manager.Refresh(session.ID, true); err == nil {
			t.Fatal("refresh bypassed large mode")
		}
		if _, err := manager.FilterContains(session.ID, FilterOptions{Query: "value"}); err == nil {
			t.Fatal("filter permitted")
		}
		if _, err := manager.Find(session.ID, FindOptions{Query: "value"}); err == nil {
			t.Fatal("whole-file find permitted")
		}
		copy, _ := manager.Snapshot(session.ID)
		encoded, _ := json.Marshal(copy)
		if len(encoded) > 1<<20 || len(copy.Document.RowIndex.Offsets) != 0 {
			t.Fatal("non-compact session")
		}
		copy.LargeRead.State = "corrupted"
		status, _ := manager.IndexStatus(session.ID)
		if status.State == "corrupted" {
			t.Fatal("snapshot status is mutable across owners")
		}
		if _, err := manager.CancelIndex(session.ID, 1); err != nil {
			t.Fatal(err)
		}
		if _, err := manager.Close(session.ID, true); err != nil {
			t.Fatal(err)
		}
		if len(manager.indexSlots) != 0 {
			t.Fatal("index slot leaked")
		}
		if _, err := held.file.Stat(); !errors.Is(err, os.ErrClosed) {
			t.Fatal("index descriptor leaked")
		}
		manager.mu.Lock()
		remaining := len(manager.sessions)
		manager.mu.Unlock()
		if remaining != 0 {
			t.Fatal("session leaked")
		}
	}
	after, _ := os.ReadFile(path)
	if sha256.Sum256(after) != hash {
		t.Fatal("source bytes changed")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := manager.OpenLargePathContext(ctx, path, "", csvcore.OpenOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestLargeReadSourceChangeDuringWindowDiscardsResult(t *testing.T) {
	for _, test := range []struct {
		name    string
		poll    bool
		display bool
	}{{"window version check", false, false}, {"concurrent status invalidation", true, false},
		{"display version check", false, true}, {"display status invalidation", true, true}} {
		t.Run(test.name, func(t *testing.T) {
			manager := largeTestManager(t)
			path := largeTestFixture(t)
			created := holdIndexFiles(manager)
			windowCreated := make(chan *heldWindowReader, 1)
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				windowCreated <- reader
				return reader
			}
			session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			_ = nextHeldFile(t, created)
			done := make(chan error, 1)
			go func() {
				read := manager.ReadLargeWindow
				if test.display {
					read = manager.ReadLargeDisplayWindow
				}
				window, err := read(context.Background(), session.ID, 1, 1, 1)
				if len(window.Rows) != 0 {
					done <- errors.New("changed-source rows escaped the version check")
					return
				}
				done <- err
			}()
			var reader *heldWindowReader
			select {
			case reader = <-windowCreated:
			case <-time.After(time.Second):
				t.Fatal("window did not start")
			}
			select {
			case <-reader.entered:
			case <-time.After(time.Second):
				t.Fatal("window did not block")
			}
			changed := time.Now().Add(time.Second)
			if err := os.Chtimes(path, changed, changed); err != nil {
				t.Fatal(err)
			}
			if test.poll {
				status, err := manager.IndexStatus(session.ID)
				if err != nil || status.State != "stale" {
					t.Fatalf("status=%+v err=%v", status, err)
				}
				select {
				case <-reader.ctx.Done():
				case <-time.After(time.Second):
					t.Fatal("stale session did not cancel its window context")
				}
			}
			close(reader.release)
			select {
			case err := <-done:
				if !errors.Is(err, ErrLargeSourceStale) {
					t.Fatal(err)
				}
			case <-time.After(time.Second):
				t.Fatal("window did not finish")
			}
			status, err := manager.IndexStatus(session.ID)
			if err != nil || status.State != "stale" {
				t.Fatalf("status=%+v err=%v", status, err)
			}
		})
	}
}

type failingIndexFile struct {
	*os.File
	failure error
}

func (f failingIndexFile) Read([]byte) (int, error) { return 0, f.failure }

func TestLargeReadIndexFailureCodesPreservePreview(t *testing.T) {
	path := largeTestFixture(t)
	for _, test := range []struct {
		name string
		err  error
		code string
	}{
		{"record limit", csvcore.ErrIndexRecordLimit, "resource_limit"},
		{"offset limit", csvcore.ErrIndexOffsetLimit, "resource_limit"},
		{"unsupported format", csvcore.ErrProgressiveFormat, "format_unsupported"},
		{"read failure", io.ErrUnexpectedEOF, "index_failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			manager := largeTestManager(t)
			opened := make(chan *os.File, 1)
			manager.indexSource = func(file *os.File) io.ReadCloser {
				opened <- file
				return failingIndexFile{File: file, failure: test.err}
			}
			session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			failed := waitIndexState(t, manager, session.ID, "failed")
			if failed.ErrorCode != test.code || failed.TotalRowsFinal || failed.AvailableRows != len(session.Document.Preview) {
				t.Fatalf("failed=%+v", failed)
			}
			if _, err := (<-opened).Stat(); !errors.Is(err, os.ErrClosed) {
				t.Fatal("failed index leaked its descriptor")
			}
			window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1)
			if err != nil || window.Rows[0][1] != largeTestValue {
				t.Fatalf("failure lost valid preview: window=%+v err=%v", window, err)
			}
		})
	}
}

func TestLargeReadFailedIndexCanRetryNewGeneration(t *testing.T) {
	path := largeTestFixture(t)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString("2,\"unfinished")
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitIndexState(t, manager, session.ID, "failed")
	if failed.TotalRowsFinal || failed.IndexedRows != largeTestRows+1 || failed.ErrorCode != "index_failed" {
		t.Fatalf("failed=%+v", failed)
	}
	info, _ := os.Stat(path)
	if err := os.Truncate(path, info.Size()-int64(len("2,\"unfinished"))); err != nil {
		t.Fatal(err)
	}
	// Polling can invalidate the old source while a retry is being prepared.
	stopPolling := make(chan struct{})
	pollDone := make(chan struct{})
	go func() {
		defer close(pollDone)
		for {
			select {
			case <-stopPolling:
				return
			default:
				_, _ = manager.IndexStatus(session.ID)
			}
		}
	}()
	retried, retryErr := manager.RetryIndexContext(context.Background(), session.ID, 1)
	close(stopPolling)
	<-pollDone
	if retryErr != nil || retried.LargeRead.Generation != 2 {
		t.Fatalf("retry=%v", retryErr)
	}
	ready := waitIndexState(t, manager, session.ID, "ready")
	if ready.IndexedRows != largeTestRows+1 {
		t.Fatalf("ready=%+v", ready)
	}
	window, err := manager.ReadLargeWindow(context.Background(), session.ID, 2, 1, 1)
	if err != nil || window.Rows[0][1] != largeTestValue {
		t.Fatalf("retry window err=%v", err)
	}
}

func TestLargeReadAdmissionIsBounded(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	_ = holdIndexFiles(manager)
	for i := 0; i < maxLargeSessions; i++ {
		if _, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{}); err == nil {
		t.Fatal("unbounded large sessions admitted")
	}
}

func TestLargeReadMidScanCancellationRetainsPublishedPrefix(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	created := make(chan *heldIndexFile, 3)
	manager.indexSource = func(file *os.File) io.ReadCloser {
		held := &heldIndexFile{file: file, entered: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{}), blockAfter: 512 << 10}
		created <- held
		return held
	}
	for run := 0; run < 3; run++ {
		session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
		if err != nil {
			t.Fatal(err)
		}
		held := nextHeldFile(t, created)
		before, err := manager.IndexStatus(session.ID)
		if err != nil || before.IndexedRows <= 160 || before.State != "indexing" {
			t.Fatalf("before=%+v err=%v", before, err)
		}
		started := time.Now()
		after, err := manager.CancelIndex(session.ID, 1)
		if err != nil || after.State != "cancelled" || after.IndexedRows < before.IndexedRows || after.ProcessedBytes < before.ProcessedBytes || time.Since(started) > time.Second {
			t.Fatalf("after=%+v err=%v", after, err)
		}
		if _, err := held.file.Stat(); !errors.Is(err, os.ErrClosed) {
			t.Fatal("cancelled index file is open")
		}
		window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, after.AvailableRows-1, 2)
		if err != nil || len(window.Rows) != 1 || !window.Pending || window.Rows[0][1] != largeTestValue {
			t.Fatalf("prefix window=%+v err=%v", window, err)
		}
		if _, err := manager.Close(session.ID, true); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLargeReadAlreadyCancelledRetryKeepsIndexRunning(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	created := holdIndexFiles(manager)
	session, err := manager.OpenLargePathContext(context.Background(), path, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	held := nextHeldFile(t, created)
	before, err := manager.IndexStatus(session.ID)
	if err != nil || before.State != "indexing" {
		t.Fatal(before, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := manager.RetryIndexContext(ctx, session.ID, 1); !errors.Is(err, context.Canceled) {
		t.Fatal("expected cancelled request", err)
	}
	select {
	case <-held.closed:
		t.Fatal("cancelled retry stopped the existing reader")
	default:
	}
	after, err := manager.IndexStatus(session.ID)
	if err != nil || after.State != "indexing" || after.Generation != before.Generation || after.IndexedRows != before.IndexedRows {
		t.Fatal("cancelled retry changed the current index", before, after, err)
	}
	close(held.release)
	waitIndexState(t, manager, session.ID, "ready")
}

func TestLargeReadPagedIndexLifecycle(t *testing.T) {
	path := largeTestFixture(t)
	root := t.TempDir()
	manager := largeTestManager(t)
	manager.newOffsets = func(string) (*csvcore.PagedOffsets, error) { return csvcore.NewPagedOffsets(root) }
	for cycle := 0; cycle < 3; cycle++ {
		session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
		if err != nil {
			t.Fatal(err)
		}
		waitIndexState(t, manager, session.ID, "ready")
		entries, err := os.ReadDir(root)
		if err != nil || len(entries) != 1 {
			t.Fatalf("entries=%v err=%v", entries, err)
		}
		oldDir := filepath.Join(root, entries[0].Name())
		info, err := os.Stat(filepath.Join(oldDir, "offsets.bin"))
		if err != nil || info.Size() != (largeTestRows+1)*8 {
			t.Fatalf("offset size err=%v", err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := manager.RetryIndexContext(ctx, session.ID, 1); !errors.Is(err, context.Canceled) {
			t.Fatal("cancelled retry succeeded", err)
		}
		window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, largeTestRows, 1)
		if err != nil || len(window.Rows) != 1 || window.Rows[0][1] != largeTestValue {
			t.Fatalf("old prefix lost: %v", err)
		}
		if _, err := os.Stat(oldDir); err != nil {
			t.Fatal("failed retry removed usable index", err)
		}
		retried, err := manager.RetryIndexContext(context.Background(), session.ID, 1)
		if err != nil || retried.LargeRead.Generation != 2 {
			t.Fatalf("retry=%+v err=%v", retried, err)
		}
		if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
			t.Fatal("successful retry retained old index", err)
		}
		waitIndexState(t, manager, session.ID, "ready")
		if _, err := manager.Close(session.ID, true); err != nil {
			t.Fatal(err)
		}
		entries, err = os.ReadDir(root)
		if err != nil || len(entries) != 0 {
			t.Fatalf("close left caches=%v err=%v", entries, err)
		}
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("source removed", err)
	}
}

func TestLargeReadPagedIndexCreationFailureRetainsPreview(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	manager.newOffsets = func(string) (*csvcore.PagedOffsets, error) { return nil, csvcore.ErrIndexStorage }
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status := waitIndexState(t, manager, session.ID, "failed")
	if status.ErrorCode != "index_storage" {
		t.Fatalf("status=%+v", status)
	}
	window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1)
	if err != nil || window.Rows[0][1] != largeTestValue {
		t.Fatalf("preview lost: %v", err)
	}
}
