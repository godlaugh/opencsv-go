package main

import (
	"bufio"
	"context"
	"database/sql/driver"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	duckdb "github.com/duckdb/duckdb-go/v2"
	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/queryview"
)

// This experiment never changes the production Store or document search path.
type mappingConnection struct {
	connector *duckdb.Connector
	conn      *duckdb.Conn
}

func openMappingConnection(ctx context.Context, path, scratch string, readOnly bool) (_ *mappingConnection, resultErr error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// This installed engine derives WAL paths before '?'. Never let an experiment
	// touch a derived sibling path outside its private database directory.
	if strings.Contains(path, "?") {
		return nil, errors.New("experimental native database cache path cannot contain '?' (source paths are unrestricted)")
	}
	options := url.Values{"memory_limit": {"128MiB"}, "threads": {"1"},
		"autoload_known_extensions": {"false"}, "autoinstall_known_extensions": {"false"},
		"preserve_insertion_order": {"false"}}
	connection := &mappingConnection{}
	defer func() {
		if resultErr != nil {
			resultErr = errors.Join(resultErr, connection.close())
		}
	}()
	var err error
	connection.connector, err = duckdb.NewConnector("?"+options.Encode(), nil)
	if err != nil {
		return nil, err
	}
	raw, err := connection.connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	connection.conn = raw.(*duckdb.Conn)
	literal := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "''") + "'" }
	mode := ""
	if readOnly {
		mode = " (READ_ONLY)"
	}
	if !readOnly {
		allowed := []string{literal(path), literal(path + ".wal"), literal(path + ".wal.checkpoint"), literal(path + ".wal.recovery")}
		if _, err := connection.conn.ExecContext(ctx, "SET allowed_paths = ["+strings.Join(allowed, ",")+"]", nil); err != nil {
			return nil, err
		}
	}
	for _, statement := range []string{
		"SET temp_directory = " + literal(scratch),
		"ATTACH " + literal(path) + " AS ordered" + mode,
		"SET enable_external_access = false",
	} {
		if _, err := connection.conn.ExecContext(ctx, statement, nil); err != nil {
			return nil, err
		}
	}
	return connection, nil
}

func (connection *mappingConnection) close() error {
	var err error
	if connection.conn != nil {
		err = connection.conn.Close()
		connection.conn = nil
	}
	if connection.connector != nil {
		err = errors.Join(err, connection.connector.Close())
		connection.connector = nil
	}
	return err
}

func buildExperimentMapping(ctx context.Context, path, scratch string, rows int64, sourceAt func(int64) int64) (resultErr error) {
	connection, err := openMappingConnection(ctx, path, scratch, false)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, connection.close()) }()
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE ordered.positions (source BIGINT NOT NULL, position BIGINT NOT NULL)", nil); err != nil {
		return err
	}
	// Batches keep uncommitted appender state bounded independently of buffer_limit.
	for start := int64(0); start < rows; start += 65536 {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := connection.conn.ExecContext(ctx, "BEGIN", nil); err != nil {
			return err
		}
		appender, err := duckdb.NewAppender(connection.conn, "ordered", "main", "positions")
		if err != nil {
			return err
		}
		for position := start; position < min(rows, start+65536); position++ {
			if err = ctx.Err(); err != nil {
				break
			}
			if err = appender.AppendRow(sourceAt(position), position); err != nil {
				break
			}
		}
		if err = errors.Join(err, appender.Close()); err != nil {
			return err
		}
		if _, err := connection.conn.ExecContext(ctx, "COMMIT", nil); err != nil {
			return err
		}
	}
	return nil
}

