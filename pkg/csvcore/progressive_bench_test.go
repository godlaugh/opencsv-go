package csvcore

import (
	"context"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func BenchmarkProgressiveScanVersusWindow(b *testing.B) {
	data := strings.Repeat(strings.Repeat("value,", 15)+"last\n", 1024)
	metadata := progressiveMetadata(data, ',')
	index, err := BuildProgressiveIndex(context.Background(), io.NopCloser(strings.NewReader(data)), metadata, ProgressiveIndexOptions{}, nil)
	if err != nil {
		b.Fatal(err)
	}
	for _, scan := range []bool{false, true} {
		b.Run(fmt.Sprintf("scan=%t", scan), func(b *testing.B) {
			b.SetBytes(int64(len(data)))
			b.ReportAllocs()
			for n := 0; n < b.N; n++ {
				cells := 0
				if scan {
					_, err = ScanProgressiveWindow(context.Background(), strings.NewReader(data), metadata, index, 0, 1024, func(_ int, record []string) error {
						cells += len(record)
						return nil
					})
				} else {
					var window ProgressiveWindow
					window, err = ReadProgressiveWindow(context.Background(), strings.NewReader(data), metadata, index, 0, 1024)
					for _, record := range window.Rows {
						cells += len(record)
					}
				}
				if err != nil || cells != 1024*16 {
					b.Fatal(cells, err)
				}
			}
		})
	}
}

// This opt-in core measurement is not browser performance acceptance.
func BenchmarkProgressiveIndex1GB(b *testing.B) {
	path := os.Getenv("OPENCSV_LARGE_FIXTURE")
	if path == "" {
		b.Skip("set OPENCSV_LARGE_FIXTURE to the generated 5000000 x 16 fixture")
	}
	info, err := os.Stat(path)
	if err != nil {
		b.Fatal(err)
	}
	if info.Size() < 1_000_000_000 || info.Size() > 1_250_000_000 {
		b.Fatalf("fixture size=%d", info.Size())
	}
	metadata := progressiveMetadata("", ',')
	metadata.Path, metadata.SizeBytes = path, info.Size()
	b.SetBytes(info.Size())
	b.ResetTimer()
	for run := 0; run < b.N; run++ {
		file, err := os.Open(path)
		if err != nil {
			b.Fatal(err)
		}
		started := time.Now()
		index, err := BuildProgressiveIndex(context.Background(), file, metadata, ProgressiveIndexOptions{}, nil)
		duration := time.Since(started)
		b.StopTimer()
		if err != nil || !index.Complete || index.Rows != 5_000_001 {
			b.Fatalf("index=%+v err=%v", index, err)
		}
		file, err = os.Open(path)
		if err != nil {
			b.Fatal(err)
		}
		var maxWindow time.Duration
		for _, start := range []int{1, 2_500_000, 5_000_001 - 160} {
			started := time.Now()
			window, readErr := ReadProgressiveWindow(context.Background(), file, metadata, index, start, 160)
			maxWindow = max(maxWindow, time.Since(started))
			if readErr != nil {
				_ = file.Close()
				b.Fatal(readErr)
			}
			if len(window.Rows) != 160 || window.Pending || !window.TotalRowsFinal {
				_ = file.Close()
				b.Fatalf("bad window: %+v", window)
			}
			for n, record := range window.Rows {
				id := start + n
				if len(record) != 16 || window.SourceRows[n] != id {
					b.Fatalf("row %d: %v", id, record)
				}
				for col, value := range record {
					var want string
					switch {
					case col == 0:
						want = strconv.Itoa(id)
					case col%4 == 0:
						want = fmt.Sprintf("%.2f", float64(id*(col+3))/7)
					case col%4 == 1:
						want = fmt.Sprintf("segment_%d", (id-1)%12)
					case col%4 == 2:
						want = fmt.Sprintf("2026-05-%02d", (id-1)%28+1)
					default:
						want = fmt.Sprintf("note row %d col %d", id, col+1)
					}
					if value != want {
						_ = file.Close()
						b.Fatalf("row=%d col=%d value=%q want=%q", id, col, value, want)
					}
				}
			}
		}
		_ = file.Close()
		b.Logf("run=%d bytes=%d index=%s maxWindow=%s offsetBytes=%d", run+1, info.Size(), duration, maxWindow, index.OffsetBytes)
		b.StartTimer()
	}
}
