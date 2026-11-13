package queryview

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

func assertNativeStorageMetric(t *testing.T, store *Store, engines uint64) NativeStorageMetrics {
	t.Helper()
	metric := store.NativeStorageMetrics()
	if !metric.Enabled || metric.EnginesOpened != engines || metric.EnginesClosed != engines || metric.CaptureErrors != 0 ||
		metric.LastError != "" || metric.SumProfileBytes == 0 || metric.SumProfileBytes > engines*nativeProfileLimit ||
		metric.SumEnginePeakSpillBytes < metric.MaxEnginePeakSpillBytes {
		t.Fatalf("invalid completed native metrics: %+v", metric)
	}
	return metric
}

func TestNativeStorageTrackerAggregatesIndependentStores(t *testing.T) {
	var disabled *NativeStorageTracker
	if disabled.Snapshot() != (NativeStorageMetrics{}) {
		t.Fatal("nil tracker is not disabled")
	}
	if _, err := disabled.NewStore(context.Background(), t.TempDir(), 1); err == nil {
		t.Fatal("nil tracker accepted a store")
	}
	var tracker NativeStorageTracker
	if tracker.Snapshot() != (NativeStorageMetrics{Enabled: true}) {
		t.Fatal("new tracker inherited data")
	}
	root := t.TempDir()
	var workers sync.WaitGroup
	for range 3 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			store, err := tracker.NewStore(context.Background(), root, 1)
			if err != nil {
				t.Error(err)
				return
			}
			if err := store.Seal(context.Background()); err != nil {
				t.Error(err)
			}
			if err := store.Close(); err != nil {
				t.Error(err)
			}
		}()
	}
	for range 1000 {
		metric := tracker.Snapshot()
		if !metric.Enabled || metric.EnginesClosed > metric.EnginesOpened {
			t.Error("inconsistent concurrent snapshot", metric)
		}
	}
	workers.Wait()
	metric := tracker.Snapshot()
	if metric.EnginesOpened != 3 || metric.EnginesClosed != 3 || metric.CaptureErrors != 0 || metric.SumProfileBytes == 0 {
		t.Fatal("store metrics lost after close", metric)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal("aggregate tracker retained owned storage", entries, err)
	}
	var fresh NativeStorageTracker
	if fresh.Snapshot() != (NativeStorageMetrics{Enabled: true}) {
		t.Fatal("trackers share global counters")
	}
}

func TestNativeStorageMetricsWaitForEngineRelease(t *testing.T) {
	for _, closeFailure := range []bool{false, true} {
		t.Run(fmt.Sprint(closeFailure), func(t *testing.T) {
			ctx := context.Background()
			store, err := NewWithNativeStorageMetrics(ctx, t.TempDir(), 1)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			if err := store.appender.Close(); err != nil {
				t.Fatal(err)
			}
			store.appender = nil
			if _, err := store.conn.ExecContext(ctx, "ROLLBACK", nil); err != nil {
				t.Fatal(err)
			}
			store.inTx = false
			finish := store.profile.prepareClose(store.conn)
			if finish == nil {
				t.Fatal("missing completion callback")
			}
			metric := store.NativeStorageMetrics()
			if metric.EnginesOpened != 1 || metric.EnginesClosed != 0 {
				t.Fatal("metrics report release while the engine is still owned", metric)
			}
			if err := store.conn.Close(); err != nil {
				t.Fatal(err)
			}
			store.conn = nil
			if store.NativeStorageMetrics().EnginesClosed != 0 {
				t.Fatal("metrics ignore the still-owned connector")
			}
			if err := store.connector.Close(); err != nil {
				t.Fatal(err)
			}
			store.connector = nil
			var reported error
			if closeFailure {
				reported = errors.New("injected native close failure")
			}
			finish(reported)
			metric = store.NativeStorageMetrics()
			if metric.EnginesClosed != 1 || (metric.CaptureErrors != 0) != closeFailure {
				t.Fatal("incorrect engine-release accounting", metric)
			}
			if !closeFailure {
				assertNativeStorageMetric(t, store, 1)
			}
			finish(reported)
			if err := store.Close(); err != nil || metric != store.NativeStorageMetrics() {
				t.Fatal("repeated release changed metrics", err)
			}
		})
	}
}

