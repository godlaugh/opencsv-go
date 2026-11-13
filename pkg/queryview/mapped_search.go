package queryview

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

const mappedAppendRows = 65536
const mappedResultRows = 1 << 20

type positionConnection struct {
	connector *duckdb.Connector
	conn      *duckdb.Conn
	profile   *nativeStorageProfile
}

func openPositionConnection(ctx context.Context, path, scratch string, readOnly bool, metrics *nativeStorageCollector) (_ *positionConnection, resultErr error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// This engine derives WAL names incorrectly for '?'. Callers keep the normal
	// mapped scanner for that cache-path case; source filenames are unrestricted.
	if strings.Contains(path, "?") {
		return nil, errors.New("unsafe native position-map cache path")
	}
	options := url.Values{"memory_limit": {fmt.Sprintf("%dB", NativeMemoryLimitBytes)}, "threads": {"1"},
		"autoload_known_extensions": {"false"}, "autoinstall_known_extensions": {"false"},
		"preserve_insertion_order": {"false"}}
	connection := &positionConnection{}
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
	connection.profile = metrics.open(filepath.Dir(scratch))
	mode := ""
	var allowed []string
	if readOnly {
		mode = " (READ_ONLY)"
	} else {
		allowed = []string{literal(path), literal(path + ".wal"), literal(path + ".wal.checkpoint"), literal(path + ".wal.recovery")}
	}
	if connection.profile != nil {
		allowed = append(allowed, literal(connection.profile.path))
	}
	if len(allowed) > 0 {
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
	if err := connection.profile.configure(ctx, connection.conn); err != nil {
		return nil, err
	}
	return connection, nil
}

func (connection *positionConnection) close() error {
	var err error
	var finishMetrics func(error)
	if connection.conn != nil {
		finishMetrics = connection.profile.prepareClose(connection.conn)
		err = connection.conn.Close()
		connection.conn = nil
	}
	if connection.connector != nil {
		err = errors.Join(err, connection.connector.Close())
		connection.connector = nil
	}
	if finishMetrics != nil {
		finishMetrics(err)
	}
	return err
}

// PrepareSearchMap runs under the Store's single build owner, before publication.
// Its cost belongs to sorting. Sealed views retain files, not native connections.
func (s *Store) PrepareSearchMap(ctx context.Context) (resultErr error) {
	if s.closed || !s.sealed || s.failed != nil {
		return errors.New("sort view is not ready")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.searchMap != "" || strings.Contains(s.dir, "?") {
		return nil
	}
	dir, err := os.MkdirTemp(s.dir, "search-map-*")
	if err != nil {
		return err
	}
	defer func() {
		if resultErr != nil {
			resultErr = errors.Join(resultErr, os.RemoveAll(dir))
		}
	}()
	path := filepath.Join(dir, "positions.duckdb")
	connection, err := openPositionConnection(ctx, path, filepath.Join(dir, "spill"), false, s.metrics)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, connection.close()) }()
	if _, err := connection.conn.ExecContext(ctx, "CREATE TABLE ordered.positions (source BIGINT NOT NULL, position BIGINT NOT NULL)", nil); err != nil {
		return err
	}
	for start := int64(0); start < s.rows; start += mappedAppendRows {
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
		end := min(s.rows, start+mappedAppendRows)
		for position := start; position < end && err == nil; {
			var ids []int64
			ids, err = s.Window(position, int(min(MaxWindowRows, end-position)))
			if err != nil {
				break
			}
			if len(ids) == 0 {
				err = errors.New("incomplete sort mapping")
				break
			}
			for _, source := range ids {
				if err = ctx.Err(); err != nil {
					break
				}
				if source < 0 {
					err = errors.New("negative source in sort mapping")
					break
				}
				if err = appender.AppendRow(source, position); err != nil {
					break
				}
				position++
			}
		}
		if err = errors.Join(err, appender.Close()); err != nil {
			return err
		}
		if _, err := connection.conn.ExecContext(ctx, "COMMIT", nil); err != nil {
			return err
		}
	}
	if err := errors.Join(connection.close(), ctx.Err()); err != nil {
		return err
	}
	s.searchMap = path
	return nil
}

