package document

import (
	"errors"
	"io"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

type heldCleanupIndexFile struct {
	*heldIndexFile
	closing     chan struct{}
	finish      chan struct{}
	cleanupOnce sync.Once
}

func (file *heldCleanupIndexFile) Close() error {
	file.cleanupOnce.Do(func() {
		close(file.closing)
		<-file.finish
		_ = file.heldIndexFile.Close()
	})
	return nil
}

func TestCloseAllJoinsAlreadyRemovingLargeSession(t *testing.T) {
	manager := largeTestManager(t)
	finish := make(chan struct{})
	var release sync.Once
	unblock := func() { release.Do(func() { close(finish) }) }
	t.Cleanup(unblock)
	created := make(chan *heldCleanupIndexFile, 1)
	manager.indexSource = func(source *os.File) io.ReadCloser {
		file := &heldCleanupIndexFile{
			heldIndexFile: &heldIndexFile{file: source, entered: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})},
			closing:       make(chan struct{}), finish: finish,
		}
		created <- file
		return file
	}
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "closing", csvcore.OpenOptions{IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	var file *heldCleanupIndexFile
	select {
	case file = <-created:
	case <-time.After(5 * time.Second):
		t.Fatal("index reader did not start")
	}
	closed := make(chan error, 1)
	go func() {
		_, err := manager.Close(session.ID, true)
		closed <- err
	}()
	t.Cleanup(func() {
		unblock()
		select {
		case err := <-closed:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(5 * time.Second):
			t.Error("document close did not join after releasing the reader")
		}
	})
	select {
	case <-file.closing:
	case <-time.After(5 * time.Second):
		t.Fatal("reader cleanup did not start")
	}
	manager.mu.Lock()
	removed := manager.sessions[session.ID] == nil
	manager.mu.Unlock()
	if !removed {
		t.Fatal("test requires session removal before physical cleanup")
	}
	if _, err := file.file.Stat(); err != nil {
		t.Fatalf("reader closed before release: %v", err)
	}

	finished := make(chan struct{}, 2)
	for range 2 {
		go func() { manager.CloseAll(); finished <- struct{}{} }()
	}
	select {
	case <-finished:
		t.Fatal("CloseAll returned while a removed session still owned an open reader")
	case <-time.After(50 * time.Millisecond):
	}
	unblock()
	for range 2 {
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Fatal("CloseAll did not finish after reader cleanup")
		}
	}
	if _, err := file.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("CloseAll left the source descriptor open: %v", err)
	}
	manager.mu.Lock()
	sessions, slots := len(manager.sessions), len(manager.indexSlots)
	manager.mu.Unlock()
	if sessions != 0 || slots != 0 {
		t.Fatalf("retained sessions=%d index slots=%d", sessions, slots)
	}
}
