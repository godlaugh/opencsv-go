package xlsx

import (
	"archive/zip"
	"bufio"
	"compress/flate"
	"container/list"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const maxWorkbookMetadata = 8 << 20
const maxSharedStringBytes = 1 << 20
const sharedStringCacheBytes = 4 << 20
const sharedValueCacheBytes = sharedStringCacheBytes - 2*sharedPageCacheBytes

// StreamWorkbook borrows its ReaderAt. Close releases only its private shared-string cache.
// One caller owns decoding and Close; it must join decoding before closing.
type StreamWorkbook struct {
	Sheets   []WorksheetInfo
	parts    map[string]*zip.File
	shared   *sharedStringStore
	styles   []cellStyle
	date1904 bool
	closed   bool
}

type StreamRow struct {
	Index                  int
	Values                 []string
	MissingFormulaCache    []int
	AmbiguousNumberFormats int64
	ProcessedBytes         int64
}

type SharedStringStats struct {
	Count       int64 `json:"count"`
	DiskBytes   int64 `json:"diskBytes"`
	CachedBytes int   `json:"cachedBytes"`
}

var ErrStopRows = errors.New("stop worksheet iteration")
var ErrCacheStorage = errors.New("XLSX cache storage failed")

// RequiresStreaming inspects the ZIP directory without inflating parts. The
// legacy editable path is allowed only when both ZIP and expanded input fit.
func RequiresStreaming(source io.ReaderAt, size, budget int64) (bool, error) {
	if size < 0 || budget < 0 {
		return false, errors.New("invalid XLSX size budget")
	}
	if size > budget {
		return true, nil
	}
	archive, err := zip.NewReader(source, size)
	if err != nil {
		return false, err
	}
	remaining := uint64(budget)
	for _, part := range archive.File {
		if part.UncompressedSize64 > remaining {
			return true, nil
		}
		remaining -= part.UncompressedSize64
	}
	return false, nil
}

func (book *StreamWorkbook) SheetBytes(options DecodeOptions) (int64, error) {
	selected, err := book.SelectSheet(options)
	if err != nil {
		return 0, err
	}
	part := book.parts[selected.Path]
	if part == nil || part.UncompressedSize64 > uint64(1<<63-1) {
		return 0, errors.New("invalid worksheet size")
	}
	return int64(part.UncompressedSize64), nil
}

func OpenStream(ctx context.Context, source io.ReaderAt, size int64, cacheRoot string) (*StreamWorkbook, error) {
	return openStream(ctx, source, size, cacheRoot, nil)
}

func openStream(ctx context.Context, source io.ReaderAt, size int64, cacheRoot string, wrap func(string, *os.File) io.Writer) (_ *StreamWorkbook, err error) {
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	reader, err := zip.NewReader(source, size)
	if err != nil {
		return nil, err
	}
	reader.RegisterDecompressor(zip.Deflate, func(input io.Reader) io.ReadCloser {
		return flate.NewReader(bufio.NewReaderSize(input, 256<<10))
	})
	book := &StreamWorkbook{parts: make(map[string]*zip.File, len(reader.File))}
	defer func() {
		if err != nil {
			_ = book.Close()
		}
	}()
	for _, part := range reader.File {
		if _, exists := book.parts[part.Name]; exists {
			return nil, fmt.Errorf("duplicate XLSX part %q", part.Name)
		}
		book.parts[part.Name] = part
	}
	metadata := make(map[string][]byte)
	for _, name := range []string{"xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml"} {
		if part := book.parts[name]; part != nil {
			metadata[name], err = readStreamMetadata(ctx, part)
			if err != nil {
				return nil, err
			}
		}
	}
	if book.parts["xl/worksheets/sheet1.xml"] != nil {
		metadata["xl/worksheets/sheet1.xml"] = nil
	}
	book.Sheets, err = workbookSheets(metadata)
	if err != nil {
		return nil, err
	}
	book.styles, err = parseStyles(metadata["xl/styles.xml"])
	if err != nil {
		return nil, err
	}
	book.date1904, err = workbookDate1904(metadata["xl/workbook.xml"])
	if err != nil {
		return nil, err
	}
	if part := book.parts["xl/sharedStrings.xml"]; part != nil {
		book.shared, err = buildSharedStrings(ctx, part, cacheRoot, wrap)
		if err != nil {
			return nil, err
		}
	}
	return book, nil
}

func readStreamMetadata(ctx context.Context, part *zip.File) ([]byte, error) {
	if part.UncompressedSize64 > maxWorkbookMetadata {
		return nil, fmt.Errorf("XLSX metadata part %s exceeds its decode budget", part.Name)
	}
	reader, err := part.Open()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(contextInput{ctx, reader}, maxWorkbookMetadata+1))
	if len(data) > maxWorkbookMetadata {
		return nil, fmt.Errorf("XLSX metadata part %s exceeds its decode budget", part.Name)
	}
	return data, err
}

