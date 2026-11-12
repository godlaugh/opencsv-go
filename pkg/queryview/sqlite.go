package queryview

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

const CacheKiB = 8192
const MaxWindowRows = 4096
const insertBatchRows = 128

// SQLiteStore provides the feasibility baseline and bounded native OOM recovery.
type SQLiteStore struct {
	dir          string
	db           *sql.DB
	tx           *sql.Tx
	insert       *sql.Stmt
	bulk         *sql.Stmt
	pending      []any
	pendingBytes int
	view         *os.File
	keys         int
	rows         int64
	sealed       bool
	closed       bool
	failed       error
	wrapView     func(*os.File) io.Writer
}

func NewSQLite(ctx context.Context, root string, keys int) (*SQLiteStore, error) {
	if keys < 1 || keys > 64 {
		return nil, errors.New("sort requires 1 to 64 keys")
	}
	dir, err := os.MkdirTemp(root, "opencsv-view-*")
	if err != nil {
		return nil, err
	}
	store := &SQLiteStore{dir: dir, keys: keys}
	defer func() {
		if err != nil {
			_ = store.Close()
		}
	}()
	store.db, err = sql.Open("sqlite", filepath.Join(dir, "keys.sqlite"))
	if err != nil {
		return nil, err
	}
	store.db.SetMaxOpenConns(1)
	// This database is disposable scratch, not a user document or durable transaction log.
	for _, statement := range []string{"PRAGMA journal_mode=OFF", "PRAGMA synchronous=OFF", "PRAGMA temp_store=FILE", "PRAGMA mmap_size=0", fmt.Sprintf("PRAGMA cache_size=-%d", CacheKiB)} {
		if _, err = store.db.ExecContext(ctx, statement); err != nil {
			return nil, err
		}
	}
	columns := []string{"ordinal INTEGER PRIMARY KEY", "source INTEGER NOT NULL"}
	placeholders := []string{"?", "?"}
	for index := 0; index < keys; index++ {
		columns = append(columns, fmt.Sprintf("k%d BLOB NOT NULL", index))
		placeholders = append(placeholders, "?")
	}
	if _, err = store.db.ExecContext(ctx, "CREATE TABLE keys ("+strings.Join(columns, ",")+")"); err != nil {
		return nil, err
	}
	store.tx, err = store.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	store.insert, err = store.tx.PrepareContext(ctx, "INSERT INTO keys VALUES ("+strings.Join(placeholders, ",")+")")
	if err != nil {
		return nil, err
	}
	groups := make([]string, insertBatchRows)
	for index := range groups {
		groups[index] = "(" + strings.Join(placeholders, ",") + ")"
	}
	store.bulk, err = store.tx.PrepareContext(ctx, "INSERT INTO keys VALUES "+strings.Join(groups, ","))
	if err != nil {
		return nil, err
	}
	return store, nil
}

func (store *SQLiteStore) Append(ctx context.Context, sourceRow int64, keys ...[]byte) error {
	return store.appendOrdinal(ctx, store.rows, sourceRow, keys...)
}