func runMappedSearch(ctx context.Context, source, mapping, scratch string, manifest workflowprobe.CSVManifest, action string, lastSource int64) (_ *queryview.RowLog, _ map[string]any, resultErr error) {
	var ownedLog *queryview.RowLog
	defer func() {
		if resultErr != nil && ownedLog != nil {
			resultErr = errors.Join(resultErr, ownedLog.Close())
		}
	}()
	plan, err := csvQueryPlan(manifest.Rows, action)
	if err != nil || plan.search == nil {
		return nil, nil, errors.New("mapping experiment requires a search workload")
	}
	if action == "search-tail" {
		plan.search.Query, plan.first = strconv.FormatInt(lastSource, 10), lastSource
	}
	started := time.Now()
	connection, err := openMappingConnection(ctx, mapping, filepath.Join(scratch, "query-spill"), true)
	if err != nil {
		return nil, nil, err
	}
	defer func() { resultErr = errors.Join(resultErr, connection.close()) }()
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE matches (source BIGINT NOT NULL, column_id BIGINT NOT NULL)", nil); err != nil {
		return nil, nil, err
	}
	file, err := os.Open(source)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if file != nil {
			resultErr = errors.Join(resultErr, file.Close())
		}
	}()
	reader := csv.NewReader(bufio.NewReaderSize(file, 1<<20))
	reader.ReuseRecord, reader.FieldsPerRecord = true, manifest.Columns
	if _, err := reader.Read(); err != nil {
		return nil, nil, err
	}
	var appender *duckdb.Appender
	defer func() {
		if appender != nil {
			resultErr = errors.Join(resultErr, appender.Close())
		}
	}()
	finish := func() error {
		if appender == nil {
			return nil
		}
		err := appender.Close()
		appender = nil
		if err == nil {
			_, err = connection.conn.ExecContext(ctx, "COMMIT", nil)
		}
		return err
	}
	var sourceRows, matches int64
	query := plan.search.Query
	if !plan.search.CaseSensitive {
		query = strings.ToLower(query)
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		record, err := reader.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, err
		}
		sourceRows++
		first, end := 0, len(record)
		if column := plan.search.Column; column != nil {
			first, end = *column, *column+1
		}
		for column := first; column < end; column++ {
			value := record[column]
			if !plan.search.CaseSensitive {
				value = strings.ToLower(value)
			}
			matched := value == query
			if !plan.search.WholeCell {
				matched = strings.Contains(value, query)
			}
			if !matched {
				continue
			}
			if appender == nil {
				if _, err := connection.conn.ExecContext(ctx, "BEGIN", nil); err != nil {
					return nil, nil, err
				}
				appender, err = duckdb.NewAppenderFromConn(connection.conn, "", "matches")
				if err != nil {
					return nil, nil, err
				}
			}
			if err := appender.AppendRow(sourceRows, int64(column)); err != nil {
				return nil, nil, err
			}
			matches++
			if matches%65536 == 0 {
				if err := finish(); err != nil {
					return nil, nil, err
				}
			}
		}
	}
	if sourceRows != manifest.Rows || matches != plan.count {
		return nil, nil, fmt.Errorf("source query count differs: rows=%d matches=%d", sourceRows, matches)
	}
	if err := finish(); err != nil {
		return nil, nil, err
	}
	err = file.Close()
	file = nil
	if err != nil {
		return nil, nil, err
	}
	scanMs := time.Since(started).Milliseconds()
	log, err := queryview.NewRowLog(scratch, 3)
	if err != nil {
		return nil, nil, err
	}
	ownedLog = log
	metrics, err := publishMappedMatches(ctx, connection, log, manifest.Rows, manifest.Columns, matches > 0)
	if err != nil {
		return nil, nil, err
	}
	if err := connection.close(); err != nil {
		return nil, nil, err
	}
	totalMs := time.Since(started).Milliseconds()
	return log, map[string]any{"action": action, "sourceRows": sourceRows, "matches": metrics.matches,
		"scanMs": scanMs, "joinMs": metrics.joinMs, "orderMs": metrics.orderMs,
		"publishAndNativeCloseMs": totalMs - scanMs - metrics.joinMs - metrics.orderMs,
		"totalMs":                 totalMs, "resultPageRows": metrics.pageRows, "maxMaterializedRows": metrics.maxMaterializedRows}, nil
}