type contextInput struct {
	ctx    context.Context
	reader io.Reader
}

func (input contextInput) Read(p []byte) (int, error) {
	if err := input.ctx.Err(); err != nil {
		return 0, err
	}
	return input.reader.Read(p)
}

func (book *StreamWorkbook) SelectSheet(options DecodeOptions) (WorksheetInfo, error) {
	if book.closed {
		return WorksheetInfo{}, errors.New("workbook is closed")
	}
	region, err := ParseNumberFormatRegion(options.NumberFormatRegion)
	if err != nil {
		return WorksheetInfo{}, err
	}
	selected, err := selectWorksheet(book.Sheets, options)
	selected.NumberFormatRegion = region
	return selected, err
}

// WalkSheet emits stored worksheet rows with their actual zero-based coordinates.
// Missing sparse rows are not allocated; callers retain the coordinate gaps.
func (book *StreamWorkbook) WalkSheet(ctx context.Context, options DecodeOptions, visit func(StreamRow) error) error {
	selected, err := book.SelectSheet(options)
	if err != nil {
		return err
	}
	part := book.parts[selected.Path]
	if part == nil {
		return fmt.Errorf("worksheet %q not found", selected.Path)
	}
	reader, err := part.Open()
	if err != nil {
		return err
	}
	defer reader.Close()
	decoder := xml.NewDecoder(contextInput{ctx, reader})
	var row StreamRow
	styles := regionalNumberFormats(book.styles, selected.NumberFormatRegion)
	checkAmbiguous := hasAmbiguousNumberFormats(styles)
	inRow, nextRow := false, 0
	widthHint := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		switch value := token.(type) {
		case xml.StartElement:
			switch value.Name.Local {
			case "row":
				if inRow {
					return errors.New("nested XLSX row")
				}
				index := rowIndexFromStart(value, nextRow)
				if index < nextRow || index >= 1048576 {
					return errors.New("invalid XLSX row order or coordinate")
				}
				row, inRow, nextRow = StreamRow{Index: index}, true, index+1
				if widthHint > 0 {
					row.Values = make([]string, 0, widthHint)
				}
			case "c":
				if !inRow {
					return errors.New("XLSX cell outside row")
				}
				column := columnIndexFromStart(value, len(row.Values))
				if column < len(row.Values) || column >= 16384 {
					return errors.New("invalid XLSX column order or coordinate")
				}
				text, missing, err := book.readCell(decoder, value, styles)
				if err != nil {
					return err
				}
				row.Values = setCell(row.Values, column, text)
				if missing {
					row.MissingFormulaCache = append(row.MissingFormulaCache, column)
				}
				if checkAmbiguous && ambiguousFormatCell(value, text, styles) {
					row.AmbiguousNumberFormats++
				}
			}
		case xml.EndElement:
			if value.Name.Local == "row" {
				// Each emitted row owns its values. A bounded hint avoids repeated
				// growth without retaining a sparse row's maximum column width.
				widthHint = min(len(row.Values), 256)
				if len(row.Values) == 0 {
					row.Values = nil
				}
				row.ProcessedBytes = decoder.InputOffset()
				if err := visit(row); err != nil {
					if errors.Is(err, ErrStopRows) {
						return nil
					}
					return err
				}
				inRow = false
			}
		}
	}
}

