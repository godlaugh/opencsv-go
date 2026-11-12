package queryview

import (
	"context"
	"database/sql/driver"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNativeExactStableOrderAndSourceSafeCleanup(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "cache's #folder? with spaces")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "original.csv")
	if err := os.WriteFile(source, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := New(ctx, root, 2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	values := [][2]string{{"b", "9007199254740992"}, {"a", "2"}, {"b", "9007199254740993"}, {"a", "2.0"}, {"a", "10"}, {"", "0"}}
	for index, row := range values {
		if err := store.Append(ctx, int64(index), Key(row[0], Text, false), Key(row[1], Number, true)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.Window(0, 1); err == nil {
		t.Fatal("unfinished native view visible")
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	actual, err := store.Window(0, 160)
	if err != nil || !reflect.DeepEqual(actual, []int64{4, 1, 3, 2, 0, 5}) || store.Rows() != 6 {
		t.Fatalf("incorrect stable exact order: %v %v", actual, err)
	}
	for _, input := range [][2]int{{-1, 1}, {0, -1}, {0, MaxWindowRows + 1}} {
		if _, err := store.Window(int64(input[0]), input[1]); err == nil {
			t.Fatal("unbounded native window admitted")
		}
	}
	if info := store.Info(); info.Name != "duckdb" || info.Version == "" || info.MemoryLimitBytes != 128<<20 || info.Threads != 1 || info.RecoveryEngine != "" {
		t.Fatalf("unexpected native engine: %+v", info)
	}
	if size, err := store.DiskBytes(); err != nil || size != 6*8 {
		t.Fatalf("native owned storage not on disk: %d %v", size, err)
	}
	if store.conn != nil || store.connector != nil || store.appender != nil {
		t.Fatal("sealed view retained native engine handles")
	}
	if err := store.Append(ctx, 9, []byte("x"), []byte("y")); err == nil {
		t.Fatal("sealed native view is writable")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(source); err != nil || string(data) != "original" {
		t.Fatalf("original changed: %s %v", data, err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != "original.csv" {
		t.Fatalf("native scratch not reclaimed: %v %v", entries, err)
	}
}

func TestNativeSpillWithSpecialCachePath(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "spill's #directory? with spaces")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := New(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	const count = 300000
	key := make([]byte, 1024)
	for index := 0; index < count; index++ {
		binary.BigEndian.PutUint64(key, uint64(count-index))
		for offset := 8; offset < len(key); offset++ {
			key[offset] = byte((uint64(index+offset) * 0x9e3779b97f4a7c15) >> 32)
		}
		if err := store.Append(ctx, int64(index), key); err != nil {
			t.Fatal(err)
		}
	}
	if size, err := store.DiskBytes(); err != nil || size == 0 {
		t.Fatalf("native table buffers never spilled: %d %v", size, err)
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	for start := int64(0); start < count; start += 160 {
		rows, err := store.Window(start, 160)
		if err != nil {
			t.Fatal(err)
		}
		for offset, row := range rows {
			if row != count-1-start-int64(offset) {
				t.Fatalf("spilled order differs at %d", start+int64(offset))
			}
		}
	}
	if size, err := store.DiskBytes(); err != nil || size != count*8 {
		t.Fatalf("sealed view retained native spill: %d %v", size, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestNativeKeysAreCopiedAndWindowsAreConcurrent(t *testing.T) {
	ctx := context.Background()
	store, err := New(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	for index := 0; index < 5000; index++ {
		key := Key(fmt.Sprintf("%d", index), Number, true)
		if err := store.Append(ctx, int64(index), key); err != nil {
			t.Fatal(err)
		}
		clear(key)
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	var readers sync.WaitGroup
	for worker := 0; worker < 4; worker++ {
		readers.Add(1)
		go func(worker int) {
			defer readers.Done()
			for index := 0; index < 100; index++ {
				start := int64((index*317 + worker*997) % 5000)
				rows, err := store.Window(start, 160)
				if err != nil {
					t.Error(err)
					return
				}
				for offset, row := range rows {
					if row != 4999-start-int64(offset) {
						t.Errorf("key alias or incorrect window at %d", start)
						return
					}
				}
			}
		}(worker)
	}
	readers.Wait()
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestNativeConfigurationIsBoundedAndExternalAccessDisabled(t *testing.T) {
	store, err := New(context.Background(), t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	rows, err := store.conn.QueryContext(context.Background(), "SELECT current_setting('memory_limit'), current_setting('threads')::BIGINT, current_setting('enable_external_access'), current_setting('autoload_known_extensions'), current_setting('autoinstall_known_extensions')", nil)
	if err != nil {
		t.Fatal(err)
	}
	values := make([]driver.Value, 5)
	err = rows.Next(values)
	err = errors.Join(err, rows.Close())
	if err != nil || values[0] != "128.0 MiB" || values[1] != int64(1) || values[2] != false || values[3] != false || values[4] != false {
		t.Fatalf("unexpected actual configuration: %v %v", values, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestNativeFailedOrCancelledSealNeverPublishes(t *testing.T) {
	for _, failure := range []string{"cancel", "output"} {
		t.Run(failure, func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			store, err := New(ctx, root, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })
			if err := store.Append(ctx, 1, Key("a", Text, false)); err != nil {
				t.Fatal(err)
			}
			if failure == "cancel" {
				var cancel context.CancelFunc
				ctx, cancel = context.WithCancel(ctx)
				cancel()
			} else if err := os.Mkdir(filepath.Join(store.dir, "rows.bin"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := store.Seal(ctx); err == nil {
				t.Fatal("failed seal reported success")
			}
			if _, err := store.Window(0, 1); err == nil {
				t.Fatal("failed native view was published")
			}
			if err := store.Append(context.Background(), 2, []byte("b")); err == nil {
				t.Fatal("failed native store remained writable")
			}
			if err := store.Seal(context.Background()); err == nil {
				t.Fatal("failed native store was reused")
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatalf("failed native store retained scratch: %v %v", entries, err)
			}
		})
	}
}

func TestNativeActiveQueryCancellationJoins(t *testing.T) {
	store, err := New(context.Background(), t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	rows, err := store.conn.QueryContext(ctx, "SELECT sum(sin(a.i) * cos(b.i)) FROM range(1000000) a(i), range(1000000) b(i)", nil)
	if rows != nil {
		_ = rows.Close()
	}
	if err == nil || ctx.Err() == nil || (!errors.Is(err, context.DeadlineExceeded) && !strings.Contains(strings.ToLower(err.Error()), "interrupt")) {
		t.Fatalf("native query was not interrupted: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("native query did not promptly join and close")
	}
}
