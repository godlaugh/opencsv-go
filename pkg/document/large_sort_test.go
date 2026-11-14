package document

import (
	"context"
	"crypto/sha256"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func waitSort(t *testing.T, manager *Manager, identity QueryIdentity) LargeSortStatus {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		status, err := manager.LargeSortStatus(identity)
		if err != nil {
			t.Fatal(err)
		}
		if status.Result != nil {
			return status
		}
		if status.State != "running" {
			t.Fatal(status)
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("sort did not publish")
	return LargeSortStatus{}
}

func assertSortedMap(t *testing.T, manager *Manager, status LargeViewStatus, expected []int64) {
	t.Helper()
	manager.mu.Lock()
	view := manager.sessions[status.DocumentID].large.view
	view.readers.Add(1)
	manager.mu.Unlock()
	defer view.readers.Done()
	if !status.TotalFinal || status.Rows != int64(len(expected)) || view.sorted == nil {
		t.Fatal(status)
	}
	for start := 0; start < len(expected); start += 4096 {
		actual, err := view.sorted.Window(int64(start), min(4096, len(expected)-start))
		if err != nil || !slices.Equal(actual, expected[start:start+len(actual)]) || len(actual) != min(4096, len(expected)-start) {
			t.Fatalf("complete permutation differs at %d: %v", start, err)
		}
	}
}

func hashSortSource(t *testing.T, path string) string {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%x", hash.Sum(nil))
}

func TestLargeSortGlobalStableSearchFilterCompositionAndClear(t *testing.T) {
	manager := largeTestManager(t)
	path := largeFilterFixture(t)
	before := hashSortSource(t, path)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitSort(t, manager, job.QueryIdentity)
	want := make([]int64, largeTestRows)
	for i := range want {
		want[i] = int64(largeTestRows - i)
	}
	assertSortedMap(t, manager, *ready.Result, want)
	reused, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil || reused.Phase != "cached" || reused.Result == nil || reused.Result.QueryIdentity != ready.Result.QueryIdentity {
		t.Fatal(reused, err)
	}
	reused.Result.SortKeys[0].Column = 100
	reused.Result.ReplayKeys[0].Column = 100
	kept, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil || kept.SortKeys[0].Column != 0 || kept.ReplayKeys[0].Column != 0 {
		t.Fatal("sort result aliases mutable request state", kept, err)
	}
	if _, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: "invalid"}}}); err == nil {
		t.Fatal("invalid sort mode accepted")
	}
	for _, start := range []int{0, 49137, largeTestRows - 160} {
		window, err := manager.ReadLargeViewWindow(ctx, ready.Result.QueryIdentity, start, 160)
		if err != nil || len(window.Rows) != 160 {
			t.Fatal(start, err)
		}
		for i, record := range window.Rows {
			if record[0] != strconv.FormatInt(want[start+i], 10) || int64(window.SourceRows[i]) != want[start+i] {
				t.Fatal("sorted window lost source coordinates", start, i, record)
			}
		}
	}
	column := 0
	search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "1", Column: &column, WholeCell: true})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(30 * time.Second)
	for search.State == "running" && time.Now().Before(deadline) {
		search, err = manager.LargeSearchStatus(search.QueryIdentity)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, 0, 10)
	if err != nil || !search.TotalFinal || search.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != 1 || page.Matches[0].ViewRow == nil || *page.Matches[0].ViewRow != largeTestRows-1 {
		t.Fatal(search, page, err)
	}
	// Stable ties must preserve the previous descending view, not source order.
	previous := *ready.Result
	job, err = manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: SortText}}})
	if err != nil {
		t.Fatal(err)
	}
	ready = waitSort(t, manager, job.QueryIdentity)
	sort.SliceStable(want, func(i, j int) bool { return want[i]%4 < want[j]%4 })
	assertSortedMap(t, manager, *ready.Result, want)
	if ready.Result.ReplayUnavailable || !slices.Equal(ready.Result.ReplayKeys, []SortKey{
		{Column: 1, Mode: SortText}, {Column: 0, Mode: SortNumber, Descending: true},
	}) {
		t.Fatal("lost inherited stable tie order", ready.Result)
	}
	if _, err := manager.LargeSearchStatus(search.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal("old search survived sort", err)
	}
	if _, err := manager.ReadLargeViewWindow(ctx, previous.QueryIdentity, 0, 1); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal(err)
	}
	// Rebuild from source with only query semantics, never a saved row map.
	replay := append([]SortKey(nil), ready.Result.ReplayKeys...)
	if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	job, err = manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: replay, Filter: &LargeFilterOptions{}})
	if err != nil {
		t.Fatal(err)
	}
	ready = waitSort(t, manager, job.QueryIdentity)
	assertSortedMap(t, manager, *ready.Result, want)
	job, err = manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: SortText}}})
	if err != nil {
		t.Fatal(err)
	}
	ready = waitSort(t, manager, job.QueryIdentity)
	column = 1
	pending, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, Values: []string{"group_1"}})
	if err != nil || pending.PendingSort == nil || pending.QueryIdentity != ready.Result.QueryIdentity {
		t.Fatal(pending, err)
	}
	ready = waitSort(t, manager, *pending.PendingSort)
	want = want[:0]
	for row := int64(1); row <= largeTestRows; row += 4 {
		want = append(want, row)
	}
	assertSortedMap(t, manager, *ready.Result, want)
	if len(ready.Result.SortKeys) != 1 || ready.Result.SortKeys[0].Column != 1 {
		t.Fatal(ready)
	}
	if !slices.Equal(ready.Result.ReplayKeys, ready.Result.SortKeys) {
		t.Fatal("changed filter retained old tie rules", ready.Result)
	}
	values, err := manager.StartLargeValues(ctx, session.ID, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	// Values jobs can be cancelled while traversing the sorted mapping.
	if _, err := manager.CancelLargeValues(values.QueryIdentity); err != nil {
		t.Fatal(err)
	}
	pending, err = manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "absent-value"})
	if err != nil || pending.PendingSort == nil {
		t.Fatal(pending, err)
	}
	empty := waitSort(t, manager, *pending.PendingSort)
	assertSortedMap(t, manager, *empty.Result, nil)
	emptyWindow, err := manager.ReadLargeViewWindow(ctx, empty.Result.QueryIdentity, 0, 160)
	if err != nil || len(emptyWindow.Rows) != 0 || !emptyWindow.TotalRowsFinal || emptyWindow.Pending {
		t.Fatal(emptyWindow, err)
	}
	repeated, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "absent-value"})
	if err != nil || repeated.PendingSort != nil || repeated.QueryIdentity != empty.Result.QueryIdentity {
		t.Fatal("identical filtered sort did not reuse view", repeated, err)
	}
	cleared, err := manager.ClearLargeView(session.ID, 1)
	if err != nil || cleared.Active || cleared.PendingSort != nil || len(cleared.SortKeys) != 0 || cleared.Rows != largeTestRows {
		t.Fatal(cleared, err)
	}
	if hashSortSource(t, path) != before {
		t.Fatal("sort changed the source")
	}
}

