package main

import (
	"bufio"
	"context"
	"database/sql/driver"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	duckdb "github.com/duckdb/duckdb-go/v2"
	"github.com/opencsv/opencsv/pkg/queryview"
)

// experimentStore is a single-owner, disposable projected-key experiment.
// It is deliberately not exposed to the production document manager.
type experimentStore struct {
	dir       string
	connector *duckdb.Connector
	conn      *duckdb.Conn
	tx        driver.Tx
	appender  *duckdb.Appender
	view      *os.File
	keys      int
	count     int64
	version   string
	monitor   *scratchSampler
	scratch   scratchMetrics
	sealed    bool
	closed    bool
}

func newStore(ctx context.Context, root string, keys int, memory string, threads int) (store *experimentStore, err error) {
	if keys < 1 || keys > 64 || threads < 1 {
		return nil, fmt.Errorf("invalid experiment key/thread count")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "opencsv-duckdb-*")
	if err != nil {
		return nil, err
	}
	s := &experimentStore{dir: dir, keys: keys}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	options := url.Values{
		"memory_limit": {memory}, "threads": {strconv.Itoa(threads)},
		"enable_external_access": {"false"}, "autoload_known_extensions": {"false"},
		"autoinstall_known_extensions": {"false"}, "preserve_insertion_order": {"false"},
	}
	s.connector, err = duckdb.NewConnector(filepath.Join(dir, "keys.duckdb")+"?"+options.Encode(), nil)
	if err != nil {
		return nil, err
	}
	raw, err := s.connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	s.conn = raw.(*duckdb.Conn)
	versionRows, err := s.conn.QueryContext(ctx, "SELECT version(), current_setting('temp_directory')", nil)
	if err != nil {
		return nil, err
	}
	version := make([]driver.Value, 2)
	err = versionRows.Next(version)
	err = errors.Join(err, versionRows.Close())
	if err != nil {
		return nil, err
	}
	s.version, _ = version[0].(string)
	spill, ok := version[1].(string)
	if !ok {
		return nil, fmt.Errorf("missing native spill directory")
	}
	relative, err := filepath.Rel(dir, spill)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return nil, fmt.Errorf("native spill directory is outside owned scratch: %q", spill)
	}
	s.monitor = startScratchSampler(dir, spill)
	columns := []string{"ordinal BIGINT", "source BIGINT"}
	for key := range keys {
		columns = append(columns, fmt.Sprintf("k%d BLOB", key))
	}
	if _, err = s.conn.ExecContext(ctx, "CREATE TABLE keys ("+strings.Join(columns, ",")+")", nil); err != nil {
		return nil, err
	}
	s.tx, err = s.conn.BeginTx(ctx, driver.TxOptions{})
	if err != nil {
		return nil, err
	}
	s.appender, err = duckdb.NewAppenderFromConn(s.conn, "", "keys")
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (s *experimentStore) Append(ctx context.Context, source int64, keys ...[]byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.closed || s.sealed || s.appender == nil || len(keys) != s.keys {
		return fmt.Errorf("invalid append state or key count")
	}
	values := make([]driver.Value, 2+len(keys))
	values[0], values[1] = s.count, source
	for key, value := range keys {
		values[key+2] = value
	}
	if err := s.appender.AppendRow(values...); err != nil {
		return err
	}
	s.count++
	return nil
}

func (s *experimentStore) Seal(ctx context.Context) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.closed || s.sealed || s.appender == nil {
		return fmt.Errorf("invalid seal state")
	}
	err = s.appender.Close()
	s.appender = nil
	if err != nil {
		return err
	}
	if err := s.tx.Commit(); err != nil {
		return err
	}
	s.tx = nil
	order := make([]string, s.keys)
	for key := range s.keys {
		order[key] = fmt.Sprintf("k%d", key)
	}
	order = append(order, "ordinal")
	rows, err := s.conn.QueryContext(ctx, "SELECT source FROM keys ORDER BY "+strings.Join(order, ","), nil)
	if err != nil {
		return err
	}
	defer func() {
		if rows != nil {
			err = errors.Join(err, rows.Close())
		}
	}()
	s.view, err = os.OpenFile(filepath.Join(s.dir, "rows.bin"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	writer := bufio.NewWriterSize(s.view, 256<<10)
	values := make([]driver.Value, 1)
	var encoded [8]byte
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := rows.Next(values); err != nil {
			if err == io.EOF {
				break
			}
			return err
		}
		row, ok := values[0].(int64)
		if !ok {
			return fmt.Errorf("unexpected source ID type: %T", values[0])
		}
		binary.LittleEndian.PutUint64(encoded[:], uint64(row))
		if _, err := writer.Write(encoded[:]); err != nil {
			return err
		}
		written++
	}
	if written != s.count {
		return fmt.Errorf("incomplete view: %d of %d rows", written, s.count)
	}
	if err := writer.Flush(); err != nil {
		return err
	}
	err = rows.Close()
	rows = nil
	if err != nil {
		return err
	}
	s.sealed = true
	return nil
}

func (s *experimentStore) Window(start int64, count int) ([]int64, error) {
	if s.closed || !s.sealed || start < 0 || count < 0 || count > queryview.MaxWindowRows {
		return nil, fmt.Errorf("unavailable or unbounded window")
	}
	if start >= s.count {
		return []int64{}, nil
	}
	count = min(count, int(s.count-start))
	data := make([]byte, count*8)
	if _, err := s.view.ReadAt(data, start*8); err != nil {
		return nil, err
	}
	rows := make([]int64, count)
	for index := range rows {
		rows[index] = int64(binary.LittleEndian.Uint64(data[index*8:]))
	}
	return rows, nil
}

func (s *experimentStore) DiskBytes() (int64, error) {
	var size int64
	err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		info, err := entry.Info()
		if err == nil {
			size += info.Size()
		}
		return err
	})
	return size, err
}

func (s *experimentStore) Close() error {
	if s.closed {
		return nil
	}
	s.closed = true
	var err error
	if s.appender != nil {
		err = errors.Join(err, s.appender.Close())
	}
	if s.tx != nil {
		err = errors.Join(err, s.tx.Rollback())
	}
	if s.view != nil {
		err = errors.Join(err, s.view.Close())
	}
	if s.conn != nil {
		err = errors.Join(err, s.conn.Close())
	}
	if s.connector != nil {
		err = errors.Join(err, s.connector.Close())
	}
	if s.monitor != nil {
		var sampleErr error
		s.scratch, sampleErr = s.monitor.Stop()
		err = errors.Join(err, sampleErr)
	}
	return errors.Join(err, os.RemoveAll(s.dir))
}