func (store *SQLiteStore) appendOrdinal(ctx context.Context, ordinal, sourceRow int64, keys ...[]byte) error {
	if store.closed || store.sealed || store.failed != nil {
		return errors.New("sort store is not writable")
	}
	if len(keys) != store.keys || sourceRow < 0 || ordinal < 0 {
		return errors.New("invalid sort row")
	}
	for _, key := range keys {
		if key == nil {
			return errors.New("nil sort key")
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	store.pending = append(store.pending, ordinal, sourceRow)
	for _, key := range keys {
		store.pending = append(store.pending, bytes.Clone(key))
		store.pendingBytes += len(key)
	}
	store.rows++
	if len(store.pending)/(store.keys+2) == insertBatchRows || store.pendingBytes >= 2<<20 {
		return store.flush(ctx)
	}
	return nil
}

func (store *SQLiteStore) flush(ctx context.Context) error {
	if len(store.pending) == 0 {
		return nil
	}
	width := store.keys + 2
	var err error
	if len(store.pending)/width == insertBatchRows {
		_, err = store.bulk.ExecContext(ctx, store.pending...)
	} else {
		for start := 0; start < len(store.pending) && err == nil; start += width {
			_, err = store.insert.ExecContext(ctx, store.pending[start:start+width]...)
		}
	}
	if err != nil {
		store.failed = err
		return err
	}
	clear(store.pending)
	store.pending = store.pending[:0]
	store.pendingBytes = 0
	return nil
}

// Seal builds a complete, paged row-ID mapping. A failed build is never readable.
func (store *SQLiteStore) Seal(ctx context.Context) error {
	if store.closed || store.sealed || store.failed != nil {
		return errors.New("sort store cannot be sealed")
	}
	if err := store.seal(ctx); err != nil {
		store.failed = err
		return err
	}
	store.sealed = true
	return nil
}

func (store *SQLiteStore) seal(ctx context.Context) error {
	if err := store.flush(ctx); err != nil {
		return err
	}
	if err := store.bulk.Close(); err != nil {
		return err
	}
	store.bulk = nil
	if err := store.insert.Close(); err != nil {
		return err
	}
	store.insert = nil
	if err := store.tx.Commit(); err != nil {
		return err
	}
	store.tx = nil
	keys := make([]string, 0, store.keys+1)
	for index := 0; index < store.keys; index++ {
		keys = append(keys, fmt.Sprintf("k%d", index))
	}
	keys = append(keys, "ordinal")
	order := strings.Join(keys, ",")
	if _, err := store.db.ExecContext(ctx, "CREATE INDEX ordered ON keys ("+order+",source)"); err != nil {
		return err
	}
	rows, err := store.db.QueryContext(ctx, "SELECT source FROM keys ORDER BY "+order)
	if err != nil {
		return err
	}
	defer rows.Close()
	store.view, err = os.OpenFile(filepath.Join(store.dir, "rows.bin"), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	var output io.Writer = store.view
	if store.wrapView != nil {
		output = store.wrapView(store.view)
	}
	writer := bufio.NewWriterSize(output, 256<<10)
	var raw [8]byte
	var count int64
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return err
		}
		var source int64
		if err := rows.Scan(&source); err != nil {
			return err
		}
		binary.LittleEndian.PutUint64(raw[:], uint64(source))
		if _, err := writer.Write(raw[:]); err != nil {
			return err
		}
		count++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if count != store.rows {
		return errors.New("incomplete sort mapping")
	}
	return writer.Flush()
}

func (store *SQLiteStore) Window(start int64, count int) ([]int64, error) {
	if store.closed || !store.sealed || store.failed != nil {
		return nil, errors.New("sort view is not ready")
	}
	if start < 0 || count < 0 || count > MaxWindowRows {
		return nil, errors.New("invalid sort window")
	}
	if start >= store.rows {
		return []int64{}, nil
	}
	count = int(min(int64(count), store.rows-start))
	raw := make([]byte, count*8)
	if _, err := store.view.ReadAt(raw, start*8); err != nil {
		return nil, err
	}
	result := make([]int64, count)
	for index := range result {
		result[index] = int64(binary.LittleEndian.Uint64(raw[index*8:]))
	}
	return result, nil
}

func (store *SQLiteStore) Rows() int64 { return store.rows }

func (store *SQLiteStore) DiskBytes() (int64, error) {
	entries, err := os.ReadDir(store.dir)
	if err != nil {
		return 0, err
	}
	var total int64
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			return 0, err
		}
		total += info.Size()
	}
	return total, nil
}

func (store *SQLiteStore) Close() error {
	if store.closed {
		return nil
	}
	store.closed = true
	var errs []error
	if store.bulk != nil {
		errs = append(errs, store.bulk.Close())
	}
	if store.insert != nil {
		errs = append(errs, store.insert.Close())
	}
	if store.tx != nil {
		err := store.tx.Rollback()
		if !errors.Is(err, sql.ErrTxDone) {
			errs = append(errs, err)
		}
	}
	if store.view != nil {
		errs = append(errs, store.view.Close())
	}
	if store.db != nil {
		errs = append(errs, store.db.Close())
	}
	errs = append(errs, os.RemoveAll(store.dir))
	return errors.Join(errs...)
}