func TestLargeSortReplayTypedTiesAndExplicitFilterReset(t *testing.T) {
	manager := largeTestManager(t)
	path := filepath.Join(t.TempDir(), "replay.csv")
	var data strings.Builder
	data.WriteString("id,value,padding\n")
	values := []string{"1", "001", "1.0"}
	const count = 12000
	for row := 1; row <= count; row++ {
		fmt.Fprintf(&data, "%d,%s,%s\n", row, values[(row-1)%3], strings.Repeat("x", 1024))
	}
	if err := os.WriteFile(path, []byte(data.String()), 0600); err != nil {
		t.Fatal(err)
	}
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil || session.LargeRead == nil {
		t.Fatal(session, err)
	}
	run := func(keys []SortKey, filter *LargeFilterOptions) LargeSortStatus {
		t.Helper()
		job, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: keys, Filter: filter})
		if err != nil {
			t.Fatal(err)
		}
		return waitSort(t, manager, job.QueryIdentity)
	}
	run([]SortKey{{Column: 1, Mode: SortText}}, &LargeFilterOptions{})
	ready := run([]SortKey{{Column: 1, Mode: SortNumber}}, nil)
	if !slices.Equal(ready.Result.ReplayKeys, []SortKey{{Column: 1, Mode: SortNumber}, {Column: 1, Mode: SortText}}) {
		t.Fatal("different typed equality lost its tie breaker", ready.Result)
	}
	want := make([]int64, count)
	for i := range want {
		want[i] = int64(i + 1)
	}
	sort.SliceStable(want, func(i, j int) bool { return values[(want[i]-1)%3] < values[(want[j]-1)%3] })
	assertSortedMap(t, manager, *ready.Result, want)
	keys := append([]SortKey(nil), ready.Result.ReplayKeys...)
	if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	ready = run(keys, &LargeFilterOptions{})
	assertSortedMap(t, manager, *ready.Result, want)
	run([]SortKey{{Column: 1, Mode: SortNumber}}, nil)
	ready = run([]SortKey{{Column: 1, Mode: SortNumber}}, &LargeFilterOptions{})
	for i := range want {
		want[i] = int64(i + 1)
	}
	assertSortedMap(t, manager, *ready.Result, want)
	if len(ready.Result.ReplayKeys) != 1 {
		t.Fatal("explicit filter incorrectly reused inherited text ties", ready.Result)
	}
}

