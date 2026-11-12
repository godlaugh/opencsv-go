package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeReadThresholdAndSmallRecovery(t *testing.T) {
	path := largeTestFixture(t)
	if err := os.Truncate(path, LargeFileThreshold); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{PreviewRows: 4, IndexRows: 4})
	if err != nil || session.ReadOnly || session.LargeRead != nil {
		t.Fatalf("10 MB boundary became read-only: %+v %v", session, err)
	}
	_, _ = manager.Close(session.ID, true)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteString("\n")
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	session, err = manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{PreviewRows: 4})
	if err != nil || session.LargeRead == nil || !session.ReadOnly {
		t.Fatalf("10 MB + 1 did not select large mode: %+v %v", session, err)
	}
	small := filepath.Join(t.TempDir(), "small.csv")
	if err := os.WriteFile(small, []byte("id,note\n1,original\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	recovery, err := manager.OpenPath(small, SourceFile, "", csvcore.OpenOptions{IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(recovery.ID, 1, 1, "unsaved"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(small); err != nil {
		t.Fatal(err)
	}
	destination := filepath.Join(t.TempDir(), "recovered.csv")
	if _, err := manager.Save(recovery.ID, destination, false); err != nil {
		t.Fatalf("small cached draft could not Save As after source deletion: %v", err)
	}
	data, err := os.ReadFile(destination)
	if err != nil || string(data) != "id,note\n1,unsaved\n" {
		t.Fatalf("recovered bytes: %q %v", data, err)
	}
}

func TestLargeReadRoutingAndCloseAll(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	created := holdIndexFiles(manager)
	first, err := manager.OpenPathContext(context.Background(), path, SourceFile, "first", csvcore.OpenOptions{IndexRows: -1})
	if err != nil || first.LargeRead == nil || !first.ReadOnly {
		t.Fatalf("size policy did not select large mode: %+v %v", first, err)
	}
	file := nextHeldFile(t, created)
	second, err := manager.OpenPath(path, SourceFile, "second", csvcore.OpenOptions{IndexRows: -1})
	if err != nil || second.LargeRead == nil || second.LargeRead.State != "queued" {
		t.Fatalf("second session is not queued: %+v %v", second, err)
	}
	for _, kind := range []SourceKind{SourceStdin, SourceUpload, SourceSQLResult, "unknown"} {
		imported, err := manager.OpenPath(path, kind, "imported", csvcore.OpenOptions{})
		if err != nil || imported.LargeRead == nil || !imported.ReadOnly || imported.SourceKind != kind || imported.OriginalPath != "" {
			t.Fatalf("source kind %s did not retain bounded admission and provenance: %+v %v", kind, imported, err)
		}
		if _, err := manager.Window(imported.ID, 0, 1); err == nil {
			t.Fatalf("source kind %s bypassed generation-aware reads", kind)
		}
		if err := manager.CheckFullDocumentAccess(imported.ID); !errors.Is(err, ErrLargeReadOnly) {
			t.Fatalf("source kind %s bypassed materialization protection: %v", kind, err)
		}
	}
	if session := manager.Add(csvcore.Document{}, SourceFile, "bypass", path, path); session != nil {
		t.Fatal("Add admitted an unbounded large-file session")
	}
	manager.CloseAll()
	select {
	case <-file.closed:
	default:
		t.Fatal("CloseAll returned before source closed")
	}
	if _, err := file.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("source FD still open: %v", err)
	}
	manager.mu.Lock()
	remaining := len(manager.sessions)
	slots := len(manager.indexSlots)
	manager.mu.Unlock()
	if remaining != 0 || slots != 0 {
		t.Fatalf("CloseAll retained sessions=%d slots=%d", remaining, slots)
	}
	if _, err := manager.OpenPath(path, SourceFile, "closed", csvcore.OpenOptions{}); !errors.Is(err, ErrManagerClosed) {
		t.Fatalf("closed manager admitted session: %v", err)
	}
	if session := manager.Add(csvcore.Document{}, SourceFile, "closed", "", ""); session != nil {
		t.Fatal("closed manager admitted Add")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("CloseAll removed source: %v", err)
	}
}

func TestLargeReadFileStatusInvalidatesDeletedSource(t *testing.T) {
	path := largeTestFixture(t)
	manager := largeTestManager(t)
	created := holdIndexFiles(manager)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	file := nextHeldFile(t, created)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	status, err := manager.FileStatus(session.ID)
	if err != nil || !status.Missing || !status.ChangedExternally {
		t.Fatalf("missing file status: %+v %v", status, err)
	}
	snapshot, _ := manager.Snapshot(session.ID)
	if snapshot.LargeRead.State != "stale" || len(snapshot.Document.Preview) != 0 {
		t.Fatal("file-status did not invalidate stale data")
	}
	_, _ = manager.Close(session.ID, true)
	select {
	case <-file.closed:
	default:
		t.Fatal("deleted source reader remained open")
	}
}
