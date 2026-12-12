package csvcore

import (
	"bufio"
	"container/list"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

const (
	offsetPageBytes  = indexBlockRows * 8
	OffsetCacheBytes = 4 << 20
)

var ErrIndexStorage = errors.New("row storage failed")

// PagedOffsets has one append/flush owner and concurrent prefix readers. The
// owner must join those users before Close; CloseWriter may interrupt a write.
type PagedOffsets struct {
	dir                    string
	writer, reader         *os.File
	buffer                 *bufio.Writer
	rows                   int64
	published              atomic.Int64
	writerClosed           atomic.Bool
	writerOnce             sync.Once
	writerError            error
	mu                     sync.Mutex
	pages                  map[int64]*list.Element
	lru                    list.List
	cacheBytes, cacheLimit int
	closed                 bool
	closeError             error
	readOnly               bool
	onClose                func()
}

type offsetPage struct {
	number int64
	data   []byte
}

func NewPagedOffsets(root string) (*PagedOffsets, error) {
	return newPagedOffsets(root, OffsetCacheBytes)
}

func newPagedOffsets(root string, cacheBytes int) (*PagedOffsets, error) {
	if cacheBytes < offsetPageBytes {
		return nil, fmt.Errorf("%w: cache must hold at least one page", ErrIndexStorage)
	}
	dir, err := os.MkdirTemp(root, "opencsv-offsets-*")
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	writer, err := os.OpenFile(filepath.Join(dir, "offsets.bin"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	reader, err := os.Open(writer.Name())
	if err != nil {
		_ = writer.Close()
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	return &PagedOffsets{dir: dir, writer: writer, reader: reader,
		buffer: bufio.NewWriterSize(writer, offsetPageBytes), pages: make(map[int64]*list.Element), cacheLimit: cacheBytes}, nil
}

// OpenPagedOffsets opens an immutable offset file read-only without owning its directory.
func OpenPagedOffsets(path string, rows int64, onClose func()) (*PagedOffsets, error) {
	if rows < 0 {
		return nil, fmt.Errorf("%w: negative row count", ErrIndexStorage)
	}
	reader, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	info, err := reader.Stat()
	if err != nil {
		_ = reader.Close()
		return nil, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	if !info.Mode().IsRegular() || info.Size() < rows*8 {
		_ = reader.Close()
		return nil, fmt.Errorf("%w: truncated offset file", ErrIndexStorage)
	}
	store := &PagedOffsets{
		reader:     reader,
		rows:       rows,
		pages:      make(map[int64]*list.Element),
		cacheLimit: OffsetCacheBytes,
		readOnly:   true,
		onClose:    onClose,
	}
	store.published.Store(rows)
	store.writerClosed.Store(true)
	return store, nil
}

func NewPagedProgressiveIndex(sizeBytes, processedBytes, indexedBytes int64, rows int, complete bool, offsets *PagedOffsets) ProgressiveIndex {
	var offsetBytes int64
	if offsets != nil {
		offsetBytes = int64(rows) * 8
	}
	return ProgressiveIndex{
		SizeBytes:      sizeBytes,
		ProcessedBytes: processedBytes,
		IndexedBytes:   indexedBytes,
		Rows:           rows,
		Complete:       complete,
		OffsetBytes:    offsetBytes,
		offsets:        offsets,
		publishedRows:  rows,
		publishedBytes: indexedBytes,
	}
}

func (store *PagedOffsets) SourcePath() string {
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.closed || store.reader == nil {
		return ""
	}
	return store.reader.Name()
}

func (store *PagedOffsets) append(offset int64) error {
	if offset < 0 || store.writerClosed.Load() {
		return fmt.Errorf("%w: invalid offset or closed writer", ErrIndexStorage)
	}
	if store.buffer.Available() < 8 {
		if err := store.buffer.Flush(); err != nil {
			return fmt.Errorf("%w: %w", ErrIndexStorage, err)
		}
	}
	data := binary.LittleEndian.AppendUint64(store.buffer.AvailableBuffer(), uint64(offset))
	if _, err := store.buffer.Write(data); err != nil {
		return fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	store.rows++
	return nil
}

func (store *PagedOffsets) flush() error {
	if store.writerClosed.Load() {
		return fmt.Errorf("%w: writer closed", ErrIndexStorage)
	}
	if err := store.buffer.Flush(); err != nil {
		return fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	store.published.Store(store.rows)
	return nil
}

func (store *PagedOffsets) offset(row, prefix int64) (int64, error) {
	if row < 0 || row >= prefix || prefix > store.published.Load() {
		return 0, fmt.Errorf("%w: unpublished row offset", ErrIndexStorage)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.closed {
		return 0, fmt.Errorf("%w: closed index", ErrIndexStorage)
	}
	number, slot := row/indexBlockRows, int(row%indexBlockRows)*8
	element := store.pages[number]
	if element != nil && slot+8 <= len(element.Value.(*offsetPage).data) {
		store.lru.MoveToFront(element)
		return int64(binary.LittleEndian.Uint64(element.Value.(*offsetPage).data[slot:])), nil
	}
	// Read only this snapshot's published prefix, never the concurrently written tail.
	length := int(min(int64(indexBlockRows), prefix-number*indexBlockRows)) * 8
	if element != nil {
		store.removePage(element)
	}
	for store.cacheBytes+offsetPageBytes > store.cacheLimit {
		store.removePage(store.lru.Back())
	}
	data := make([]byte, length, offsetPageBytes)
	if _, err := store.reader.ReadAt(data, number*offsetPageBytes); err != nil {
		return 0, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	element = store.lru.PushFront(&offsetPage{number: number, data: data})
	store.pages[number] = element
	store.cacheBytes += cap(data)
	return int64(binary.LittleEndian.Uint64(data[slot:])), nil
}

func (store *PagedOffsets) removePage(element *list.Element) {
	page := element.Value.(*offsetPage)
	store.cacheBytes -= cap(page.data)
	delete(store.pages, page.number)
	store.lru.Remove(element)
}

// CachedBytes excludes the fixed 64 KiB write buffer and bounded LRU metadata.
func (store *PagedOffsets) CachedBytes() int {
	store.mu.Lock()
	defer store.mu.Unlock()
	return store.cacheBytes
}

func (store *PagedOffsets) DiskBytes() (int64, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	info, err := store.reader.Stat()
	if err != nil {
		return 0, fmt.Errorf("%w: %w", ErrIndexStorage, err)
	}
	return info.Size(), nil
}

// CloseWriter discards unpublished buffered offsets; published prefixes remain
// readable through the separate descriptor, including after cancellation.
func (store *PagedOffsets) CloseWriter() error {
	store.writerOnce.Do(func() {
		store.writerClosed.Store(true)
		if store.writer != nil {
			store.writerError = store.writer.Close()
		}
	})
	return store.writerError
}

func (store *PagedOffsets) Close() error {
	writerErr := store.CloseWriter()
	store.mu.Lock()
	if store.closed {
		err := store.closeError
		store.mu.Unlock()
		return err
	}
	store.closed = true
	store.pages = nil
	store.lru.Init()
	store.cacheBytes = 0
	if store.readOnly {
		store.closeError = errors.Join(writerErr, store.reader.Close())
	} else {
		store.closeError = errors.Join(writerErr, store.reader.Close(), os.RemoveAll(store.dir))
	}
	err := store.closeError
	onClose := store.onClose
	store.onClose = nil
	store.mu.Unlock()
	if onClose != nil {
		onClose()
	}
	return err
}