func TestNativeStorageMetricsOptInAndMappedLifetimes(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		t.Run(map[bool]string{false: "default", true: "enabled"}[enabled], func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			create := New
			if enabled {
				create = NewWithNativeStorageMetrics
			}
			store, err := create(ctx, root, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			if enabled {
				if metric := store.NativeStorageMetrics(); metric.EnginesOpened != 1 || metric.EnginesClosed != 0 {
					t.Fatal(metric)
				}
				if _, err := os.Stat(store.profile.path); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("profiling wrote a file during ordinary work", err)
				}
			}
			var readers sync.WaitGroup
			readers.Add(1)
			go func() {
				defer readers.Done()
				for range 1000 {
					_ = store.NativeStorageMetrics()
				}
			}()
			for row := 0; row < 100; row++ {
				if err := store.Append(ctx, int64(row), Key(string(rune(100-row)), Text, false)); err != nil {
					t.Fatal(err)
				}
			}
			if err := store.Seal(ctx); err != nil {
				t.Fatal(err)
			}
			readers.Wait()
			if enabled {
				metric := assertNativeStorageMetric(t, store, 1)
				if metric.SumEnginePeakSpillBytes != 0 {
					t.Fatal("small fresh engine inherited spill", metric)
				}
			}
			if err := store.PrepareSearchMap(ctx); err != nil {
				t.Fatal(err)
			}
			if enabled {
				assertNativeStorageMetric(t, store, 2)
			}
			search, err := store.NewMappedSearch(ctx, root)
			if err != nil {
				t.Fatal(err)
			}
			defer search.Close()
			if err := search.Append(ctx, 3, 0); err != nil {
				t.Fatal(err)
			}
			if err := search.Close(); err != nil {
				t.Fatal(err)
			}
			if enabled {
				assertNativeStorageMetric(t, store, 3)
			}
			complete, err := store.NewMappedSearch(ctx, root)
			if err != nil {
				t.Fatal(err)
			}
			defer complete.Close()
			log, err := NewRowLog(root, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			for row := int64(0); row < 100; row++ {
				if err := complete.Append(ctx, row, 0); err != nil {
					t.Fatal(err)
				}
			}
			progress := int64(0)
			if err := complete.Finish(ctx, 0, log, func(rows int64) error {
				progress = rows
				_, err := log.Publish(ctx)
				return err
			}); err != nil || progress != 100 {
				t.Fatal("incomplete mapped result", progress, err)
			}
			rows, err := log.Window(ctx, 100, 0, 100)
			if err != nil || len(rows) != 300 {
				t.Fatal("missing mapped values", len(rows), err)
			}
			for position := int64(0); position < 100; position++ {
				if !reflect.DeepEqual(rows[position*3:position*3+3], []int64{99 - position, 0, position}) {
					t.Fatal("mapped coordinates changed", position, rows[position*3:position*3+3])
				}
			}
			if tail, err := log.Window(ctx, 100, 100, 1); err != nil || len(tail) != 0 {
				t.Fatal("mapped result has no exact EOF", tail, err)
			}
			if err := errors.Join(complete.Close(), log.Close()); err != nil {
				t.Fatal(err)
			}
			if enabled {
				assertNativeStorageMetric(t, store, 4)
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			if enabled {
				assertNativeStorageMetric(t, store, 4)
			} else if got := store.NativeStorageMetrics(); got != (NativeStorageMetrics{}) {
				t.Fatal("default store enabled profiling", got)
			}
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal("owned metrics or query files remain", entries, err)
			}
		})
	}
}

