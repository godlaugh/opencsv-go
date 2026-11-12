package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql/driver"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
)

func TestMappedSearchExperimentCompleteRandomOrderAndReadOnlyMap(t *testing.T) {
	const count = 131077
	dir := filepath.Join(t.TempDir(), "mapping '# \u4e2d\u6587")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	var data bytes.Buffer
	if err := csvcore.GenerateSynthetic(&data, count, 16); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "source?name.csv")
	if err := os.WriteFile(path, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	manifest := workflowprobe.CSVManifest{Rows: count, Columns: 16}
	order := rand.New(rand.NewSource(37)).Perm(count)
	positions := make([]int, count+1)
	for ordinal, source := range order {
		positions[source+1] = ordinal
	}
	mapPath := filepath.Join(dir, "positions.duckdb")
	ctx := context.Background()
	if err := buildExperimentMapping(ctx, mapPath, filepath.Join(dir, "build"), count, func(row int64) int64 { return int64(order[row] + 1) }); err != nil {
		t.Fatal(err)
	}
	if err := verifyExperimentMapping(ctx, mapPath, filepath.Join(dir, "verify"), count, func(row int64) int64 { return int64(order[row] + 1) }); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(mapPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"search-prefix", "search-middle", "search-tail", "search-many", "search-absent", "search-text-tail", "search-text-absent"} {
		t.Run(action, func(t *testing.T) {
			last := int64(order[len(order)-1] + 1)
			log, result, err := runMappedSearch(ctx, path, mapPath, dir, manifest, action, last)
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			plan, _ := csvQueryPlan(count, action)
			if action == "search-tail" {
				plan.first = last
			}
			matches := result["matches"].(int64)
			if matches != plan.count {
				t.Fatal("incomplete mapping", matches, plan.count)
			}
			previous := int64(-1)
			for start := int64(0); start < matches; start += 4096 {
				page, err := log.Window(ctx, matches, start, 4096)
				if err != nil || len(page) != int(min(4096, matches-start))*3 {
					t.Fatal("truncated page", err)
				}
				for i := 0; i < len(page); i += 3 {
					source, column, ordinal := page[i], page[i+1], page[i+2]
					if source < plan.first || (source-plan.first)%plan.step != 0 || (source-plan.first)/plan.step >= plan.count ||
						column != int64(plan.column) || ordinal != int64(positions[source]) || ordinal <= previous {
						t.Fatal("mapped result differs from independent random permutation", page[i:i+3])
					}
					previous = ordinal
				}
			}
			after, err := os.ReadFile(mapPath)
			if err != nil || sha256.Sum256(before) != sha256.Sum256(after) {
				t.Fatal("read-only map changed", err)
			}
		})
	}
	connection, err := openMappingConnection(ctx, mapPath, filepath.Join(dir, "access-test"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.close()
	literalPath := strings.ReplaceAll(path, "'", "''")
	for _, statement := range []string{"DELETE FROM ordered.positions", "SELECT * FROM read_csv_auto('" + literalPath + "')", "SET enable_external_access=true"} {
		if _, err := connection.conn.ExecContext(ctx, statement, nil); err == nil {
			t.Fatal("mapping query admitted external access or mutation", statement)
		} else if strings.Contains(statement, "read_csv_auto") && !strings.Contains(err.Error(), "disabled") {
			t.Fatal("external read failed for a reason other than access policy", err)
		}
	}
	// A cancelled builder/query must return without publishing an accepted result.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := buildExperimentMapping(cancelled, filepath.Join(dir, "cancel.duckdb"), dir, count, func(row int64) int64 { return row }); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled builder succeeded", err)
	}
	if log, _, err := runMappedSearch(cancelled, path, mapPath, dir, manifest, "search-many", 1); !errors.Is(err, context.Canceled) || log != nil {
		t.Fatal("cancelled query published output", err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, data.Bytes()) {
		t.Fatal("source changed", err)
	}
	bad := filepath.Join(dir, "unsafe?cache.duckdb")
	if connection, err := openMappingConnection(ctx, bad, dir, false); err == nil || connection != nil {
		t.Fatal("unsafe WAL derivation path was admitted")
	}
	if _, err := os.Stat(bad); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("rejected cache path was touched", err)
	}
}

func TestMappedSearchExperimentMultiColumnFilteredViewAndBoundedPages(t *testing.T) {
	const count, columns = 70001, 17
	ctx := context.Background()
	dir := t.TempDir()
	path := filepath.Join(dir, "positions.duckdb")
	order := rand.New(rand.NewSource(73)).Perm(count)
	sourceAt := func(position int64) int64 { return int64(order[position]*2 + 1) }
	if err := buildExperimentMapping(ctx, path, dir, count, sourceAt); err != nil {
		t.Fatal(err)
	}
	connection, err := openMappingConnection(ctx, path, filepath.Join(dir, "query-spill"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.close()
	// Include every cell, plus source rows excluded by the filtered view.
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE matches AS SELECT i AS source, c AS column_id FROM range(1, 140003) r(i), range(17) cols(c)", nil); err != nil {
		t.Fatal(err)
	}
	log, err := queryview.NewRowLog(dir, 3)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	metrics, err := publishMappedMatches(ctx, connection, log, count, columns, true)
	if err != nil || metrics.matches != count*columns || metrics.pageRows >= count || metrics.maxMaterializedRows > 1048576 {
		t.Fatal("incomplete or unbounded mapped matches", metrics, err)
	}
	if metrics.maxMaterializedRows != metrics.pageRows*columns {
		t.Fatal("did not exercise a full native result page", metrics)
	}
	for start := int64(0); start < metrics.matches; start += 4096 {
		page, err := log.Window(ctx, metrics.matches, start, 4096)
		if err != nil || int64(len(page)) != min(4096, metrics.matches-start)*3 {
			t.Fatal("incomplete multi-column result page", err)
		}
		for i := 0; i < len(page); i += 3 {
			position, column := (start+int64(i/3))/columns, (start+int64(i/3))%columns
			if page[i] != sourceAt(position) || page[i+1] != column || page[i+2] != position {
				t.Fatal("filtered multi-column order differs", start, page[i:i+3])
			}
		}
	}
	// A visitor failure must release the active statement so the connection is reusable.
	want := errors.New("stop bounded visitor")
	if err := visitMappingRows(ctx, connection, "SELECT 1", nil, 1, func([]driver.Value) error { return want }); !errors.Is(err, want) {
		t.Fatal("visitor error was lost", err)
	}
	if err := visitMappingRows(ctx, connection, "SELECT 2", nil, 1, func([]driver.Value) error { return nil }); err != nil {
		t.Fatal("visitor retained an active result", err)
	}
}

func TestMappedSearchExperimentOracleRejectsCorruptMaps(t *testing.T) {
	ctx := context.Background()
	for _, mutation := range []string{
		"INSERT INTO ordered.positions VALUES (999, -1)",
		"INSERT INTO ordered.positions VALUES (999, 99)",
		"UPDATE ordered.positions SET position = 0 WHERE position = 3",
		"UPDATE ordered.positions SET source = 99 WHERE position = 3",
		"DELETE FROM ordered.positions WHERE position = 3",
	} {
		t.Run(mutation, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "map.duckdb")
			sourceAt := func(position int64) int64 { return position + 1 }
			if err := buildExperimentMapping(ctx, path, dir, 4, sourceAt); err != nil {
				t.Fatal(err)
			}
			connection, err := openMappingConnection(ctx, path, dir, false)
			if err != nil {
				t.Fatal(err)
			}
			_, err = connection.conn.ExecContext(ctx, mutation, nil)
			if err = errors.Join(err, connection.close()); err != nil {
				t.Fatal(err)
			}
			if err := verifyExperimentMapping(ctx, path, dir, 4, sourceAt); err == nil {
				t.Fatal("accepted a corrupt native mapping")
			}
		})
	}
}