func (book *StreamWorkbook) readCell(decoder *xml.Decoder, start xml.StartElement, styles []cellStyle) (string, bool, error) {
	typeName, style := "", -1
	for _, attr := range start.Attr {
		if attr.Name.Local == "t" {
			typeName = attr.Value
		}
		if attr.Name.Local == "s" {
			style, _ = strconv.Atoi(attr.Value)
		}
	}
	var raw, inline strings.Builder
	inValue, inText, hasValue, hasFormula, phonetic := false, false, false, false, false
	for {
		token, err := decoder.Token()
		if err != nil {
			return "", false, err
		}
		switch value := token.(type) {
		case xml.StartElement:
			switch value.Name.Local {
			case "v":
				inValue, hasValue = true, true
			case "t":
				inText = !phonetic
			case "f":
				hasFormula = true
			case "rPh":
				phonetic = true
			}
		case xml.CharData:
			if inValue {
				raw.Write(value)
			}
			if inText {
				inline.Write(value)
			}
			if raw.Len()+inline.Len() > maxSharedStringBytes {
				return "", false, errors.New("XLSX cell exceeds decode budget")
			}
		case xml.EndElement:
			switch value.Name.Local {
			case "v":
				inValue = false
			case "t":
				inText = false
			case "rPh":
				phonetic = false
			case "c":
				if missingFormulaResult(hasFormula, hasValue, typeName, raw.String()) {
					return "", true, nil
				}
				if typeName == "s" {
					index, err := strconv.ParseInt(strings.TrimSpace(raw.String()), 10, 64)
					if err != nil || book.shared == nil {
						return "", false, errors.New("invalid XLSX shared-string reference")
					}
					text, err := book.shared.get(index)
					return text, false, err
				}
				return cellValue(typeName, raw.String(), inline.String(), nil, styles, style, book.date1904), false, nil
			}
		}
	}
}

func (book *StreamWorkbook) SharedStrings() SharedStringStats {
	if book.shared == nil {
		return SharedStringStats{}
	}
	return SharedStringStats{book.shared.count, book.shared.bytes + book.shared.count*16,
		book.shared.cachedBytes + book.shared.dataPages.cachedBytes + book.shared.offsetPages.cachedBytes}
}

func (book *StreamWorkbook) Close() error {
	book.closed = true
	if book.shared == nil {
		return nil
	}
	err := book.shared.close()
	book.shared = nil
	return err
}

type sharedCacheEntry struct {
	index int64
	value string
}
type sharedStringStore struct {
	dir                    string
	data, offsets          *os.File
	dataPages, offsetPages *sharedPageReader
	count, bytes           int64
	cache                  map[int64]*list.Element
	lru                    *list.List
	cachedBytes            int
}

func cacheStorageError(err error) error {
	if err == nil || errors.Is(err, ErrCacheStorage) {
		return err
	}
	return fmt.Errorf("%w: %w", ErrCacheStorage, err)
}

