package xlsx

import (
	"context"
	"os"
	"testing"
)

// Uses the independently verified frozen fixture; these isolated microbenchmarks
// exclude document preparation/queries and are never acceptance timings.
func BenchmarkFrozenX250Stream(b *testing.B) {
	path := os.Getenv("OPENCSV_XLSX_BENCH_SOURCE")
	if path == "" {
		b.Skip("set OPENCSV_XLSX_BENCH_SOURCE to the frozen X250.xlsx")
	}
	file, err := os.Open(path)
	if err != nil {
		b.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		b.Fatal(err)
	}
	book, err := OpenStream(context.Background(), file, info.Size(), b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	defer book.Close()
	if book.SharedStrings().Count != 250000 {
		b.Fatal("not the X250 dictionary")
	}
	b.Run("dictionary", func(b *testing.B) {
		b.ReportAllocs()
		for iteration := 0; iteration < b.N; iteration++ {
			for row := int64(0); row < 250000; row++ {
				for _, shift := range []int64{0, 13 * 7919, 16 * 7919, 19 * 7919, 22 * 7919} {
					value, err := book.shared.get((row + shift) % 250000)
					if err != nil || len(value) != 29 {
						b.Fatal(row, shift, err)
					}
				}
			}
		}
		b.ReportMetric(1250000, "lookups/op")
	})
	for _, name := range []string{"worksheet", "worksheet-reads"} {
		b.Run(name, func(b *testing.B) {
			var dataReads, offsetReads int64
			data, offsets := book.shared.dataPages.source, book.shared.offsetPages.source
			if name == "worksheet-reads" {
				book.shared.dataPages.source = sharedReaderFunc(func(p []byte, offset int64) (int, error) {
					dataReads++
					return data.ReadAt(p, offset)
				})
				book.shared.offsetPages.source = sharedReaderFunc(func(p []byte, offset int64) (int, error) {
					offsetReads++
					return offsets.ReadAt(p, offset)
				})
				defer func() { book.shared.dataPages.source, book.shared.offsetPages.source = data, offsets }()
			}
			b.ReportAllocs()
			for iteration := 0; iteration < b.N; iteration++ {
				rows, cells := 0, 0
				err := book.WalkSheet(context.Background(), DecodeOptions{SheetName: "Data"}, func(row StreamRow) error { rows++; cells += len(row.Values); return nil })
				if err != nil || rows != 250001 || cells != 6000024 {
					b.Fatal(rows, cells, err)
				}
			}
			b.ReportMetric(6000024, "cells/op")
			if name == "worksheet-reads" {
				b.ReportMetric(float64(dataReads)/float64(b.N), "shared-data-reads/op")
				b.ReportMetric(float64(offsetReads)/float64(b.N), "shared-offset-reads/op")
			}
		})
	}
}
