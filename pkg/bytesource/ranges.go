package bytesource

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
)

const (
	BlockBytes       int64 = 4 << 20
	maxPending             = 32
	bitmapPageBytes        = 4096
	bitmapCachePages       = 16
)

var ErrClosed = errors.New("file source is closed")
var ErrAvailable = errors.New("source range is already available")
var ErrStorage = errors.New("source cache storage failed")

type cacheWriterAt struct{ target io.WriterAt }

func (writer cacheWriterAt) WriteAt(data []byte, offset int64) (int, error) {
	n, err := writer.target.WriteAt(data, offset)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	if err != nil {
		err = fmt.Errorf("%w: %w", ErrStorage, err)
	}
	return n, err
}

type Request struct {
	Block  int64 `json:"block"`
	Offset int64 `json:"offset"`
	Length int64 `json:"length"`
}

type Status struct {
	ID       string `json:"id"`
	Size     int64  `json:"size"`
	Received int64  `json:"received"`
	Sealed   bool   `json:"sealed"`
}

// Ranges stages immutable browser File ranges. Missing bytes block readers;
// sparse-file holes are never visible as data. Close cancels and joins all leases.
type Ranges struct {
	id, dir      string
	size, blocks int64
	data, bitmap *os.File
	dataWriter   io.WriterAt
	bitmapWriter io.WriterAt
	ctx          context.Context
	cancel       context.CancelFunc
	mu           sync.Mutex
	changed      chan struct{}
	pending      map[int64]bool
	writing      map[int64]bool
	received     int64
	pages        map[int64]*list.Element
	lru          list.List
	closing      bool
	failure      error
	running      sync.WaitGroup
	closeOnce    sync.Once
	closeErr     error
	done         chan struct{}
}

type bitmapPage struct {
	number int64
	data   []byte
}

// Construction-only operations let tests exercise cleanup after partial setup.
type rangeCacheIO struct {
	mkdirTemp func(string, string) (string, error)
	openFile  func(string, int, os.FileMode) (*os.File, error)
	truncate  func(*os.File, int64) error
	writeFile func(string, []byte, os.FileMode) error
}

func systemRangeCacheIO() rangeCacheIO {
	return rangeCacheIO{os.MkdirTemp, os.OpenFile, (*os.File).Truncate, os.WriteFile}
}

func NewRanges(root string, size int64) (*Ranges, error) {
	return newRanges(root, size, systemRangeCacheIO())
}

func newRanges(root string, size int64, files rangeCacheIO) (_ *Ranges, err error) {
	if size < 0 {
		return nil, errors.New("negative source size")
	}
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return nil, err
	}
	dir, err := files.mkdirTemp(root, "opencsv-source-*")
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrStorage, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	source := &Ranges{id: hex.EncodeToString(token[:]), dir: dir, size: size, blocks: size / BlockBytes, ctx: ctx, cancel: cancel,
		changed: make(chan struct{}), pending: make(map[int64]bool), writing: make(map[int64]bool), pages: make(map[int64]*list.Element), done: make(chan struct{})}
	if size%BlockBytes != 0 {
		source.blocks++
	}
	defer func() {
		if err != nil {
			_ = source.Close()
		}
	}()
	for _, target := range []struct {
		name   string
		length int64
		file   **os.File
	}{{"data", size, &source.data}, {"available", source.blocks, &source.bitmap}} {
		*target.file, err = files.openFile(filepath.Join(dir, target.name), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrStorage, err)
		}
		if err = files.truncate(*target.file, target.length); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrStorage, err)
		}
	}
	source.dataWriter, source.bitmapWriter = source.data, source.bitmap
	manifest, err := json.Marshal(struct {
		Version int    `json:"version"`
		ID      string `json:"id"`
		Size    int64  `json:"size"`
	}{1, source.id, size})
	if err != nil {
		return nil, err
	}
	if err = files.writeFile(filepath.Join(dir, "owner.json"), manifest, 0600); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrStorage, err)
	}
	return source, nil
}

func (source *Ranges) ID() string            { return source.id }
func (source *Ranges) Size() int64           { return source.size }
func (source *Ranges) Done() <-chan struct{} { return source.done }

func (source *Ranges) Status() Status {
	source.mu.Lock()
	defer source.mu.Unlock()
	return Status{ID: source.id, Size: source.size, Received: source.received, Sealed: source.received == source.size}
}

func (source *Ranges) wakeLocked() { close(source.changed); source.changed = make(chan struct{}) }

