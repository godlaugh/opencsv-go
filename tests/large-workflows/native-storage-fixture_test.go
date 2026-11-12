package main

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestNativeStorageFixtureFullValuesAndOwnership(t *testing.T) {
	for _, format := range []string{"csv", "xlsx"} {
		t.Run(format, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "native."+format)
			result, err := generateNativeStorageUIFixture(path)
			if err != nil || result["rows"] != 20000 || result["acceptance"] != false {
				t.Fatal(result, err)
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			if format == "csv" && info.Size() <= 160_000_000 {
				t.Fatal("not a wide-value source", info.Size())
			}
			if format == "xlsx" && info.Size() >= 10_000_000 {
				t.Fatal("fixture must exercise compressed-size routing", info.Size())
			}
			count := 0
			check := func(row []string) error {
				want := []string{"id", "category", "note"}
				if count > 0 {
					want = []string{fmt.Sprint(count), fmt.Sprintf("group_%d", count%3), strings.Repeat("x", 8192) + fmt.Sprintf("key-%06d", count)}
				}
				if !slices.Equal(row, want) {
					return fmt.Errorf("full fixture value mismatch at %d", count)
				}
				count++
				return nil
			}
			if format == "csv" {
				reader := csv.NewReader(file)
				for {
					row, err := reader.Read()
					if err == io.EOF {
						break
					}
					if err != nil {
						t.Fatal(err)
					}
					if err := check(row); err != nil {
						t.Fatal(err)
					}
				}
			} else {
				book, err := xlsx.OpenStream(context.Background(), file, info.Size(), t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				defer book.Close()
				err = book.WalkSheet(context.Background(), xlsx.DecodeOptions{SheetName: "Data"}, func(row xlsx.StreamRow) error {
					if row.Index != count {
						return fmt.Errorf("row index %d != %d", row.Index, count)
					}
					return check(row.Values)
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			if count != 20001 {
				t.Fatal(count)
			}
			if _, err := generateNativeStorageUIFixture(path); err == nil {
				t.Fatal("overwrote fixture")
			}
			after, err := file.Stat()
			if err != nil || after.Size() != info.Size() {
				t.Fatal(after, err)
			}
		})
	}
}