func buildSharedStrings(ctx context.Context, part *zip.File, root string, wrap func(string, *os.File) io.Writer) (_ *sharedStringStore, err error) {
	dir, err := os.MkdirTemp(root, "opencsv-strings-*")
	if err != nil {
		return nil, cacheStorageError(err)
	}
	store := &sharedStringStore{dir: dir, cache: make(map[int64]*list.Element), lru: list.New()}
	defer func() {
		if err != nil {
			_ = store.close()
		}
	}()
	store.data, err = os.OpenFile(filepath.Join(dir, "strings.bin"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, cacheStorageError(err)
	}
	store.offsets, err = os.OpenFile(filepath.Join(dir, "offsets.bin"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, cacheStorageError(err)
	}
	reader, err := part.Open()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	var dataWriter, offsetWriter io.Writer = store.data, store.offsets
	if wrap != nil {
		dataWriter = wrap("shared-data", store.data)
		offsetWriter = wrap("shared-offsets", store.offsets)
	}
	data := bufio.NewWriterSize(dataWriter, 256<<10)
	offsets := bufio.NewWriterSize(offsetWriter, 256<<10)
	decoder := xml.NewDecoder(contextInput{ctx, reader})
	var builder strings.Builder
	var encoded [16]byte
	inString, inText, phonetic := false, false, false
	for {
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		token, tokenErr := decoder.Token()
		if errors.Is(tokenErr, io.EOF) {
			break
		}
		if tokenErr != nil {
			return nil, tokenErr
		}
		switch value := token.(type) {
		case xml.StartElement:
			switch value.Name.Local {
			case "si":
				inString = true
				builder.Reset()
			case "rPh":
				phonetic = true
			case "t":
				inText = inString && !phonetic
			}
		case xml.CharData:
			if inText {
				if builder.Len()+len(value) > maxSharedStringBytes {
					return nil, errors.New("XLSX shared string exceeds decode budget")
				}
				builder.Write(value)
			}
		case xml.EndElement:
			switch value.Name.Local {
			case "t":
				inText = false
			case "rPh":
				phonetic = false
			case "si":
				inString = false
				binary.LittleEndian.PutUint64(encoded[:8], uint64(store.bytes))
				binary.LittleEndian.PutUint64(encoded[8:], uint64(builder.Len()))
				if _, err = offsets.Write(encoded[:]); err != nil {
					return nil, cacheStorageError(err)
				}
				if _, err = data.WriteString(builder.String()); err != nil {
					return nil, cacheStorageError(err)
				}
				store.count++
				store.bytes += int64(builder.Len())
			}
		}
	}
	if err = data.Flush(); err != nil {
		return nil, cacheStorageError(err)
	}
	if err = offsets.Flush(); err != nil {
		return nil, cacheStorageError(err)
	}
	store.dataPages = newSharedPageReader(store.data, store.bytes)
	store.offsetPages = newSharedPageReader(store.offsets, store.count*16)
	return store, nil
}

func (store *sharedStringStore) get(index int64) (string, error) {
	if index < 0 || index >= store.count {
		return "", errors.New("XLSX shared-string index out of range")
	}
	if element := store.cache[index]; element != nil {
		store.lru.MoveToFront(element)
		return element.Value.(*sharedCacheEntry).value, nil
	}
	var encoded [16]byte
	if err := store.offsetPages.readAt(encoded[:], index*16); err != nil {
		return "", err
	}
	offset, size := binary.LittleEndian.Uint64(encoded[:8]), binary.LittleEndian.Uint64(encoded[8:])
	if size > maxSharedStringBytes || offset > uint64(store.bytes) || size > uint64(store.bytes)-offset {
		return "", errors.New("invalid shared-string cache entry")
	}
	value := make([]byte, int(size))
	if err := store.dataPages.readAt(value, int64(offset)); err != nil {
		return "", err
	}
	text := string(value)
	// Reuse a full-cache slot so high-cardinality sheets do not allocate an LRU
	// node and entry for every shared-string cell.
	if oldest := store.lru.Back(); oldest != nil && (store.lru.Len() >= 1024 || store.cachedBytes+len(text) > sharedValueCacheBytes) {
		entry := oldest.Value.(*sharedCacheEntry)
		if store.cachedBytes-len(entry.value)+len(text) <= sharedValueCacheBytes {
			delete(store.cache, entry.index)
			store.cachedBytes += len(text) - len(entry.value)
			*entry = sharedCacheEntry{index, text}
			store.lru.MoveToFront(oldest)
			store.cache[index] = oldest
			return text, nil
		}
	}
	for store.cachedBytes+len(text) > sharedValueCacheBytes || store.lru.Len() >= 1024 {
		oldest := store.lru.Back()
		if oldest == nil {
			break
		}
		entry := oldest.Value.(*sharedCacheEntry)
		delete(store.cache, entry.index)
		store.cachedBytes -= len(entry.value)
		store.lru.Remove(oldest)
	}
	store.cache[index] = store.lru.PushFront(&sharedCacheEntry{index, text})
	store.cachedBytes += len(text)
	return text, nil
}

func (store *sharedStringStore) close() error {
	var errs []error
	if store.data != nil {
		errs = append(errs, store.data.Close())
		store.data = nil
	}
	if store.offsets != nil {
		errs = append(errs, store.offsets.Close())
		store.offsets = nil
	}
	errs = append(errs, os.RemoveAll(store.dir))
	return errors.Join(errs...)
}
