// Command probe records engine feasibility, not production UI acceptance.
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/opencsv/opencsv/pkg/queryview"
)

func main() {
	path := flag.String("csv", "", "existing deterministic C1 CSV fixture")
	root := flag.String("cache", "", "existing scratch parent")
	keys := flag.Int("keys", 1, "one or three sort keys")
	xlsxPath := flag.String("xlsx", "", "XS workbook for streaming preview")
	generate := flag.String("generate-xs", "", "create deterministic XS fixture; refuses overwrite")
	wait := flag.Bool("wait", false, "wait for sampler handshakes")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	input := bufio.NewReader(os.Stdin)
	if *wait {
		emit(map[string]any{"phase": "ready", "pid": os.Getpid(), "go": runtime.Version()})
		if _, err := input.ReadString('\n'); err != nil {
			fail(err)
		}
	}
	var result map[string]any
	var err error
	switch {
	case *generate != "":
		result, err = generateXS(ctx, *generate)
	case *xlsxPath != "":
		result, err = previewXS(ctx, *xlsxPath, *root)
	default:
		result, err = sortCSV(ctx, *path, *root, *keys)
	}
	if err != nil {
		fail(err)
	}
	result["phase"] = "complete"
	emit(result)
	if *wait {
		_, _ = input.ReadString('\n')
	}
}

func emit(value any) { _ = json.NewEncoder(os.Stdout).Encode(value) }
func fail(err error) { emit(map[string]any{"phase": "failed", "error": err.Error()}); os.Exit(1) }

func sortCSV(ctx context.Context, path, root string, keyCount int) (map[string]any, error) {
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
	if info.Size() != 1090774595 {
		return nil, fmt.Errorf("C1 fixture must be exactly 1,090,774,595 bytes, got %d", info.Size())
	}
	store, err := queryview.New(ctx, root, keyCount)
	if err != nil {
		return nil, err
	}
	defer store.Close()
	digest := sha256.New()
	reader := csv.NewReader(bufio.NewReaderSize(io.TeeReader(file, digest), 1<<20))
	reader.ReuseRecord = true
	reader.FieldsPerRecord = 16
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
			return nil, fmt.Errorf("C1 generator oracle differs at source row %d", count)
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
	if count != 5000000 || fmt.Sprintf("%x", digest.Sum(nil)) != "9d6b8b2903e9c400fca0dc965aace23bc0575efefd2864f862218ac693ff266b" {
		return nil, fmt.Errorf("C1 fixture count/hash differs from the frozen manifest")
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
	var previous int64
	var verified int64
	for start := int64(0); start < count; start += queryview.MaxWindowRows {
		rows, err := store.Window(start, queryview.MaxWindowRows)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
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
	return map[string]any{"acceptance": false, "experiment": "sqlite-projected-key-sort", "source": path,
		"sourceBytes": info.Size(), "sourceSHA256": fmt.Sprintf("%x", digest.Sum(nil)), "rows": count, "keys": keyCount,
		"prepareMs": prepared.Sub(started).Milliseconds(), "sealMs": sealed.Sub(prepared).Milliseconds(),
		"totalMs": sealed.Sub(started).Milliseconds(), "oracleMs": time.Since(sealed).Milliseconds(),
		"oracle": "full row-ID permutation and independent generated-key order", "retainedScratchBytes": diskBytes,
		"cacheKiB": queryview.CacheKiB, "heapAllocBytes": memory.HeapAlloc, "heapSysBytes": memory.HeapSys}, nil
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
