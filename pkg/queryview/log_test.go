package queryview

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
)

func TestRowLogConcurrentSnapshotsAndCleanup(t *testing.T) {
	root, ctx := t.TempDir(), context.Background()
	log, err := NewRowLog(root, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	for row := int64(0); row < 100; row++ {
		if err := log.Append(ctx, row, row%16); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := log.Window(ctx, 100, 0, 1); err == nil {
		t.Fatal("unpublished IDs readable")
	}
	rows, err := log.Publish(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	for i := 0; i < 4; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for i := 0; i < 100; i++ {
				values, err := log.Window(ctx, rows, 90, 100)
				if err != nil || len(values) != 20 || values[0] != 90 || values[19] != 99%16 {
					t.Errorf("bad prefix: %v %v", values, err)
					return
				}
			}
		}()
	}
	for row := int64(100); row < 10000; row++ {
		if err := log.Append(ctx, row, row%16); err != nil {
			t.Fatal(err)
		}
		if row%100 == 0 {
			if _, err := log.Publish(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	final, err := log.Publish(ctx)
	if err != nil || final != 10000 {
		t.Fatal(final, err)
	}
	group.Wait()
	if err := log.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	values, err := log.Window(ctx, final, 9999, 1)
	if err != nil || len(values) != 2 || values[0] != 9999 {
		t.Fatal(values, err)
	}
	if err := log.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 0 {
		t.Fatal("leaked log", entries, err)
	}
}

func TestRowLogCancelAndFailedPublication(t *testing.T) {
	ctx := context.Background()
	log, err := NewRowLog(t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	if err = log.Append(ctx, 7); err != nil {
		t.Fatal(err)
	}
	if _, err = log.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	if err = log.Append(ctx, 8); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = log.Publish(cancelled); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err = log.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	if _, err = log.Publish(ctx); err == nil {
		t.Fatal("closed log published")
	}
	if err = log.Append(ctx, 9); err == nil {
		t.Fatal("closed log appended")
	}
	values, err := log.Window(ctx, 1, 0, 20)
	if err != nil || len(values) != 1 || values[0] != 7 {
		t.Fatal(values, err)
	}
}
