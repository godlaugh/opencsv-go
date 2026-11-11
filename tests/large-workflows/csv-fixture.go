package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/opencsv/opencsv/internal/workflowprobe"
)

func generateC10(ctx context.Context, path string) (_ map[string]any, err error) {
	started := time.Now()
	for _, name := range []string{path, path + ".manifest.json"} {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			return nil, fmt.Errorf("fixture output must not exist: %s", name)
		}
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".opencsv-c10-*")
	if err != nil {
		return nil, err
	}
	base, err := file.Stat()
	if err != nil {
		_ = file.Close()
		_ = os.Remove(file.Name())
		return nil, err
	}
	published := false
	defer func() {
		_ = file.Close()
		removeOwnedFixture(file.Name(), base)
		if err != nil && published {
			removeOwnedFixture(path, base)
		}
	}()
	digest := sha256.New()
	buffer := bufio.NewWriterSize(io.MultiWriter(file, digest), 1<<20)
	checkpoint := func(rows int64) error {
		if err := buffer.Flush(); err != nil {
			return err
		}
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if info.Size() > 12000000000 {
			return errors.New("C10 generation exceeded its frozen fixture-size range")
		}
		if rows == 5000000 {
			c1 := workflowprobe.C1Manifest()
			if info.Size() != c1.SourceBytes || fmt.Sprintf("%x", digest.Sum(nil)) != c1.SourceSHA256 {
				return errors.New("C10 prefix differs from the existing frozen C1 fixture")
			}
		}
		emit(map[string]any{"phase": "generating", "fixture": "C10", "rows": rows, "sourceBytes": info.Size(), "elapsedMs": time.Since(started).Milliseconds()})
		return ctx.Err()
	}
	if err := writeSyntheticFixture(ctx, buffer, 50000000, 16, checkpoint); err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	manifest := workflowprobe.CSVManifest{Fixture: "C10", Generator: "csvcore.GenerateSynthetic", GeneratorVersion: 1,
		Rows: 50000000, Columns: 16, SourceBytes: info.Size(), SourceSHA256: fmt.Sprintf("%x", digest.Sum(nil))}
	if err := manifest.Validate(); err != nil {
		return nil, err
	}
	if err := file.Sync(); err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Link publishes without replacing a destination created during generation.
	if err := os.Link(file.Name(), path); err != nil {
		return nil, err
	}
	published = true
	manifestFile, err := os.OpenFile(path+".manifest.json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	manifestBase, statErr := manifestFile.Stat()
	writeErr := json.NewEncoder(manifestFile).Encode(manifest)
	err = errors.Join(statErr, writeErr, manifestFile.Close())
	if err != nil {
		if manifestBase != nil {
			removeOwnedFixture(path+".manifest.json", manifestBase)
		}
		return nil, err
	}
	return map[string]any{"fixture": manifest.Fixture, "source": path, "manifest": path + ".manifest.json",
		"sourceBytes": manifest.SourceBytes, "sourceSHA256": manifest.SourceSHA256, "rows": manifest.Rows,
		"columns": manifest.Columns, "generator": manifest.Generator, "generatorVersion": manifest.GeneratorVersion,
		"totalMs": time.Since(started).Milliseconds(), "oracle": "first 5,000,000 rows byte-identical to frozen C1"}, nil
}

func removeOwnedFixture(path string, base os.FileInfo) {
	if info, err := os.Lstat(path); err == nil && os.SameFile(base, info) {
		_ = os.Remove(path)
	}
}

// This optimized fixture writer must remain byte-identical to GenerateSynthetic.
func writeSyntheticFixture(ctx context.Context, output io.Writer, rows int64, columns int, checkpoint func(int64) error) error {
	writer := csv.NewWriter(output)
	header := make([]string, columns)
	header[0] = "id"
	suffixes := make([]string, columns)
	for column := 1; column < columns; column++ {
		header[column] = fmt.Sprintf("field_%02d", column)
		suffixes[column] = " col " + strconv.Itoa(column+1)
	}
	if err := writer.Write(header); err != nil {
		return err
	}
	var segments [12]string
	var dates [28]string
	for index := range segments {
		segments[index] = fmt.Sprintf("segment_%d", index)
	}
	for index := range dates {
		dates[index] = fmt.Sprintf("2026-05-%02d", index+1)
	}
	record := make([]string, columns)
	for row := int64(0); row < rows; row++ {
		if row%4096 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		record[0] = strconv.FormatInt(row+1, 10)
		note := "note row " + record[0]
		for column := 1; column < columns; column++ {
			switch column % 4 {
			case 0:
				record[column] = strconv.FormatFloat(float64((row+1)*int64(column+3))/7.0, 'f', 2, 64)
			case 1:
				record[column] = segments[row%12]
			case 2:
				record[column] = dates[row%28]
			case 3:
				record[column] = note + suffixes[column]
			}
		}
		if err := writer.Write(record); err != nil {
			return err
		}
		if (row+1)%1000000 == 0 || row+1 == rows {
			writer.Flush()
			if err := writer.Error(); err != nil {
				return err
			}
			if checkpoint != nil {
				if err := checkpoint(row + 1); err != nil {
					return err
				}
			}
		}
	}
	writer.Flush()
	return errors.Join(writer.Error(), ctx.Err())
}
