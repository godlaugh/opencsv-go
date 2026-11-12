package document

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeSortedScanFullOrderSearchAndReaderLifecycle(t *testing.T) {
	manager := largeTestManager(t)
	path := largeFilterFixture(t)
	before := hashSortSource(t, path)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	sortJob, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{
		{Column: 1, Mode: SortText}, {Column: 0, Mode: SortNumber, Descending: true},
	}})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitSort(t, manager, sortJob.QueryIdentity)
	expected := func(ordinal int) int {
		group, offset := ordinal/(largeTestRows/4), ordinal%(largeTestRows/4)
		return largeTestRows - (largeTestRows-group)%4 - offset*4
	}
	var opened int
	var source *os.File
	manager.windowSource = func(_ context.Context, file *os.File) io.ReaderAt {
		opened++
		source = file
		return file
	}
	manager.mu.Lock()
	view := manager.sessions[session.ID].large.view
	view.readers.Add(1)
	manager.mu.Unlock()
	visited, progressed := 0, 0
	err = manager.scanSortedRows(ctx, view, func(ordinal, row int, record []string) error {
		if ordinal != visited || row != expected(ordinal) || len(record) != 3 || record[0] != strconv.Itoa(row) || record[1] != fmt.Sprintf("group_%d", row%4) || record[2] != largeTestValue {
			return fmt.Errorf("sorted scan differs at ordinal %d, source %d", ordinal, row)
		}
		visited++
		return nil
	}, func(rows int) error {
		if rows < progressed || rows > visited || rows-progressed > 1024 {
			return errors.New("dishonest sorted progress")
		}
		progressed = rows
		return nil
	})
	view.readers.Done()
	if err != nil || visited != largeTestRows || progressed != largeTestRows || opened != 1 {
		t.Fatalf("sorted scan rows=%d progress=%d opened=%d: %v", visited, progressed, opened, err)
	}
	if _, err := source.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("scan retained its source descriptor", err)
	}
	pageCreated := make(chan *heldWindowReader, 1)
	if !view.sorted.HasSearchMap() {
		t.Fatal("production sort did not prepare its search map")
	}
	var scanOpens atomic.Int32
	manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
		if scanOpens.Add(1) != 2 {
			return file
		}
		held := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
		pageCreated <- held
		return held
	}
	column := 2
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Column: &column})
	if err != nil {
		t.Fatal(err)
	}
	pageHeld := <-pageCreated
	select {
	case <-pageHeld.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("sorted search did not reach its sequential source scan")
	}
	partial, err := manager.LargeSearchStatus(search.QueryIdentity)
	if err != nil || partial.Matches != 1024 || partial.ProcessedRows != 1024 || partial.TotalFinal || partial.State != "running" || partial.Phase != "scanning-source" {
		t.Fatal("sorted prefix was not progressively published", partial, err)
	}
	prefix, err := manager.LargeSearchPage(ctx, search.QueryIdentity, 1000, 24)
	if err != nil || len(prefix.Matches) != 24 {
		t.Fatal(prefix, err)
	}
	for i, match := range prefix.Matches {
		if match.Row != expected(1000+i) || match.ViewRow == nil || *match.ViewRow != 1000+i {
			t.Fatal("published prefix used physical order", prefix)
		}
	}
	close(pageHeld.release)
	search = waitSearch(t, manager, search.QueryIdentity, func(status SearchStatus) bool { return status.TotalFinal })
	if search.Matches != largeTestRows || search.ProcessedRows != largeTestRows {
		t.Fatal(search)
	}
	manager.mu.Lock()
	log := manager.sessions[session.ID].large.search.log
	manager.mu.Unlock()
	for start := 0; start < largeTestRows; start += 4096 {
		ids, err := log.Window(ctx, search.Matches, int64(start), 4096)
		if err != nil || len(ids) != min(4096, largeTestRows-start)*3 {
			t.Fatal("incomplete search log", start, err)
		}
		for i := 0; i < len(ids); i += 3 {
			ordinal := start + i/3
			if int(ids[i]) != expected(ordinal) || ids[i+1] != 2 || int(ids[i+2]) != ordinal {
				t.Fatal("physical read order leaked into match order", ordinal, ids[i:i+3])
			}
		}
	}
	for _, offset := range []int64{0, 10001, largeTestRows - 1} {
		page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, offset, 1)
		if err != nil || len(page.Matches) != 1 || page.Matches[0].Row != expected(int(offset)) || page.Matches[0].ViewRow == nil || int64(*page.Matches[0].ViewRow) != offset {
			t.Fatal(page, err)
		}
	}
	if hashSortSource(t, path) != before {
		t.Fatal("sorted scans changed the source")
	}
	created := make(chan *heldWindowReader, 1)
	manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
		reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
		created <- reader
		return reader
	}
	// Change options so cancellation exercises a fresh scan, not completed-result reuse.
	previous := search.QueryIdentity
	search, err = manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Column: &column, CaseSensitive: true})
	if err != nil {
		t.Fatal(err)
	}
	if search.QueryIdentity == previous {
		t.Fatal("changed search options reused the completed result")
	}
	var held *heldWindowReader
	select {
	case held = <-created:
	case <-time.After(5 * time.Second):
		t.Fatal("fresh search did not open its source")
	}
	select {
	case <-held.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("fresh search did not enter its source read")
	}
	started := time.Now()
	cancelled, err := manager.CancelLargeSearch(search.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || cancelled.TotalFinal || cancelled.Matches != 0 || time.Since(started) > time.Second {
		t.Fatal("blocked sorted search did not join", cancelled, err)
	}
	if _, err := held.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("cancelled sorted scan retained its source", err)
	}
	search, err = manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "read-only-value", Column: &column, CaseSensitive: true})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case held = <-created:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled search did not restart")
	}
	select {
	case <-held.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("restarted search did not enter its source read")
	}
	manager.mu.Lock()
	worker := manager.sessions[session.ID].large.search
	manager.mu.Unlock()
	file, err := os.OpenFile(path, os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := file.WriteAt([]byte("ID"), 0)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		t.Fatal(err)
	}
	close(held.release)
	select {
	case <-worker.done:
	case <-time.After(time.Second):
		t.Fatal("changed source did not stop sorted search")
	}
	if _, err := manager.LargeSearchStatus(search.QueryIdentity); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal("changed mapped batch was published", err)
	}
	if worker.status.Matches != 0 || worker.status.TotalFinal {
		t.Fatal(worker.status)
	}
	if current, err := manager.CurrentLargeView(session.ID, 1); !errors.Is(err, ErrLargeSourceStale) || current.QueryIdentity == ready.Result.QueryIdentity {
		t.Fatal("invalid source kept an accepted view", current, err)
	}
}