func TestLargeSortQueueCancellationCloseAndSmallEdits(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	first, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = nextHeldFile(t, gates)
	options := LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber}}}
	active, err := manager.StartLargeSort(context.Background(), first.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for active.Rows != 159 && time.Now().Before(deadline) {
		active, err = manager.LargeSortStatus(active.QueryIdentity)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	if active.Rows != 159 {
		t.Fatal(active)
	}
	second, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	queued, err := manager.StartLargeSort(context.Background(), second.ID, 1, options)
	if err != nil || queued.Phase != "queued" {
		t.Fatal(queued, err)
	}
	manager.mu.Lock()
	worker := manager.sessions[second.ID].large.sort
	manager.mu.Unlock()
	started := time.Now()
	cancelled, err := manager.CancelLargeSort(queued.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || worker.store != nil || time.Since(started) > time.Second {
		t.Fatal(cancelled, err)
	}
	if _, err := manager.StartLargeSort(context.Background(), second.ID, 1, options); err != nil {
		t.Fatal(err)
	}
	started = time.Now()
	if _, err := manager.Close(second.ID, true); err != nil || time.Since(started) > time.Second {
		t.Fatal("queued close", err)
	}
	path := filepath.Join(t.TempDir(), "small.csv")
	if err := os.WriteFile(path, []byte("id,value\n1,small\n"), 0600); err != nil {
		t.Fatal(err)
	}
	small, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Edit(small.ID, 1, 1, "edited while sorting"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.CancelLargeSort(active.QueryIdentity); err != nil {
		t.Fatal(err)
	}
}

func TestLargeSortCancelSupersedePreparedAndStaleNeverPublish(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	path := largeFilterFixture(t)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	gate := nextHeldFile(t, gates)
	ctx := context.Background()
	options := LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}}
	first, err := manager.StartLargeSort(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for first.Rows != 159 && time.Now().Before(deadline) {
		first, err = manager.LargeSortStatus(first.QueryIdentity)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	if first.Rows != 159 || first.Result != nil {
		t.Fatal(first)
	}
	current, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil || current.Active || current.PendingSort == nil || current.ViewVersion != 1 {
		t.Fatal(current, err)
	}
	manager.mu.Lock()
	owned := manager.sessions[session.ID]
	owned.LargeRead.Generation++
	transition := cloneSession(owned)
	owned.LargeRead.Generation--
	manager.mu.Unlock()
	if transition.LargeView.Generation != 2 || transition.LargeView.PendingSort != nil {
		t.Fatal("snapshot retained previous generation's pending sort", transition.LargeView)
	}
	second, err := manager.StartLargeSort(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSortStatus(first.QueryIdentity); !errors.Is(err, ErrQueryIdentity) {
		t.Fatal(err)
	}
	started := time.Now()
	cancelled, err := manager.CancelLargeSort(second.QueryIdentity)
	if err != nil || cancelled.State != "cancelled" || cancelled.Result != nil || time.Since(started) > time.Second {
		t.Fatal(cancelled, err)
	}
	current, err = manager.CurrentLargeView(session.ID, 1)
	if err != nil || current.Active || current.PendingSort != nil || current.ViewVersion != 1 {
		t.Fatal(current, err)
	}
	close(gate.release)
	job, err := manager.StartLargeSort(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	worker := manager.sessions[session.ID].large.sort
	manager.mu.Unlock()
	select {
	case <-worker.done:
	case <-time.After(30 * time.Second):
		t.Fatal("sort worker did not finish")
	}
	current, err = manager.CurrentLargeView(session.ID, 1)
	if err != nil || current.Active {
		t.Fatal("worker published without the control transaction", current, err)
	}
	if _, err := manager.CancelLargeSort(job.QueryIdentity); err != nil || worker.store != nil {
		t.Fatal("prepared sort retained storage", err)
	}
	job, err = manager.StartLargeSort(ctx, session.ID, 1, options)
	if err != nil {
		t.Fatal(err)
	}
	manager.mu.Lock()
	worker = manager.sessions[session.ID].large.sort
	manager.mu.Unlock()
	select {
	case <-worker.done:
	case <-time.After(30 * time.Second):
		t.Fatal("second worker did not finish")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSortStatus(job.QueryIdentity); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal("stale sort published", err)
	}
	if _, err := manager.Close(session.ID, true); err != nil || worker.store != nil {
		t.Fatal("stale candidate not reclaimed", err)
	}
}

func TestLargeSortWorkbookAndBlockedOldReaderPublication(t *testing.T) {
	manager := largeTestManager(t)
	header := true
	session, err := manager.OpenPath(largeWorkbookFixture(t, false), SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}, {Column: 8, Mode: SortText}}})
	if err != nil {
		t.Fatal(err)
	}
	ready := waitSort(t, manager, job.QueryIdentity)
	want := make([]int64, 300)
	manager.mu.Lock()
	owned := manager.sessions[session.ID]
	owned.LargeRead.Generation++
	transition := cloneSession(owned)
	owned.LargeRead.Generation--
	manager.mu.Unlock()
	if transition.LargeView.Generation != 2 || transition.LargeView.Active || len(transition.LargeView.SortKeys) != 0 {
		t.Fatal("snapshot retained previous generation's mapped view", transition.LargeView)
	}
	for i := range want {
		want[i] = int64(300 - i)
	}
	assertSortedMap(t, manager, *ready.Result, want)
	window, err := manager.ReadLargeViewWindow(ctx, ready.Result.QueryIdentity, 0, 2)
	if err != nil || window.Rows[0][0] != "300" || len(window.Rows[1]) != 1 || window.Rows[1][0] != "299" {
		t.Fatal(window, err)
	}
	manager.mu.Lock()
	view := manager.sessions[session.ID].large.view
	view.readers.Add(1)
	manager.mu.Unlock()
	visited := 0
	err = manager.scanSortedRows(ctx, view, func(ordinal, source int, record []string) error {
		if ordinal != visited || source != 300-ordinal {
			return fmt.Errorf("worksheet sorted position %d/%d", ordinal, source)
		}
		if source == 1 {
			if len(record) != 0 {
				return errors.New("missing worksheet row gained values")
			}
		} else if len(record) == 0 || record[0] != strconv.Itoa(source) {
			return errors.New("worksheet values changed order")
		}
		if source == 300 && (len(record) != 9 || record[8] != "CR\r\nLF") {
			return errors.New("worksheet multiline cell changed")
		}
		visited++
		return nil
	}, func(int) error { return nil })
	view.readers.Done()
	if err != nil || visited != 300 {
		t.Fatal("complete sorted worksheet scan", visited, err)
	}
	if _, err := manager.SwitchWorksheetContext(ctx, session.ID, 1, "Other", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.LargeSortStatus(job.QueryIdentity); err == nil {
		t.Fatal("old sheet sort survived")
	}
	current, err := manager.CurrentLargeView(session.ID, 2)
	if err != nil || current.Active || len(current.SortKeys) != 0 {
		t.Fatal(current, err)
	}

	// A pinned old view must not prevent publishing/reclaiming its replacement.
	csvSession, err := manager.OpenPath(largeFilterFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	filtered, err := manager.StartLargeFilter(ctx, csvSession.ID, 1, LargeFilterOptions{})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, filtered.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
	created := make(chan *heldWindowReader, 1)
	var claimed atomic.Bool
	manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
		if claimed.Swap(true) {
			return file
		}
		reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
		created <- reader
		return reader
	}
	readDone := make(chan error, 1)
	go func() { _, err := manager.ReadLargeViewWindow(ctx, filtered.QueryIdentity, 10, 20); readDone <- err }()
	reader := <-created
	<-reader.entered
	job, err = manager.StartLargeSort(ctx, csvSession.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	ready = waitSort(t, manager, job.QueryIdentity)
	select {
	case err := <-readDone:
		if err == nil {
			t.Fatal("old window succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("old reader not joined")
	}
	if ready.Result.Rows != largeTestRows {
		t.Fatal(ready)
	}
}

func TestLargeSortTypedModesFullOracle(t *testing.T) {
	values := []string{
		"9007199254740993", "9007199254740992", "001", "1.0", "-2", "bad", "", "  ", "2024-01-01", "2023/01/01", "z", "ä", "zz",
		"1.0000000000000000001", "1.0000000000000000002", "-0", "0e9", "1,234.50", "12,34", "NaN", "Inf", "1e9223372036854775808", "\uff11\uff0e\uff10",
		"2024-01-01T08:00:00+08:00", "01/02/2024 03:04", "2024/01/02 03:04:00", "2024-01-02 03:04", "2024-01-02T03:04:00.000000001Z",
		"a", "aa", "a\x00", "a\x00b", "\x00",
	}
	var data strings.Builder
	var smallData strings.Builder
	writer := csv.NewWriter(&data)
	smallWriter := csv.NewWriter(&smallData)
	_ = writer.Write([]string{"id", "value", "padding"})
	_ = smallWriter.Write([]string{"id", "value"})
	padding := strings.Repeat("x", 2048)
	const count = 6000
	for row := 1; row <= count; row++ {
		_ = writer.Write([]string{strconv.Itoa(row), values[(row-1)%len(values)], padding})
		_ = smallWriter.Write([]string{strconv.Itoa(row), values[(row-1)%len(values)]})
	}
	writer.Flush()
	smallWriter.Flush()
	if err := writer.Error(); err != nil {
		t.Fatal(err)
	}
	if err := smallWriter.Error(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "typed.csv")
	if err := os.WriteFile(path, []byte(data.String()), 0600); err != nil {
		t.Fatal(err)
	}
	smallPath := filepath.Join(t.TempDir(), "small-typed.csv")
	if err := os.WriteFile(smallPath, []byte(smallData.String()), 0600); err != nil {
		t.Fatal(err)
	}
	manager := largeTestManager(t)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	smallSession, err := manager.OpenPath(smallPath, SourceFile, "", csvcore.OpenOptions{IndexRows: -1})
	if err != nil {
		t.Fatal(err)
	}
	if session.LargeRead == nil || smallSession.LargeRead != nil {
		t.Fatal("fixture must cover both automatic source routes")
	}
	largeHash, smallHash := hashSortSource(t, path), hashSortSource(t, smallPath)
	// Independent finite fixture ranks, not the production encoded-key comparator.
	numbers := map[string]int{
		"-2": 0, "-0": 1, "0e9": 1, "001": 2, "1.0": 2, "\uff11\uff0e\uff10": 2,
		"1.0000000000000000001": 3, "1.0000000000000000002": 4, "1,234.50": 5,
		"9007199254740992": 6, "9007199254740993": 7,
	}
	dates := map[string]int{
		"2023/01/01": 0, "2024-01-01": 1, "2024-01-01T08:00:00+08:00": 1,
		"01/02/2024 03:04": 2, "2024/01/02 03:04:00": 2, "2024-01-02 03:04": 2, "2024-01-02T03:04:00.000000001Z": 3,
	}
	for _, mode := range []SortMode{SortText, SortNumber, SortDate, SortLength, SortAuto} {
		for _, descending := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/%t", mode, descending), func(t *testing.T) {
				if _, err := manager.ClearLargeView(session.ID, 1); err != nil {
					t.Fatal(err)
				}
				want := make([]int64, count)
				for i := range want {
					want[i] = int64(i + 1)
				}
				typed := func(value string) (int, int, bool) {
					if value == "" {
						return 3, 0, true
					}
					if mode == SortNumber || mode == SortAuto {
						if rank, ok := numbers[value]; ok {
							return 0, rank, true
						}
					}
					if mode == SortDate || mode == SortAuto {
						if rank, ok := dates[value]; ok {
							if mode == SortAuto {
								return 1, rank, true
							}
							return 0, rank, true
						}
					}
					if mode == SortLength {
						return 0, utf8.RuneCountInString(value), true
					}
					if mode == SortText {
						return 0, 0, false
					}
					return 2, 0, false
				}
				sort.SliceStable(want, func(i, j int) bool {
					left, right := values[(want[i]-1)%int64(len(values))], values[(want[j]-1)%int64(len(values))]
					lc, lv, number := typed(left)
					rc, rv, _ := typed(right)
					if lc != rc {
						return lc < rc
					}
					order := strings.Compare(left, right)
					if number {
						order = 0
						if lv < rv {
							order = -1
						}
						if lv > rv {
							order = 1
						}
					}
					if descending {
						order = -order
					}
					return order < 0
				})
				job, err := manager.StartLargeSort(context.Background(), session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 1, Mode: mode, Descending: descending}}})
				if err != nil {
					t.Fatal(err)
				}
				ready := waitSort(t, manager, job.QueryIdentity)
				assertSortedMap(t, manager, *ready.Result, want)
				packedKeys := []SortKey{{Column: 2, Mode: SortLength, Descending: !descending},
					{Column: 1, Mode: mode, Descending: descending}, {Column: 2, Mode: SortText, Descending: descending}}
				packed, err := manager.StartLargeSort(context.Background(), session.ID, 1,
					LargeSortOptions{Keys: packedKeys, Filter: &LargeFilterOptions{}})
				if err != nil {
					t.Fatal(err)
				}
				ready = waitSort(t, manager, packed.QueryIdentity)
				assertSortedMap(t, manager, *ready.Result, want)
				if !slices.Equal(ready.Result.SortKeys, packedKeys) || !slices.Equal(ready.Result.ReplayKeys, packedKeys) {
					t.Fatal("physical key packing changed logical sort metadata", ready.Result)
				}
				if _, err := manager.ClearView(smallSession.ID); err != nil {
					t.Fatal(err)
				}
				rows, err := manager.Sort(smallSession.ID, SortOptions{Column: 1, Mode: mode, Descending: descending, HasHeader: true})
				if err != nil || rows != count {
					t.Fatalf("small sort rows=%d, err=%v", rows, err)
				}
				for start := 0; start < count; start += 160 {
					window, err := manager.Window(smallSession.ID, start, min(160, count-start))
					if err != nil || len(window.Rows) != min(160, count-start) {
						t.Fatalf("small sort window at %d: %v", start, err)
					}
					for offset, row := range window.Rows {
						source := want[start+offset]
						if int64(window.SourceRows[offset]) != source || len(row) != 2 || row[0] != strconv.FormatInt(source, 10) || row[1] != values[(source-1)%int64(len(values))] {
							t.Fatalf("small sort differs at %d: got %q, want source %d", start+offset, row, source)
						}
					}
				}
			})
		}
	}
	if hashSortSource(t, path) != largeHash || hashSortSource(t, smallPath) != smallHash {
		t.Fatal("sorting changed a source file")
	}
}
