// Package workflowprobe holds shared, non-production engine comparison oracles.
package workflowprobe

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/opencsv/opencsv/pkg/queryview"
)

type Store interface {
	Append(context.Context, int64, ...[]byte) error
	Seal(context.Context) error
	Window(int64, int) ([]int64, error)
	DiskBytes() (int64, error)
	Close() error
}

// SortCSV includes source verification, exact key preparation and the complete
// row-map write in timing. The independent full-order oracle runs after timing.
func SortCSV(ctx context.Context, path, root string, keyCount int, factory func(context.Context, string, int) (Store, error), emit func(any)) (result map[string]any, err error) {
	return SortCSVFixture(ctx, path, root, keyCount, C1Manifest(), factory, emit)
}

func SortCSVFixture(ctx context.Context, path, root string, keyCount int, manifest CSVManifest, factory func(context.Context, string, int) (Store, error), emit func(any)) (result map[string]any, err error) {
	if err := manifest.Validate(); err != nil {
		return nil, err
	}
	if keyCount != 1 && keyCount != 3 {
		return nil, fmt.Errorf("probe requires one or three keys")
	}
	started := time.Now()
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() != manifest.SourceBytes {
		return nil, fmt.Errorf("%s fixture must be exactly %d bytes, got %d", manifest.Fixture, manifest.SourceBytes, info.Size())
	}
	store, err := factory(ctx, root, keyCount)
	if err != nil {
		return nil, err
	}
	defer func() {
		err = errors.Join(err, store.Close())
	}()
	digest := sha256.New()
	reader := csv.NewReader(bufio.NewReaderSize(io.TeeReader(file, digest), 1<<20))
	reader.ReuseRecord = true
	reader.FieldsPerRecord = manifest.Columns
	if _, err := reader.Read(); err != nil {
		return nil, err
	}
	var count int64
	for {
		record, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		count++
		if record[0] != strconv.FormatInt(count, 10) || record[1] != fmt.Sprintf("segment_%d", (count-1)%12) || record[2] != fmt.Sprintf("2026-05-%02d", (count-1)%28+1) {
			return nil, fmt.Errorf("%s generator oracle differs at source row %d", manifest.Fixture, count)
		}
		keys := [][]byte{queryview.Key(record[0], queryview.Number, true)}
		if keyCount == 3 {
			keys = [][]byte{queryview.Key(record[1], queryview.Text, false), queryview.Key(record[2], queryview.Date, false), keys[0]}
		}
		if err := store.Append(ctx, count, keys...); err != nil {
			return nil, err
		}
	}
	prepared := time.Now()
	if count != manifest.Rows || fmt.Sprintf("%x", digest.Sum(nil)) != manifest.SourceSHA256 {
		return nil, fmt.Errorf("%s fixture count/hash differs from the frozen manifest", manifest.Fixture)
	}
	emit(map[string]any{"phase": "prepared", "rows": count, "elapsedMs": prepared.Sub(started).Milliseconds()})
	if err := store.Seal(ctx); err != nil {
		return nil, err
	}
	sealed := time.Now()
	diskBytes, err := store.DiskBytes()
	if err != nil {
		return nil, err
	}
	seen := make([]byte, (count+7)/8)
	orderDigest := sha256.New()
	var encoded [8]byte
	var previous, verified int64
	for start := int64(0); start < count; start += queryview.MaxWindowRows {
		rows, err := store.Window(start, queryview.MaxWindowRows)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			binary.LittleEndian.PutUint64(encoded[:], uint64(row))
			_, _ = orderDigest.Write(encoded[:])
			verified++
			if row < 1 || row > count || seen[(row-1)/8]&(1<<((row-1)%8)) != 0 {
				return nil, fmt.Errorf("duplicate/out-of-range output source row %d", row)
			}
			seen[(row-1)/8] |= 1 << ((row - 1) % 8)
			if previous > 0 && compareFixtureRows(previous, row, keyCount) > 0 {
				return nil, fmt.Errorf("independent order oracle failed: %d before %d", previous, row)
			}
			previous = row
		}
	}
	if verified != count {
		return nil, fmt.Errorf("oracle read %d rows, expected %d", verified, count)
	}
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	return map[string]any{"acceptance": false, "fixture": manifest.Fixture, "source": path,
		"sourceBytes": info.Size(), "sourceSHA256": fmt.Sprintf("%x", digest.Sum(nil)), "rows": count, "keys": keyCount,
		"orderedRowIDsSHA256": fmt.Sprintf("%x", orderDigest.Sum(nil)),
		"prepareMs":           prepared.Sub(started).Milliseconds(), "sealMs": sealed.Sub(prepared).Milliseconds(),
		"totalMs": sealed.Sub(started).Milliseconds(), "oracleMs": time.Since(sealed).Milliseconds(),
		"oracle": "full row-ID permutation and independent generated-key order", "retainedScratchBytes": diskBytes,
		"heapAllocBytes": memory.HeapAlloc, "heapSysBytes": memory.HeapSys}, nil
}

func compareFixtureRows(a, b int64, keys int) int {
	if keys == 3 {
		if cmp := strings.Compare(fmt.Sprintf("segment_%d", (a-1)%12), fmt.Sprintf("segment_%d", (b-1)%12)); cmp != 0 {
			return cmp
		}
		if x, y := (a-1)%28, (b-1)%28; x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	if a > b {
		return -1
	}
	if a < b {
		return 1
	}
	return 0
}