func TestNativeStorageMetricsRetainRealSpillOnSealCancelAndFailure(t *testing.T) {
	for _, ending := range []string{"seal", "cancel", "disk-full"} {
		t.Run(ending, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			root := filepath.Join(t.TempDir(), "metrics' #cache? spaces")
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			store, err := NewWithNativeStorageMetrics(ctx, root, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			// A reduced test budget forces actual spill without a large fixture.
			if _, err := store.conn.ExecContext(ctx, "SET memory_limit='64MiB'", nil); err != nil {
				t.Fatal(err)
			}
			const count = 100000
			key := make([]byte, 1024)
			for row := 0; row < count; row++ {
				binary.BigEndian.PutUint64(key, uint64(count-row))
				for offset := 8; offset < len(key); offset++ {
					key[offset] = byte((uint64(row+offset) * 0x9e3779b97f4a7c15) >> 32)
				}
				if err := store.Append(ctx, int64(row), key); err != nil {
					t.Fatal(err)
				}
			}
			before, err := store.DiskBytes()
			if err != nil || before == 0 {
				t.Fatal("test did not spill", before, err)
			}
			switch ending {
			case "seal":
				if err := store.Seal(ctx); err != nil {
					t.Fatal(err)
				}
				if store.Info().RecoveryEngine != "" {
					t.Fatal("native spill test unexpectedly used recovery", store.Info())
				}
				for start := int64(0); start < count; start += 160 {
					rows, err := store.Window(start, 160)
					if err != nil || len(rows) != int(min(160, count-start)) {
						t.Fatal(start, err)
					}
					for offset, row := range rows {
						if row != count-1-start-int64(offset) {
							t.Fatal("complete source order changed", start, row)
						}
					}
				}
				if after, err := store.DiskBytes(); err != nil || after != count*8 {
					t.Fatal("native or profile files survived seal", after, err)
				}
			case "cancel":
				cancel()
				if err := store.Seal(ctx); !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			case "disk-full":
				store.wrapView = func(file *os.File) io.Writer {
					return &partialSortWriter{file: file, after: 515, failure: syscall.ENOSPC}
				}
				if err := store.Seal(ctx); !errors.Is(err, syscall.ENOSPC) {
					t.Fatal(err)
				}
			}
			if ending != "seal" {
				if _, err := store.Window(0, 1); err == nil {
					t.Fatal("failed/cancelled view published")
				}
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			metric := assertNativeStorageMetric(t, store, 1)
			if metric.MaxEnginePeakSpillBytes < uint64(before) {
				t.Fatal("released spill peak was lost", before, metric)
			}
			t.Logf("sampled before close=%d, retained peak=%d, profile=%d", before, metric.MaxEnginePeakSpillBytes, metric.SumProfileBytes)
			if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
				t.Fatal(entries, err)
			}
			if err := store.Close(); err != nil || !reflect.DeepEqual(metric, store.NativeStorageMetrics()) {
				t.Fatal("repeated close changed metrics", err)
			}
		})
	}
}

