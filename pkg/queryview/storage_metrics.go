package queryview

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

const nativeStorageProbe = "SELECT 1 AS opencsv_storage_probe"
const nativeProfileLimit = 64 << 10

// NativeStorageMetrics accounts only for native spill and its measurement files.
// Sums of connection peaks conservatively bound their combined logical usage;
// they are not a simultaneous peak, allocated blocks, row maps or other caches.
type NativeStorageMetrics struct {
	Enabled                 bool   `json:"enabled"`
	EnginesOpened           uint64 `json:"enginesOpened"`
	EnginesClosed           uint64 `json:"enginesClosed"`
	SumEnginePeakSpillBytes uint64 `json:"sumEnginePeakSpillBytes"`
	MaxEnginePeakSpillBytes uint64 `json:"maxEnginePeakSpillBytes"`
	SumProfileBytes         uint64 `json:"sumProfileBytes"`
	CaptureErrors           uint64 `json:"captureErrors"`
	LastError               string `json:"lastError,omitempty"`
}

type nativeStorageCollector struct {
	mu sync.Mutex
	NativeStorageMetrics
}

// NativeStorageTracker retains bounded aggregate metrics across stores and their
// mapped searches without retaining the stores. Its zero value is ready to use.
type NativeStorageTracker struct {
	collector nativeStorageCollector
}

func (tracker *NativeStorageTracker) NewStore(ctx context.Context, root string, keys int) (*Store, error) {
	if tracker == nil {
		return nil, errors.New("native storage tracker is unavailable")
	}
	return newStore(ctx, root, keys, &tracker.collector)
}

// Snapshot remains available after every owned store closes. A nil tracker is
// disabled; an unused tracker is enabled with zero opened engines.
func (tracker *NativeStorageTracker) Snapshot() NativeStorageMetrics {
	if tracker == nil {
		return NativeStorageMetrics{}
	}
	metric := tracker.collector.snapshot()
	metric.Enabled = true
	return metric
}

func (collector *nativeStorageCollector) snapshot() NativeStorageMetrics {
	if collector == nil {
		return NativeStorageMetrics{}
	}
	collector.mu.Lock()
	defer collector.mu.Unlock()
	return collector.NativeStorageMetrics
}

type nativeStorageProfile struct {
	collector *nativeStorageCollector
	path      string
	closed    bool
}

func (collector *nativeStorageCollector) open(root string) *nativeStorageProfile {
	if collector == nil {
		return nil
	}
	collector.mu.Lock()
	collector.Enabled = true
	collector.EnginesOpened++
	collector.mu.Unlock()
	return &nativeStorageProfile{collector: collector, path: filepath.Join(root, "native-storage-profile.json")}
}

func (profile *nativeStorageProfile) configure(ctx context.Context, conn *duckdb.Conn) error {
	if profile == nil {
		return nil
	}
	for _, statement := range []string{
		"SET profiling_output = '" + strings.ReplaceAll(profile.path, "'", "''") + "'",
		"SET enable_profiling = 'no_output'",
		"SET profiling_coverage = 'ALL'",
		`SET custom_profiling_settings = '{"SYSTEM_PEAK_TEMP_DIR_SIZE":"true","QUERY_NAME":"true"}'`,
	} {
		if _, err := conn.ExecContext(ctx, statement, nil); err != nil {
			return err
		}
	}
	return nil
}

func nativeStorageScalar(ctx context.Context, conn *duckdb.Conn, query string) (driver.Value, error) {
	rows, err := conn.QueryContext(ctx, query, nil)
	// A failed mapped-search transaction may still need rollback before its
	// connection can report metrics. The owner is already closing that connection.
	var native *duckdb.Error
	if errors.As(err, &native) && native.Type == duckdb.ErrorTypeTransaction {
		if _, rollbackErr := conn.ExecContext(ctx, "ROLLBACK", nil); rollbackErr != nil {
			return nil, errors.Join(err, rollbackErr)
		}
		rows, err = conn.QueryContext(ctx, query, nil)
	}
	if err != nil {
		return nil, err
	}
	values := make([]driver.Value, 1)
	err = rows.Next(values)
	value := values[0]
	if err == nil {
		if next := rows.Next(values); next != io.EOF {
			err = errors.Join(errors.New("native storage probe has no exact EOF"), next)
		}
	}
	return value, errors.Join(err, rows.Close())
}

