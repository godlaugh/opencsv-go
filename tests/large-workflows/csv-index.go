package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"sort"
	"time"

	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/csvcore"
)

type hashedIndexSource struct {
	io.Reader
	file *os.File
}

func (source hashedIndexSource) Close() error { return source.file.Close() }

func indexCSV(ctx context.Context, path, root string, manifest workflowprobe.CSVManifest) (_ map[string]any, resultErr error) {
	if err := manifest.Validate(); err != nil {
		return nil, err
	}
	started := time.Now()
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	base, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !base.Mode().IsRegular() || base.Size() != manifest.SourceBytes {
		return nil, errors.New("source differs from frozen fixture size")
	}
	doc, _, err := csvcore.ReadProgressivePreview(ctx, file, path, base.Size(), csvcore.OpenOptions{PreviewRows: 160})
	if err != nil {
		return nil, err
	}
	previewMs := time.Since(started).Seconds() * 1000
	for row, cells := range doc.Preview {
		if err := checkSyntheticRow(cells, row, manifest.Columns); err != nil {
			return nil, err
		}
	}
	store, err := csvcore.NewPagedOffsets(root)
	if err != nil {
		return nil, err
	}
	defer func() { resultErr = errors.Join(resultErr, store.Close()) }()
	hash := sha256.New()
	var lastProgress int64
	indexStart := time.Now()
	index, err := csvcore.BuildProgressiveIndex(ctx, hashedIndexSource{Reader: io.TeeReader(file, hash), file: file}, doc.Metadata,
		csvcore.ProgressiveIndexOptions{OffsetStore: store}, func(index csvcore.ProgressiveIndex) error {
			if index.ProcessedBytes-lastProgress >= 1_000_000_000 || index.Complete {
				emit(map[string]any{"phase": "index-progress", "rows": index.Rows, "bytes": index.ProcessedBytes, "elapsedMs": time.Since(indexStart).Milliseconds()})
				lastProgress = index.ProcessedBytes
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	indexMs := time.Since(indexStart).Seconds() * 1000
	if !index.Complete || int64(index.Rows) != manifest.Rows+1 || index.IndexedBytes != base.Size() || fmt.Sprintf("%x", hash.Sum(nil)) != manifest.SourceSHA256 {
		return nil, errors.New("complete index differs from frozen fixture shape/hash")
	}
	diskBytes, err := store.DiskBytes()
	if err != nil || diskBytes != (manifest.Rows+1)*8 {
		return nil, fmt.Errorf("unexpected offset bytes %d: %v", diskBytes, err)
	}
	windows, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer windows.Close()
	random := rand.New(rand.NewSource(1))
	timings := make([]float64, 200)
	for n := range timings {
		start := random.Intn(index.Rows - 160)
		if n == 0 {
			start = 0
		}
		if n == 1 {
			start = index.Rows - 160
		}
		windowStart := time.Now()
		window, err := csvcore.ReadProgressiveWindow(ctx, windows, doc.Metadata, index, start, 160)
		timings[n] = time.Since(windowStart).Seconds() * 1000
		if err != nil {
			return nil, err
		}
		if len(window.Rows) != 160 || window.Pending || !window.TotalRowsFinal {
			return nil, errors.New("invalid complete window")
		}
		for row, cells := range window.Rows {
			if window.SourceRows[row] != start+row {
				return nil, errors.New("incorrect source coordinate")
			}
			if err := checkSyntheticRow(cells, start+row, manifest.Columns); err != nil {
				return nil, err
			}
		}
	}
	sorted := append([]float64(nil), timings...)
	sort.Float64s(sorted)
	current, err := os.Stat(path)
	if err != nil || !os.SameFile(base, current) || base.Size() != current.Size() || !base.ModTime().Equal(current.ModTime()) {
		return nil, errors.New("source changed during probe")
	}
	return map[string]any{"experiment": "paged-csv-index", "fixture": manifest.Fixture, "source": path, "sourceBytes": base.Size(),
		"sourceSHA256": manifest.SourceSHA256, "indexedRows": index.Rows, "previewRows": len(doc.Preview), "previewMs": previewMs,
		"indexMs": indexMs, "totalMs": time.Since(started).Seconds() * 1000, "offsetDiskBytes": diskBytes, "offsetCachedBytes": store.CachedBytes(),
		"offsetCacheLimitBytes": csvcore.OffsetCacheBytes, "windowCount": len(timings), "windowRows": 160, "windowTimingsMs": timings,
		"windowP95Ms": sorted[189], "windowMaxMs": sorted[len(sorted)-1], "oracle": "full source SHA-256 and row count; every cell/coordinate in 200 seeded windows including head/tail",
		"acceptance": false}, nil
}

func checkSyntheticRow(cells []string, sourceRow, columns int) error {
	if len(cells) != columns {
		return fmt.Errorf("row %d has %d columns", sourceRow, len(cells))
	}
	for col, actual := range cells {
		var want string
		if sourceRow == 0 {
			want = fmt.Sprintf("field_%02d", col)
			if col == 0 {
				want = "id"
			}
		} else if col == 0 {
			want = fmt.Sprint(sourceRow)
		} else {
			switch col % 4 {
			case 0:
				want = fmt.Sprintf("%.2f", float64(sourceRow*(col+3))/7)
			case 1:
				want = fmt.Sprintf("segment_%d", (sourceRow-1)%12)
			case 2:
				want = fmt.Sprintf("2026-05-%02d", (sourceRow-1)%28+1)
			case 3:
				want = fmt.Sprintf("note row %d col %d", sourceRow, col+1)
			}
		}
		if actual != want {
			return fmt.Errorf("row=%d column=%d got=%q want=%q", sourceRow, col, actual, want)
		}
	}
	return nil
}