func TestNativeStorageMetricsKeepExternalAccessDisabled(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	sentinel := filepath.Join(root, "keep.csv")
	want := "id,value\n1,unchanged\n"
	if err := os.WriteFile(sentinel, []byte(want), 0600); err != nil {
		t.Fatal(err)
	}
	store, err := NewWithNativeStorageMetrics(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	literal := "'" + strings.ReplaceAll(sentinel, "'", "''") + "'"
	for _, statement := range []string{"SELECT * FROM read_csv(" + literal + ")", "COPY (SELECT 2) TO " + literal} {
		_, err := store.conn.ExecContext(ctx, statement, nil)
		var native *duckdb.Error
		if !errors.As(err, &native) || native.Type != duckdb.ErrorTypePermission {
			t.Fatal("external operation was not rejected", statement, err)
		}
	}
	// no_output may store another filename; entering file-output mode must still
	// reject that path before opening or truncating the protected file.
	if _, err := store.conn.ExecContext(ctx, "SET profiling_output="+literal, nil); err != nil {
		t.Fatal(err)
	}
	_, err = store.conn.ExecContext(ctx, "SET enable_profiling='json'", nil)
	var native *duckdb.Error
	if !errors.As(err, &native) || native.Type != duckdb.ErrorTypePermission {
		t.Fatal("unapproved output path allowed", err)
	}
	if _, err := store.conn.ExecContext(ctx, "SET profiling_output='"+strings.ReplaceAll(store.profile.path, "'", "''")+"'", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := store.conn.ExecContext(ctx, "SET enable_external_access=true", nil); err == nil {
		t.Fatal("external access was reenabled")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	metric := store.NativeStorageMetrics()
	if metric.EnginesClosed != 1 || metric.CaptureErrors != 1 || !strings.Contains(metric.LastError, "disabled or changed") {
		t.Fatal("attempted profiling-mode change was not detected", metric)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != want {
		t.Fatal("sentinel changed", err)
	}
}

func TestNativeStorageMetricsFailedOutputStillCleansUp(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	sentinel := filepath.Join(root, "keep.csv")
	want := []byte("original")
	if err := os.WriteFile(sentinel, want, 0600); err != nil {
		t.Fatal(err)
	}
	store, err := NewWithNativeStorageMetrics(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.conn.ExecContext(ctx, "SET profiling_output='"+strings.ReplaceAll(sentinel, "'", "''")+"'", nil); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal("failed measurement stopped cleanup", err)
	}
	metric := store.NativeStorageMetrics()
	if metric.EnginesClosed != 1 || metric.CaptureErrors != 1 || metric.LastError == "" {
		t.Fatal("failed output accepted as a measured zero", metric)
	}
	if got, err := os.ReadFile(sentinel); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatal("protected file changed", err)
	}
	if _, err := os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("failed profile retained owned scratch", err)
	}
}

func TestNativeStorageMetricsMissingPeakIsNotZero(t *testing.T) {
	ctx := context.Background()
	store, err := NewWithNativeStorageMetrics(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.conn.ExecContext(ctx, `SET custom_profiling_settings='{"SYSTEM_PEAK_TEMP_DIR_SIZE":"false"}'`, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal("diagnostic failure changed the query outcome", err)
	}
	metric := store.NativeStorageMetrics()
	if metric.CaptureErrors != 1 || !strings.Contains(metric.LastError, "missing or stale") || metric.EnginesClosed != 1 {
		t.Fatal("missing metric accepted as zero", metric)
	}
	if err := store.Close(); err != nil || metric != store.NativeStorageMetrics() {
		t.Fatal("cleanup changed failed measurement", err)
	}
}

func TestNativeStorageMetricsDisabledProfilingIsNotZero(t *testing.T) {
	ctx := context.Background()
	store, err := NewWithNativeStorageMetrics(ctx, t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.conn.ExecContext(ctx, "PRAGMA disable_profiling", nil); err != nil {
		t.Fatal(err)
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	metric := store.NativeStorageMetrics()
	if metric.CaptureErrors != 1 || metric.LastError == "" || metric.EnginesClosed != 1 {
		t.Fatal("disabled lifetime profiling accepted as zero", metric)
	}
}

func TestNativeStorageMetricsActiveQueryInterrupt(t *testing.T) {
	store, err := NewWithNativeStorageMetrics(context.Background(), t.TempDir(), 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	rows, err := store.conn.QueryContext(ctx, "SELECT sum(sin(a.i) * cos(b.i)) FROM range(1000000) a(i), range(1000000) b(i)", nil)
	if rows != nil {
		_ = rows.Close()
	}
	if err == nil || ctx.Err() == nil {
		t.Fatal("query did not interrupt", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	assertNativeStorageMetric(t, store, 1)
}

func TestNativeStorageMetricsAbortedMappedTransaction(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, err := NewWithNativeStorageMetrics(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Append(ctx, 0, Key("value", Text, false)); err != nil {
		t.Fatal(err)
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	if err := store.PrepareSearchMap(ctx); err != nil {
		t.Fatal(err)
	}
	search, err := store.NewMappedSearch(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	defer search.Close()
	if err := search.Append(ctx, 0, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := search.connection.conn.ExecContext(ctx, "SELECT CAST('invalid' AS INTEGER)", nil); err == nil {
		t.Fatal("test did not abort its transaction")
	}
	if err := search.Close(); err == nil || !strings.Contains(err.Error(), "Current transaction is aborted") ||
		!strings.Contains(err.Error(), "appended and not yet flushed data has been invalidated") {
		t.Fatal("expected appender transaction error was lost", err)
	}
	assertNativeStorageMetric(t, store, 3)
	if _, err := os.Stat(search.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("failed transaction retained scratch", err)
	}
}

func TestNativeStorageMetricsRecoveryRetainsPeak(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, err := NewWithNativeStorageMetrics(ctx, root, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	const count = 20000
	prefix := strings.Repeat("x", 8192)
	for row := count; row > 0; row-- {
		if err := store.Append(ctx, int64(row), Key(fmt.Sprintf("%skey-%06d", prefix, row), Text, false)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Seal(ctx); err != nil {
		t.Fatal(err)
	}
	if store.Info().RecoveryEngine != "sqlite" {
		t.Fatal("test did not exercise native memory recovery", store.Info())
	}
	metric := assertNativeStorageMetric(t, store, 1)
	if metric.MaxEnginePeakSpillBytes == 0 {
		t.Fatal("recovery lost native spill peak", metric)
	}
	for start := int64(0); start < count; start += 160 {
		rows, err := store.Window(start, 160)
		if err != nil {
			t.Fatal(err)
		}
		for offset, row := range rows {
			if row != start+int64(offset)+1 {
				t.Fatal("recovery result changed", start, row)
			}
		}
	}
	if err := store.Close(); err != nil || metric != store.NativeStorageMetrics() {
		t.Fatal("recovery cleanup changed metrics", err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal("recovery left owned storage", entries, err)
	}
	t.Logf("recovered sort retains native peak=%d", metric.MaxEnginePeakSpillBytes)
}