type mappingPublishMetrics struct {
	matches, joinMs, orderMs, pageRows, maxMaterializedRows int64
}

func publishMappedMatches(ctx context.Context, connection *mappingConnection, log *queryview.RowLog, viewRows int64, columns int, hasMatches bool) (metrics mappingPublishMetrics, resultErr error) {
	started := time.Now()
	// Separate blocking operators and persist their output in spillable tables.
	// The driver's QueryContext materializes its result outside the buffer budget.
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE joined AS SELECT p.source, m.column_id, p.position FROM ordered.positions p JOIN matches m USING (source)", nil); err != nil {
		return metrics, fmt.Errorf("join matches: %w", err)
	}
	metrics.joinMs = time.Since(started).Milliseconds()
	if _, err := connection.conn.ExecContext(ctx, "DROP TABLE matches", nil); err != nil {
		return metrics, err
	}
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE ordered_matches AS SELECT * FROM joined ORDER BY position, column_id", nil); err != nil {
		return metrics, fmt.Errorf("order matches: %w", err)
	}
	if _, err := connection.conn.ExecContext(ctx, "DROP TABLE joined", nil); err != nil {
		return metrics, err
	}
	metrics.orderMs = time.Since(started).Milliseconds() - metrics.joinMs
	// At most one match per cell: cap materialized native pages at 1M triples.
	metrics.pageRows = int64(min(262144, max(1, 1048576/max(1, columns))))
	for start := int64(0); start < viewRows && hasMatches; start += metrics.pageRows {
		args := []driver.NamedValue{{Ordinal: 1, Value: start}, {Ordinal: 2, Value: start + metrics.pageRows}}
		var materializedRows int64
		err := visitMappingRows(ctx, connection, "SELECT source, column_id, position FROM ordered_matches WHERE position >= ? AND position < ? ORDER BY position, column_id", args, 3, func(values []driver.Value) error {
			if err := log.Append(ctx, values[0].(int64), values[1].(int64), values[2].(int64)); err != nil {
				return err
			}
			metrics.matches++
			materializedRows++
			return nil
		})
		if err != nil {
			return metrics, err
		}
		metrics.maxMaterializedRows = max(metrics.maxMaterializedRows, materializedRows)
	}
	if _, err := log.Publish(ctx); err != nil {
		return metrics, err
	}
	if err := log.CloseWriter(); err != nil {
		return metrics, err
	}
	return metrics, nil
}

func visitMappingRows(ctx context.Context, connection *mappingConnection, query string, args []driver.NamedValue, width int, visit func([]driver.Value) error) (resultErr error) {
	rows, err := connection.conn.QueryContext(ctx, query, args)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, rows.Close()) }()
	values := make([]driver.Value, width)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := rows.Next(values); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			return err
		}
		if err := visit(values); err != nil {
			return err
		}
	}
}

func verifyExperimentMapping(ctx context.Context, path, scratch string, count int64, sourceAt func(int64) int64) (resultErr error) {
	connection, err := openMappingConnection(ctx, path, scratch, true)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, connection.close()) }()
	if err := visitMappingRows(ctx, connection, "SELECT count(*) FROM ordered.positions", nil, 1, func(values []driver.Value) error {
		if values[0].(int64) != count {
			return errors.New("native position map has an unexpected row count")
		}
		return nil
	}); err != nil {
		return err
	}
	seen := make([]byte, (count+7)/8)
	var verified int64
	for start := int64(0); start < count; start += 262144 {
		args := []driver.NamedValue{{Ordinal: 1, Value: start}, {Ordinal: 2, Value: start + 262144}}
		if err := visitMappingRows(ctx, connection, "SELECT source, position FROM ordered.positions WHERE position >= ? AND position < ?", args, 2, func(values []driver.Value) error {
			source, position := values[0].(int64), values[1].(int64)
			if position < start || position >= min(count, start+262144) || source != sourceAt(position) || seen[position/8]&(1<<uint(position%8)) != 0 {
				return errors.New("native position map differs from complete fixture oracle")
			}
			seen[position/8] |= 1 << uint(position%8)
			verified++
			return nil
		}); err != nil {
			return err
		}
	}
	if verified != count {
		return errors.New("native position map is incomplete")
	}
	return nil
}

