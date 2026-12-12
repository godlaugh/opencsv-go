package queryview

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
	"strings"

	duckdb "github.com/duckdb/duckdb-go/v2"
)

const NativeMemoryLimitBytes = 128 << 20
const nativeAppendBatchBytes = 2 << 20

type EngineInfo struct {
	Name             string `json:"name"`
	Version          string `json:"version"`
	MemoryLimitBytes int64  `json:"memoryLimitBytes"`
	Threads          int    `json:"threads"`
	RecoveryEngine   string `json:"recoveryEngine,omitempty"`
}

// Store owns disposable native sort storage. Append/Seal/Close have one owner;
// sealed Window calls may run concurrently. The owner joins readers before Close.
type Store struct {
	dir          string
	connector    *duckdb.Connector
	conn         *duckdb.Conn
	appender     *duckdb.Appender
	view         *os.File
	values       []driver.Value
	keys         int
	rows         int64
	pendingBytes int
	version      string
	searchMap    string
	inTx         bool
	sealed       bool
	closed       bool
	failed       error
	wrapView     func(*os.File) io.Writer
	observeClose func(bool)
	recovered    bool
	metrics      *nativeStorageCollector
	profile      *nativeStorageProfile
	readOnly     bool
	onClose      func()
}

func New(ctx context.Context, root string, keys int) (_ *Store, err error) {
	return newStore(ctx, root, keys, nil)
}

// NewWithNativeStorageMetrics enables bounded, opt-in spill lifetime accounting.
// Ordinary stores do not enable profiling or allow a measurement output path.
func NewWithNativeStorageMetrics(ctx context.Context, root string, keys int) (*Store, error) {
	return new(NativeStorageTracker).NewStore(ctx, root, keys)
}

func newStore(ctx context.Context, root string, keys int, metrics *nativeStorageCollector) (_ *Store, err error) {
	if keys < 1 || keys > 64 {
		return nil, errors.New("sort requires 1 to 64 keys")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if root == "" {
		root = os.TempDir()
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "opencsv-native-view-*")
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, keys: keys, values: make([]driver.Value, keys+2), metrics: metrics}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	options := url.Values{
		"memory_limit": {fmt.Sprintf("%dB", NativeMemoryLimitBytes)}, "threads": {"1"},
		"autoload_known_extensions":    {"false"},
		"autoinstall_known_extensions": {"false"}, "preserve_insertion_order": {"false"},
	}
	// The catalog is disposable; table buffers spill to the owned directory.
	// Keep filesystem names out of database URIs ('?' and '#' are valid path bytes).
	s.connector, err = duckdb.NewConnector("?"+options.Encode(), nil)
	if err != nil {
		return nil, err
	}
	raw, err := s.connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	s.conn = raw.(*duckdb.Conn)
	literal := func(value string) string { return "'" + strings.ReplaceAll(value, "'", "''") + "'" }
	s.profile = metrics.open(dir)
	if s.profile != nil {
		if _, err = s.conn.ExecContext(ctx, "SET allowed_paths = ["+literal(s.profile.path)+"]", nil); err != nil {
			return nil, err
		}
	}
	for _, statement := range []string{
		"SET temp_directory = " + literal(filepath.Join(dir, "spill")),
		"SET enable_external_access = false",
	} {
		if _, err = s.conn.ExecContext(ctx, statement, nil); err != nil {
			return nil, err
		}
	}
	if err = s.profile.configure(ctx, s.conn); err != nil {
		return nil, err
	}
	metadata, err := s.conn.QueryContext(ctx, "SELECT version(), current_setting('temp_directory')", nil)
	if err != nil {
		return nil, err
	}
	values := make([]driver.Value, 2)
	err = metadata.Next(values)
	err = errors.Join(err, metadata.Close())
	if err != nil {
		return nil, err
	}
	s.version, _ = values[0].(string)
	spill, ok := values[1].(string)
	if !ok {
		return nil, errors.New("native spill directory is unavailable")
	}
	relative, err := filepath.Rel(dir, spill)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return nil, errors.New("native spill directory is outside owned scratch")
	}
	columns := []string{"ordinal BIGINT NOT NULL", "source BIGINT NOT NULL"}
	for key := range keys {
		columns = append(columns, fmt.Sprintf("k%d BLOB NOT NULL", key))
	}
	if _, err = s.conn.ExecContext(ctx, "CREATE TABLE keys ("+strings.Join(columns, ",")+")", nil); err != nil {
		return nil, err
	}
	if err = s.beginBatch(ctx); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) Info() EngineInfo {
	info := EngineInfo{Name: "duckdb", Version: s.version, MemoryLimitBytes: NativeMemoryLimitBytes, Threads: 1}
	if s.recovered {
		info.RecoveryEngine = "sqlite"
	}
	return info
}