// Retry preserves immutable published blocks and joins writes from the failed
// upload before making missing ranges requestable again.
func (source *Ranges) Retry(ctx context.Context) error {
	for {
		source.mu.Lock()
		if source.closing {
			source.mu.Unlock()
			return ErrClosed
		}
		if err := ctx.Err(); err != nil {
			source.mu.Unlock()
			return err
		}
		if len(source.writing) == 0 {
			source.failure = nil
			source.wakeLocked()
			source.mu.Unlock()
			return nil
		}
		changed := source.changed
		source.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		}
	}
}

func (source *Ranges) pageLocked(block int64) (*bitmapPage, error) {
	number := block / bitmapPageBytes
	if entry := source.pages[number]; entry != nil {
		source.lru.MoveToFront(entry)
		return entry.Value.(*bitmapPage), nil
	}
	data := make([]byte, min(int64(bitmapPageBytes), source.blocks-number*bitmapPageBytes))
	if _, err := source.bitmap.ReadAt(data, number*bitmapPageBytes); err != nil {
		return nil, err
	}
	if source.lru.Len() == bitmapCachePages {
		last := source.lru.Back()
		delete(source.pages, last.Value.(*bitmapPage).number)
		source.lru.Remove(last)
	}
	page := &bitmapPage{number: number, data: data}
	source.pages[number] = source.lru.PushFront(page)
	return page, nil
}

func (source *Ranges) availableLocked(block int64) (bool, error) {
	page, err := source.pageLocked(block)
	if err != nil {
		return false, err
	}
	return page.data[block%bitmapPageBytes] == 1, nil
}

func (source *Ranges) request(block int64) Request {
	return Request{Block: block, Offset: block * BlockBytes, Length: min(BlockBytes, source.size-block*BlockBytes)}
}

// RequestBlock admits one bounded proactive upload. Ordinary file sources remain
// demand driven; query-options uploads use this before their sealed-only decode.
func (source *Ranges) RequestBlock(block int64) error {
	source.mu.Lock()
	defer source.mu.Unlock()
	if source.closing {
		return ErrClosed
	}
	if block < 0 || block >= source.blocks {
		return errors.New("invalid source block")
	}
	if available, err := source.availableLocked(block); err != nil || available {
		return err
	}
	if !source.pending[block] && len(source.pending) >= maxPending {
		return errors.New("source request slots unavailable")
	}
	source.pending[block] = true
	source.wakeLocked()
	return nil
}

// Next returns bounded demand, including outstanding ranges for retry after a
// lost HTTP response. A client keeps at most one Next loop per immutable File.
func (source *Ranges) Next(ctx context.Context) ([]Request, error) {
	for {
		source.mu.Lock()
		if source.closing {
			source.mu.Unlock()
			return nil, ErrClosed
		}
		if source.failure != nil {
			err := source.failure
			source.mu.Unlock()
			return nil, err
		}
		requests := make([]Request, 0, min(4, len(source.pending)))
		for block := range source.pending {
			if !source.writing[block] {
				requests = append(requests, source.request(block))
			}
		}
		sort.Slice(requests, func(i, j int) bool { return requests[i].Block < requests[j].Block })
		if len(requests) > 4 {
			requests = requests[:4]
		}
		changed := source.changed
		sealed := source.received == source.size
		source.mu.Unlock()
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(requests) != 0 || sealed {
			return requests, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-source.ctx.Done():
			return nil, ErrClosed
		case <-changed:
		}
	}
}

func (source *Ranges) Write(ctx context.Context, block int64, body io.ReadCloser) (err error) {
	var once sync.Once
	closeBody := func() { once.Do(func() { _ = body.Close() }) }
	defer closeBody()
	source.mu.Lock()
	if source.closing {
		source.mu.Unlock()
		return ErrClosed
	}
	if block < 0 || block >= source.blocks {
		source.mu.Unlock()
		return errors.New("invalid source block")
	}
	if source.failure != nil {
		err := source.failure
		source.mu.Unlock()
		return err
	}
	available, err := source.availableLocked(block)
	if err != nil || available {
		source.mu.Unlock()
		if err != nil {
			return err
		}
		return ErrAvailable
	}
	if !source.pending[block] || source.writing[block] {
		source.mu.Unlock()
		return errors.New("source block is not pending or is already being written")
	}
	source.writing[block] = true
	source.running.Add(1)
	source.mu.Unlock()
	defer source.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(source.ctx, cancel)
	stopBody := context.AfterFunc(ctx, closeBody)
	defer func() { stop(); cancel(); stopBody(); closeBody() }()
	request := source.request(block)
	defer func() {
		source.mu.Lock()
		defer source.mu.Unlock()
		delete(source.writing, block)
		if err == nil && !source.closing && ctx.Err() == nil {
			page, pageErr := source.pageLocked(block)
			if pageErr == nil {
				_, pageErr = (cacheWriterAt{source.bitmapWriter}).WriteAt([]byte{1}, block)
			}
			if pageErr == nil {
				page.data[block%bitmapPageBytes] = 1
				delete(source.pending, block)
				source.received += request.Length
			}
			err = pageErr
		}
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		if source.closing {
			err = ErrClosed
		}
		if source.failure == nil && errors.Is(err, ErrStorage) {
			source.failure = err
		}
		source.wakeLocked()
	}()
	buffer := make([]byte, 64<<10)
	n, err := io.CopyBuffer(io.NewOffsetWriter(cacheWriterAt{source.dataWriter}, request.Offset), io.LimitReader(body, request.Length), buffer)
	if err != nil {
		return err
	}
	// Copy counts, not declared Content-Length, determine whether a block is complete.
	if n != request.Length {
		return io.ErrUnexpectedEOF
	}
	return source.checkBodyEnd(ctx, body)
}