func mappedSearchExperiment(ctx context.Context, path, root, action string, manifest workflowprobe.CSVManifest) (_ map[string]any, resultErr error) {
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	order, err := fixtureSortedRow(manifest.Rows, 3)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "mapped-search-experiment-*")
	if err != nil {
		return nil, err
	}
	defer func() { resultErr = errors.Join(resultErr, os.RemoveAll(dir)) }()
	mapping := filepath.Join(dir, "positions.duckdb")
	started := time.Now()
	if err := buildExperimentMapping(ctx, mapping, filepath.Join(dir, "build-spill"), manifest.Rows, order); err != nil {
		return nil, err
	}
	buildMs := time.Since(started).Milliseconds()
	verifiedAt := time.Now()
	if err := verifyExperimentMapping(ctx, mapping, filepath.Join(dir, "verify-spill"), manifest.Rows, order); err != nil {
		return nil, err
	}
	mapOracleMs := time.Since(verifiedAt).Milliseconds()
	info, err := os.Stat(mapping)
	if err != nil {
		return nil, err
	}
	emit(map[string]any{"phase": "mapping-built", "rows": manifest.Rows, "mappingBuildMs": buildMs, "mappingBytes": info.Size()})
	log, result, err := runMappedSearch(ctx, path, mapping, dir, manifest, action, order(manifest.Rows-1))
	if err != nil {
		return nil, err
	}
	defer func() { resultErr = errors.Join(resultErr, log.Close()) }()
	plan, err := csvQueryPlan(manifest.Rows, action)
	if err != nil {
		return nil, err
	}
	if action == "search-tail" {
		plan.first = order(manifest.Rows - 1)
	}
	var matched int64
	// Validate the entire view and every match in visible order, independently of SQL.
	var page []int64
	position := 0
	for ordinal := int64(0); ordinal < manifest.Rows; ordinal++ {
		if ordinal%4096 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		source := order(ordinal)
		if plan.count == 0 || source < plan.first || (source-plan.first)%plan.step != 0 || (source-plan.first)/plan.step >= plan.count {
			continue
		}
		if position == len(page) {
			page, err = log.Window(ctx, result["matches"].(int64), matched, 4096)
			if err != nil {
				return nil, err
			}
			position = 0
		}
		if len(page)-position < 3 || page[position] != source || page[position+1] != int64(plan.column) || page[position+2] != ordinal {
			return nil, fmt.Errorf("mapped match oracle differs at view ordinal %d", ordinal)
		}
		position += 3
		matched++
	}
	if matched != plan.count || matched != result["matches"].(int64) {
		return nil, errors.New("mapped query did not preserve complete match count")
	}
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	result["experiment"], result["acceptance"] = "sequential-source-search-with-native-map", false
	result["fixture"], result["rows"] = manifest.Fixture, manifest.Rows
	result["mappingBuildMs"], result["mappingBytes"] = buildMs, info.Size()
	result["completeMappingOracleMs"] = mapOracleMs
	result["mappingOrigin"] = "generated frozen three-key fixture oracle, not a production sort; build excluded from query timing"
	result["oracle"] = "complete matched source/column/view coordinates in view order; frozen source hashes before/after"
	result["limitations"] = "isolated parser/matcher; no document lifecycle, progressive publication, UI, XLSX or first-use sort acceptance"
	return result, nil
}