func (s *Store) Append(ctx context.Context, source int64, keys ...[]byte) error {
	if s.closed || s.sealed || s.failed != nil {
		return errors.New("sort store is not writable")
	}
	if source < 0 || len(keys) != s.keys {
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
	s.values[0], s.values[1] = s.rows, source
	for key, value := range keys {
		s.values[key+2] = value
	}
	err := s.appender.AppendRow(s.values...)
	clear(s.values)
	if err != nil {
		s.failed = err
		return err
	}
	s.rows++
	s.pendingBytes += 16
	for _, key := range keys {
		s.pendingBytes += len(key)
	}
	if s.pendingBytes >= nativeAppendBatchBytes {
		if err := s.finishBatch(ctx); err != nil {
			s.failed = err
			return err
		}
		if err := s.beginBatch(ctx); err != nil {
			s.failed = err
			return err
		}
	}
	return nil
}

func (s *Store) beginBatch(ctx context.Context) error {
	if _, err := s.conn.ExecContext(ctx, "BEGIN TRANSACTION", nil); err != nil {
		return err
	}
	s.inTx = true
	var err error
	s.appender, err = duckdb.NewAppenderFromConn(s.conn, "", "keys")
	return err
}

// Bound uncommitted appender data as well as the engine's buffer-manager budget.
func (s *Store) finishBatch(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	err := s.appender.Close()
	s.appender = nil
	if err != nil {
		return err
	}
	// COMMIT consumes the transaction even when spilling prevents the commit.
	// The disposable connection still closes if cancellation prevents execution.
	s.inTx = false
	if _, err := s.conn.ExecContext(ctx, "COMMIT", nil); err != nil {
		return err
	}
	s.pendingBytes = 0
	return nil
}

// Seal publishes only a complete, flushed row map. Any failure poisons the build.
func (s *Store) Seal(ctx context.Context) error {
	if s.closed || s.sealed || s.failed != nil {
		return errors.New("sort store cannot be sealed")
	}
	err := s.finishBatch(ctx)
	if err == nil {
		err = s.seal(ctx)
		var native *duckdb.Error
		// The pinned engine also classifies its disk quota as OOM; never bypass it.
		if err != nil && ctx.Err() == nil && s.conn != nil && errors.As(err, &native) &&
			native.Type == duckdb.ErrorTypeOutOfMemory && !strings.Contains(native.Msg, "max_temp_directory_size") {
			if recoveryErr := s.recoverMemorySort(ctx); recoveryErr != nil {
				err = errors.Join(err, fmt.Errorf("disk sort recovery: %w", recoveryErr))
			} else {
				err = nil
			}
		}
	}
	if err != nil {
		s.failed = err
		return err
	}
	s.sealed = true
	return nil
}

func (s *Store) seal(ctx context.Context) (err error) {
	if err := ctx.Err(); err != nil {
		return err
	}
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
	var output io.Writer = s.view
	if s.wrapView != nil {
		output = s.wrapView(s.view)
	}
	writer := bufio.NewWriterSize(output, 256<<10)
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
			return errors.New("native sort returned a non-integer source ID")
		}
		binary.LittleEndian.PutUint64(encoded[:], uint64(row))
		if _, err := writer.Write(encoded[:]); err != nil {
			return err
		}
		written++
	}
	if written != s.rows {
		return errors.New("incomplete sort mapping")
	}
	if err := writer.Flush(); err != nil {
		return err
	}
	err = rows.Close()
	rows = nil
	if err = errors.Join(err, ctx.Err()); err != nil {
		return err
	}
	// Immutable views only need the row map, not retained key tables or buffers.
	return errors.Join(s.closeNative(), ctx.Err())
}