func (source *Ranges) checkBodyEnd(ctx context.Context, body io.Reader) error {
	var extra [1]byte
	n, err := io.ReadFull(body, extra[:])
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if n != 0 {
		return errors.New("source block exceeds requested length")
	}
	if err != io.EOF {
		if err != nil {
			return err
		}
		return io.ErrNoProgress
	}
	return nil
}

type Reader struct {
	source *Ranges
	ctx    context.Context
	cancel context.CancelFunc
	stop   func() bool
	once   sync.Once
	mu     sync.Mutex
	closed bool
	reads  sync.WaitGroup
}

func (source *Ranges) Open(ctx context.Context) (*Reader, error) {
	source.mu.Lock()
	defer source.mu.Unlock()
	if source.closing {
		return nil, ErrClosed
	}
	ctx, cancel := context.WithCancel(ctx)
	reader := &Reader{source: source, ctx: ctx, cancel: cancel}
	reader.stop = context.AfterFunc(source.ctx, cancel)
	source.running.Add(1)
	return reader, nil
}

func (reader *Reader) Close() error {
	reader.once.Do(func() {
		reader.mu.Lock()
		reader.closed = true
		reader.stop()
		reader.cancel()
		reader.mu.Unlock()
		reader.reads.Wait()
		reader.source.running.Done()
	})
	return nil
}

func (reader *Reader) ReadAt(data []byte, offset int64) (n int, err error) {
	reader.mu.Lock()
	if reader.closed {
		reader.mu.Unlock()
		return 0, ErrClosed
	}
	reader.reads.Add(1)
	reader.mu.Unlock()
	defer reader.reads.Done()
	if offset < 0 {
		return 0, errors.New("negative source offset")
	}
	if len(data) == 0 {
		return 0, nil
	}
	source := reader.source
	for n < len(data) {
		if err := reader.ctx.Err(); err != nil {
			return n, err
		}
		if offset >= source.size {
			return n, io.EOF
		}
		block := offset / BlockBytes
		if err := reader.waitBlock(block); err != nil {
			return n, err
		}
		length := int(min(int64(len(data)-n), min(source.size-offset, BlockBytes-offset%BlockBytes)))
		read, err := source.data.ReadAt(data[n:n+length], offset)
		n += read
		offset += int64(read)
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

func (reader *Reader) waitBlock(block int64) error {
	source := reader.source
	for {
		source.mu.Lock()
		if source.closing {
			source.mu.Unlock()
			return ErrClosed
		}
		available, err := source.availableLocked(block)
		if err != nil || available {
			source.mu.Unlock()
			return err
		}
		if source.failure != nil {
			err := source.failure
			source.mu.Unlock()
			return err
		}
		if !source.pending[block] && len(source.pending) < maxPending {
			source.pending[block] = true
			source.wakeLocked()
		}
		changed := source.changed
		source.mu.Unlock()
		select {
		case <-reader.ctx.Done():
			return reader.ctx.Err()
		case <-changed:
		}
	}
}

func (source *Ranges) Close() error {
	source.closeOnce.Do(func() {
		source.mu.Lock()
		source.closing = true
		source.cancel()
		source.wakeLocked()
		source.mu.Unlock()
		source.running.Wait()
		var dataErr, bitmapErr error
		if source.data != nil {
			dataErr = source.data.Close()
		}
		if source.bitmap != nil {
			bitmapErr = source.bitmap.Close()
		}
		source.closeErr = errors.Join(dataErr, bitmapErr, os.RemoveAll(source.dir))
		close(source.done)
	})
	return source.closeErr
}