func nativeProfileSize(path string) (uint64, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() || info.Size() < 0 || info.Size() > nativeProfileLimit {
		return 0, errors.New("invalid native storage profile file")
	}
	return uint64(info.Size()), nil
}

func (profile *nativeStorageProfile) capture(conn *duckdb.Conn) (uint64, uint64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	mode, err := nativeStorageScalar(ctx, conn, "SELECT current_setting('enable_profiling')")
	if err != nil {
		return 0, 0, err
	}
	if mode != "no_output" {
		return 0, 0, errors.New("native storage lifetime profiling was disabled or changed")
	}
	if _, err := conn.ExecContext(ctx, "SET enable_profiling = 'json'", nil); err != nil {
		return 0, 0, err
	}
	// Profiling may write at the end of either native statement. Inspect each
	// completed write, not just the final file after the next overwrite.
	profileBytes, err := nativeProfileSize(profile.path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return 0, 0, err
	}
	value, err := nativeStorageScalar(ctx, conn, nativeStorageProbe)
	if err != nil {
		return 0, 0, err
	}
	if value != int32(1) && value != int64(1) {
		return 0, 0, errors.New("unexpected native storage probe result")
	}
	finalBytes, err := nativeProfileSize(profile.path)
	if err != nil {
		return 0, 0, err
	}
	file, err := os.Open(profile.path)
	if err != nil {
		return 0, 0, err
	}
	data, readErr := io.ReadAll(io.LimitReader(file, nativeProfileLimit+1))
	if err = errors.Join(readErr, file.Close()); err != nil {
		return 0, 0, err
	}
	var metric struct {
		Peak  *uint64 `json:"system_peak_temp_dir_size"`
		Query string  `json:"query_name"`
	}
	if len(data) > nativeProfileLimit {
		return 0, 0, errors.New("native storage profile exceeds its read budget")
	}
	if err := json.Unmarshal(data, &metric); err != nil {
		return 0, 0, err
	}
	if metric.Query != nativeStorageProbe || metric.Peak == nil {
		return 0, 0, errors.New("missing or stale native storage peak")
	}
	return *metric.Peak, max(profileBytes, finalBytes, uint64(len(data))), nil
}

// Capture runs before release, but the owner publishes it only after closing
// both native handles. Measurement failure must not prevent resource cleanup.
func (profile *nativeStorageProfile) prepareClose(conn *duckdb.Conn) func(error) {
	if profile == nil || profile.closed {
		return nil
	}
	profile.closed = true
	peak, bytes, err := profile.capture(conn)
	if removeErr := os.Remove(profile.path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		err = errors.Join(err, removeErr)
	}
	recorded := false
	return func(closeErr error) {
		if recorded {
			return
		}
		recorded = true
		err = errors.Join(err, closeErr)
		collector := profile.collector
		collector.mu.Lock()
		defer collector.mu.Unlock()
		collector.EnginesClosed++
		if math.MaxUint64-collector.SumEnginePeakSpillBytes < peak || math.MaxUint64-collector.SumProfileBytes < bytes {
			err = errors.Join(err, errors.New("native storage metric sum overflow"))
		} else {
			collector.SumEnginePeakSpillBytes += peak
			collector.SumProfileBytes += bytes
			collector.MaxEnginePeakSpillBytes = max(collector.MaxEnginePeakSpillBytes, peak)
		}
		if err != nil {
			collector.CaptureErrors++
			collector.LastError = fmt.Sprintf("%.512s", err.Error())
		}
	}
}

// NativeStorageMetrics is safe to inspect while an owned engine is running and
// remains available after Close. Tracker-created stores share its aggregate.
// Open connections or capture errors invalidate
// a completed-lifetime bound; zero is never a substitute for missing evidence.
func (s *Store) NativeStorageMetrics() NativeStorageMetrics {
	return s.metrics.snapshot()
}