func (s *Store) HasSearchMap() bool { return s.sealed && !s.closed && s.searchMap != "" }

// MappedSearch consumes source-ordered, unique cell matches. One worker owns all
// methods; its caller pins the Store until Close and joins work on cancellation.
type MappedSearch struct {
	dir                       string
	connection                *positionConnection
	appender                  *duckdb.Appender
	rows                      int64
	lastRow, lastCol          int64
	maxColumn                 int64
	rowMatches, maxRowMatches int64
	pending                   int
	finished, closed          bool
	failed, closeErr          error
}

func (s *Store) NewMappedSearch(ctx context.Context, root string) (_ *MappedSearch, resultErr error) {
	if !s.HasSearchMap() {
		return nil, errors.New("position map is unavailable")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "opencsv-mapped-search-*")
	if err != nil {
		return nil, err
	}
	search := &MappedSearch{dir: dir, rows: s.rows, lastRow: -1, lastCol: -1, maxColumn: -1}
	defer func() {
		if resultErr != nil {
			resultErr = errors.Join(resultErr, search.Close())
		}
	}()
	search.connection, err = openPositionConnection(ctx, s.searchMap, filepath.Join(dir, "spill"), true, s.metrics)
	if err != nil {
		return nil, err
	}
	if _, err := search.connection.conn.ExecContext(ctx, "CREATE TABLE matches (source BIGINT NOT NULL, column_id BIGINT NOT NULL)", nil); err != nil {
		return nil, err
	}
	return search, nil
}

func (search *MappedSearch) Append(ctx context.Context, source, column int64) (resultErr error) {
	if search.closed || search.finished || search.failed != nil {
		return errors.New("mapped search is not writable")
	}
	defer func() {
		if resultErr != nil {
			search.failed = resultErr
		}
	}()
	if err := ctx.Err(); err != nil {
		return err
	}
	if source < 0 || column < 0 || source < search.lastRow || (source == search.lastRow && column <= search.lastCol) {
		return errors.New("matches must be unique and in source/cell order")
	}
	if search.appender == nil {
		if _, err := search.connection.conn.ExecContext(ctx, "BEGIN", nil); err != nil {
			return err
		}
		var err error
		search.appender, err = duckdb.NewAppenderFromConn(search.connection.conn, "", "matches")
		if err != nil {
			return err
		}
	}
	if err := search.appender.AppendRow(source, column); err != nil {
		return err
	}
	if source != search.lastRow {
		search.rowMatches = 0
	}
	search.rowMatches++
	search.maxRowMatches = max(search.maxRowMatches, search.rowMatches)
	search.lastRow, search.lastCol = source, column
	search.maxColumn = max(search.maxColumn, column)
	search.pending++
	if search.pending == mappedAppendRows {
		return search.finishBatch(ctx)
	}
	return nil
}

func (search *MappedSearch) finishBatch(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if search.appender == nil {
		return nil
	}
	err := search.appender.Close()
	search.appender = nil
	if err == nil {
		_, err = search.connection.conn.ExecContext(ctx, "COMMIT", nil)
	}
	search.pending = 0
	return err
}

