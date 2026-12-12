package queryview

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

// RowLog publishes fixed-width row/column identifiers without retaining a full
// result slice. One producer appends/flushes; readers use a published row count.
// The owner joins producer/readers before Close. CloseWriter may interrupt writes.
type RowLog struct {
	dir                  string
	writer, reader       *os.File
	buffer               *bufio.Writer
	width                int
	rows                 int64
	published            atomic.Int64
	writerClosed         atomic.Bool
	writeOnce, closeOnce sync.Once
	writeErr, closeErr   error
	readOnly             bool
	onClose              func()
}

func NewRowLog(root string, width int) (_ *RowLog, err error) {
	if width < 1 || width > 3 {
		return nil, errors.New("row log requires one to three identifiers")
	}
	dir, err := os.MkdirTemp(root, "opencsv-row-log-*")
	if err != nil {
		return nil, err
	}
	log := &RowLog{dir: dir, width: width}
	defer func() {
		if err != nil {
			_ = log.Close()
		}
	}()
	manifest, err := json.Marshal(struct{ Version, Width int }{1, width})
	if err != nil {
		return nil, err
	}
	if err = os.WriteFile(filepath.Join(dir, "owner.json"), manifest, 0600); err != nil {
		return nil, err
	}
	log.writer, err = os.OpenFile(filepath.Join(dir, "ids.bin"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	log.reader, err = os.Open(log.writer.Name())
	if err != nil {
		return nil, err
	}
	log.buffer = bufio.NewWriterSize(log.writer, 64<<10)
	return log, nil
}

// OpenRowLog opens an immutable persisted row log read-only without owning its directory.
func OpenRowLog(path string, width int, rows int64, onClose func()) (*RowLog, error) {
	if width < 1 || width > 3 || rows < 0 {
		return nil, errors.New("invalid persisted row log metadata")
	}
	reader, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := reader.Stat()
	if err != nil {
		_ = reader.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < rows*int64(width)*8 {
		_ = reader.Close()
		return nil, errors.New("truncated persisted row log")
	}
	log := &RowLog{
		reader:   reader,
		width:    width,
		rows:     rows,
		readOnly: true,
		onClose:  onClose,
	}
	log.published.Store(rows)
	log.writerClosed.Store(true)
	return log, nil
}

func (log *RowLog) SourcePath() string {
	if log == nil || log.reader == nil {
		return ""
	}
	return log.reader.Name()
}

func (log *RowLog) Append(ctx context.Context, values ...int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if log.writerClosed.Load() || len(values) != log.width {
		return errors.New("invalid or closed row log append")
	}
	var data [24]byte
	for i, value := range values {
		if value < 0 {
			return errors.New("negative result identifier")
		}
		binary.LittleEndian.PutUint64(data[i*8:], uint64(value))
	}
	if _, err := log.buffer.Write(data[:log.width*8]); err != nil {
		return err
	}
	log.rows++
	return nil
}

func (log *RowLog) Publish(ctx context.Context) (int64, error) {
	if err := ctx.Err(); err != nil {
		return log.published.Load(), err
	}
	if log.writerClosed.Load() {
		return log.published.Load(), errors.New("closed row log writer")
	}
	if err := log.buffer.Flush(); err != nil {
		return log.published.Load(), err
	}
	log.published.Store(log.rows)
	return log.rows, ctx.Err()
}

// Window returns interleaved identifiers, bounded by the caller's snapshot.
func (log *RowLog) Window(ctx context.Context, published, start int64, count int) ([]int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if published < 0 || published > log.published.Load() || start < 0 || count < 0 || count > MaxWindowRows {
		return nil, errors.New("invalid row log window")
	}
	if start >= published {
		return []int64{}, nil
	}
	count = int(min(int64(count), published-start))
	data := make([]byte, count*log.width*8)
	if _, err := log.reader.ReadAt(data, start*int64(log.width*8)); err != nil {
		return nil, err
	}
	values := make([]int64, count*log.width)
	for i := range values {
		values[i] = int64(binary.LittleEndian.Uint64(data[i*8:]))
	}
	return values, ctx.Err()
}

func (log *RowLog) CloseWriter() error {
	log.writeOnce.Do(func() {
		log.writerClosed.Store(true)
		if log.writer != nil {
			log.writeErr = log.writer.Close()
		}
	})
	return log.writeErr
}

func (log *RowLog) Close() error {
	log.closeOnce.Do(func() {
		log.closeErr = log.CloseWriter()
		if log.reader != nil {
			log.closeErr = errors.Join(log.closeErr, log.reader.Close())
		}
		if !log.readOnly {
			log.closeErr = errors.Join(log.closeErr, os.RemoveAll(log.dir))
		}
		if log.onClose != nil {
			onClose := log.onClose
			log.onClose = nil
			onClose()
		}
	})
	return log.closeErr
}
