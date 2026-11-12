package document

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

var ErrIncompleteSource = errors.New("source preparation stopped before EOF")

func (manager *Manager) notifyLargeLocked(large *largeReadSession) {
	if large.changed != nil {
		close(large.changed)
	}
	large.changed = make(chan struct{})
}

// scanLargeRows follows published prefixes through EOF, rather than treating the
// currently indexed row count as a complete source. Its epoch pins sheet storage.
func (manager *Manager) scanLargeRows(ctx context.Context, id string, generation uint64, handle func(int, []string) error, progress func(int) error) error {
	return manager.scanLargeRowsWithSource(ctx, id, generation, handle, progress, nil)
}

func (manager *Manager) scanLargeRowsWithSource(ctx context.Context, id string, generation uint64, handle func(int, []string) error, progress func(int) error, wrap func(context.Context, *os.File) io.ReaderAt) error {
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large == nil || session.LargeRead.Generation != generation || session.large.restarting || session.large.closing {
		manager.mu.Unlock()
		return ErrIndexGeneration
	}
	large, epoch := session.large, session.large.windows
	path, base, metadata, store := session.WorkingPath, large.base, session.Document.Metadata, large.rowStore()
	epoch.running.Add(1)
	manager.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(epoch.ctx, cancel)
	defer func() { stop(); cancel() }()
	reader, file, err := openLargeSource(ctx, large, path, base)
	if err != nil {
		return err
	}
	defer reader.Close()
	if file != nil {
		defer closeFileOnCancel(ctx, file)()
	}
	var source io.ReaderAt = reader
	if file != nil && wrap != nil {
		source = wrap(ctx, file)
	}
	cursor := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		manager.mu.Lock()
		current := manager.sessions[id]
		if current == nil || current.large != large || current.LargeRead.Generation != generation || large.windows != epoch {
			manager.mu.Unlock()
			return ErrIndexGeneration
		}
		index, status, changed := large.index, *current.LargeRead, large.changed
		manager.mu.Unlock()
		if status.State == "stale" {
			return ErrLargeSourceStale
		}
		if cursor >= index.Rows {
			if status.TotalRowsFinal && index.Complete {
				return checkLargeSource(large, path, file, base)
			}
			if status.State == "failed" || status.State == "cancelled" {
				return fmt.Errorf("%w: %s", ErrIncompleteSource, status.Error)
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-changed:
				continue
			}
		}
		count := min(1024, index.Rows-cursor)
		var window csvcore.ProgressiveWindow
		var scanned int
		for {
			if store != nil {
				window, err = store.Window(ctx, index, cursor, count)
				if errors.Is(err, csvcore.ErrIndexWindowLimit) && count == 1 {
					var record []string
					record, err = store.ReadRecord(ctx, index, cursor)
					window.Rows = [][]string{record}
				}
				scanned = len(window.Rows)
			} else {
				scanned, err = csvcore.ScanProgressiveWindow(ctx, source, metadata, index, cursor, count, handle)
			}
			if !errors.Is(err, csvcore.ErrIndexWindowLimit) || count <= 1 || scanned > 0 {
				break
			}
			count = max(1, count/2)
		}
		if err != nil {
			return err
		}
		if err = checkLargeSource(large, path, file, base); err != nil {
			return err
		}
		for row, record := range window.Rows {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := handle(cursor+row, record); err != nil {
				return err
			}
		}
		cursor += scanned
		if err := progress(cursor); err != nil {
			return err
		}
	}
}