func (s *Store) Window(start int64, count int) ([]int64, error) {
	if s.closed || !s.sealed || s.failed != nil {
		return nil, errors.New("sort view is not ready")
	}
	if start < 0 || count < 0 || count > MaxWindowRows {
		return nil, errors.New("invalid sort window")
	}
	if start >= s.rows {
		return []int64{}, nil
	}
	count = int(min(int64(count), s.rows-start))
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

func (s *Store) Rows() int64 { return s.rows }

// OpenSealedStore opens a persisted sealed sort row map read-only without owning its directory.
func OpenSealedStore(rowsPath, searchMapPath string, keys int, rows int64, version string, recovered bool, onClose func()) (*Store, error) {
	if keys < 1 || keys > 64 || rows < 0 {
		return nil, errors.New("invalid persisted sort store metadata")
	}
	view, err := os.Open(rowsPath)
	if err != nil {
		return nil, err
	}
	info, err := view.Stat()
	if err != nil {
		_ = view.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < rows*8 {
		_ = view.Close()
		return nil, errors.New("truncated persisted sort row map")
	}
	if searchMapPath != "" {
		mapInfo, err := os.Stat(searchMapPath)
		if err != nil || !mapInfo.Mode().IsRegular() {
			searchMapPath = ""
		}
	}
	return &Store{
		view:      view,
		keys:      keys,
		rows:      rows,
		version:   version,
		searchMap: searchMapPath,
		sealed:    true,
		recovered: recovered,
		readOnly:  true,
		onClose:   onClose,
	}, nil
}

func (s *Store) SourcePaths() (string, string) {
	if s == nil || s.closed || !s.sealed || s.view == nil {
		return "", ""
	}
	return s.view.Name(), s.searchMap
}

func (s *Store) DiskBytes() (int64, error) {
	if s.readOnly {
		var size int64
		if s.view != nil {
			if info, err := s.view.Stat(); err == nil {
				size += info.Size()
			}
		}
		if s.searchMap != "" {
			if info, err := os.Stat(s.searchMap); err == nil {
				size += info.Size()
			}
		}
		return size, nil
	}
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

func (s *Store) Close() error {
	if s.closed {
		return nil
	}
	if s.observeClose != nil {
		s.observeClose(false)
		defer s.observeClose(true)
	}
	s.closed = true
	err := s.closeNative()
	if s.view != nil {
		err = errors.Join(err, s.view.Close())
	}
	if !s.readOnly {
		err = errors.Join(err, os.RemoveAll(s.dir))
	}
	if s.onClose != nil {
		onClose := s.onClose
		s.onClose = nil
		onClose()
	}
	return err
}

func (s *Store) closeNative() error {
	var err error
	if s.appender != nil {
		err = errors.Join(err, s.appender.Close())
		s.appender = nil
	}
	if s.inTx {
		_, rollbackErr := s.conn.ExecContext(context.Background(), "ROLLBACK", nil)
		err = errors.Join(err, rollbackErr)
		s.inTx = false
	}
	var nativeErr error
	var finishMetrics func(error)
	if s.conn != nil {
		finishMetrics = s.profile.prepareClose(s.conn)
		nativeErr = s.conn.Close()
		s.conn = nil
	}
	if s.connector != nil {
		nativeErr = errors.Join(nativeErr, s.connector.Close())
		s.connector = nil
	}
	if finishMetrics != nil {
		finishMetrics(nativeErr)
	}
	return errors.Join(err, nativeErr)
}