// Finish excludes the already-published view prefix and preserves view/cell
// order. The caller owns the output log and validates identity before publishing.
func (search *MappedSearch) Finish(ctx context.Context, prefix int64, log *RowLog, progress func(int64) error) (resultErr error) {
	if search.closed || search.finished || search.failed != nil || prefix < 0 || prefix > search.rows || log == nil || log.width != 3 || progress == nil {
		return errors.New("invalid mapped search publication")
	}
	search.finished = true
	defer func() { search.failed = resultErr }()
	if err := search.finishBatch(ctx); err != nil {
		return err
	}
	// Separate spillable blocking operators. Returning an entire driver result
	// would bypass the native buffer budget even when the query itself spills.
	for _, statement := range []string{
		fmt.Sprintf("CREATE TABLE joined AS SELECT p.source, m.column_id, p.position FROM ordered.positions p JOIN matches m USING (source) WHERE p.position >= %d", prefix),
		"DROP TABLE matches",
		"CREATE TABLE ordered_matches AS SELECT * FROM joined ORDER BY position, column_id",
		"DROP TABLE joined",
	} {
		if _, err := search.connection.conn.ExecContext(ctx, statement, nil); err != nil {
			return err
		}
	}
	if search.maxColumn < 0 {
		return progress(search.rows)
	}
	pageRows := min(int64(262144), mappedResultRows/min(mappedResultRows, search.maxRowMatches))
	for start := prefix; start < search.rows; {
		if search.maxRowMatches > mappedResultRows {
			position, found, err := search.nextPosition(ctx, start)
			if err != nil {
				return err
			}
			if !found {
				return progress(search.rows)
			}
			start = position
		}
		end := start + min(pageRows, search.rows-start)
		for firstCol := int64(0); ; {
			lastCol := search.maxColumn
			if search.maxRowMatches > mappedResultRows {
				lastCol = firstCol + min(mappedResultRows-1, search.maxColumn-firstCol)
			}
			args := []driver.NamedValue{{Ordinal: 1, Value: start}, {Ordinal: 2, Value: end},
				{Ordinal: 3, Value: firstCol}, {Ordinal: 4, Value: lastCol}}
			if err := search.publishPage(ctx, log, args); err != nil {
				return err
			}
			if lastCol == search.maxColumn {
				break
			}
			firstCol = lastCol + 1
		}
		if err := progress(end); err != nil {
			return err
		}
		start = end
	}
	return ctx.Err()
}

func (search *MappedSearch) nextPosition(ctx context.Context, start int64) (_ int64, _ bool, resultErr error) {
	rows, err := search.connection.conn.QueryContext(ctx, "SELECT min(position) FROM ordered_matches WHERE position >= ?",
		[]driver.NamedValue{{Ordinal: 1, Value: start}})
	if err != nil {
		return 0, false, err
	}
	defer func() { resultErr = errors.Join(resultErr, rows.Close()) }()
	values := make([]driver.Value, 1)
	if err := rows.Next(values); err != nil {
		return 0, false, err
	}
	if values[0] == nil {
		return 0, false, nil
	}
	position, ok := values[0].(int64)
	if !ok || position < start || position >= search.rows {
		return 0, false, errors.New("invalid next match position")
	}
	return position, true, ctx.Err()
}

func (search *MappedSearch) publishPage(ctx context.Context, log *RowLog, args []driver.NamedValue) (resultErr error) {
	rows, err := search.connection.conn.QueryContext(ctx,
		"SELECT source, column_id, position FROM ordered_matches WHERE position >= ? AND position < ? AND column_id >= ? AND column_id <= ? ORDER BY position, column_id LIMIT 1048577", args)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, rows.Close()) }()
	values := make([]driver.Value, 3)
	previousRow, previousCol, count := int64(-1), int64(-1), 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := rows.Next(values); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			return err
		}
		source, column, position := values[0].(int64), values[1].(int64), values[2].(int64)
		count++
		if count > mappedResultRows || source < 0 || position < args[0].Value.(int64) || position >= args[1].Value.(int64) ||
			column < args[2].Value.(int64) || column > args[3].Value.(int64) || position < previousRow || (position == previousRow && column <= previousCol) {
			return errors.New("invalid or unbounded mapped search result")
		}
		if err := log.Append(ctx, source, column, position); err != nil {
			return err
		}
		previousRow, previousCol = position, column
	}
}

func (search *MappedSearch) Close() error {
	if search.closed {
		return search.closeErr
	}
	search.closed = true
	if search.appender != nil {
		search.closeErr = search.appender.Close()
		search.appender = nil
	}
	if search.connection != nil {
		search.closeErr = errors.Join(search.closeErr, search.connection.close())
	}
	search.closeErr = errors.Join(search.closeErr, os.RemoveAll(search.dir))
	return search.closeErr
}
