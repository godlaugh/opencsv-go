//go:build xlsxnativebench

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

	"github.com/opencsv/opencsv/experiments/xlsxnative"
)

// NativeExperimentWorkbook is available only to the explicitly tagged prototype.
// Metadata, formatting and paged dictionary semantics intentionally remain shared
// with the Go implementation; native code replaces sheet/dictionary XML decoding.
type NativeExperimentWorkbook struct {
	*StreamWorkbook
	PeakBridgeBytes uint64
	DecodedCells    int64
}

func OpenNativeExperiment(ctx context.Context, source io.ReaderAt, size int64, cacheRoot string) (*NativeExperimentWorkbook, error) {
	return openNativeExperiment(ctx, source, size, cacheRoot, nil)
}

func openNativeExperiment(ctx context.Context, source io.ReaderAt, size int64, cacheRoot string, wrap func(string, *os.File) io.Writer) (_ *NativeExperimentWorkbook, err error) {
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
	book := &NativeExperimentWorkbook{StreamWorkbook: &StreamWorkbook{parts: make(map[string]*zip.File, len(reader.File))}}
	defer func() {
		if err != nil {
			_ = book.Close()
		}
	}()
	// Keep the unapproved decoder out of the production constructor's call graph.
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
		book.shared, book.PeakBridgeBytes, err = buildNativeSharedStrings(ctx, part, cacheRoot, wrap)
		if err != nil {
			return nil, err
		}
	}
	return book, nil
}

func (book *NativeExperimentWorkbook) WalkSheet(ctx context.Context, options DecodeOptions, visit func(StreamRow) error) error {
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
	decoder, err := xlsxnative.New(ctx, reader, false)
	if err != nil {
		return err
	}
	defer decoder.Close()
	defer func() { book.PeakBridgeBytes = max(book.PeakBridgeBytes, decoder.BufferBytes()) }()
	styles := regionalNumberFormats(book.styles, selected.NumberFormatRegion)
	checkAmbiguous := hasAmbiguousNumberFormats(styles)
	var row StreamRow
	inRow, nextRow, widthHint := false, 0, 0
	emit := func(consumed int64) error {
		widthHint = min(len(row.Values), 256)
		if len(row.Values) == 0 {
			row.Values = nil
		}
		// libxml2 may read ahead. This is progress, not a seekable row offset.
		row.ProcessedBytes = consumed
		inRow = false
		return visit(row)
	}
	for {
		record, err := decoder.Next()
		if errors.Is(err, io.EOF) {
			if inRow {
				return errors.New("incomplete XLSX row")
			}
			return nil
		}
		if err != nil {
			return err
		}
		switch record.Kind {
		case xlsxnative.RowStart:
			if inRow {
				return errors.New("nested XLSX row")
			}
			start := xml.StartElement{Attr: []xml.Attr{{Name: xml.Name{Local: "r"}, Value: record.Reference}}}
			index := rowIndexFromStart(start, nextRow)
			if index < nextRow || index >= 1048576 {
				return errors.New("invalid XLSX row order or coordinate")
			}
			row, inRow, nextRow = StreamRow{Index: index}, true, index+1
			if widthHint > 0 {
				row.Values = make([]string, 0, widthHint)
			}
			if record.Empty {
				if err := emit(record.Consumed); err != nil {
					if errors.Is(err, ErrStopRows) {
						return nil
					}
					return err
				}
			}
		case xlsxnative.Cell:
			if !inRow {
				return errors.New("XLSX cell outside row")
			}
			attrs := [3]xml.Attr{{Name: xml.Name{Local: "r"}, Value: record.Reference}, {Name: xml.Name{Local: "t"}, Value: record.Type}}
			start := xml.StartElement{Attr: attrs[:2]}
			style := -1
			if record.HasStyle {
				attrs[2] = xml.Attr{Name: xml.Name{Local: "s"}, Value: record.Style}
				start.Attr = attrs[:]
				style, _ = strconv.Atoi(record.Style)
			}
			column := columnIndexFromStart(start, len(row.Values))
			if column < len(row.Values) || column >= 16384 {
				return errors.New("invalid XLSX column order or coordinate")
			}
			missing := missingFormulaResult(record.HasFormula, record.HasValue, record.Type, record.Raw)
			var value string
			if missing {
				row.MissingFormulaCache = append(row.MissingFormulaCache, column)
			} else if record.Type == "s" {
				index, err := strconv.ParseInt(strings.TrimSpace(record.Raw), 10, 64)
				if err != nil || book.shared == nil {
					return errors.New("invalid XLSX shared-string reference")
				}
				value, err = book.shared.get(index)
				if err != nil {
					return err
				}
			} else {
				value = cellValue(record.Type, record.Raw, record.Inline, nil, styles, style, book.date1904)
			}
			row.Values = setCell(row.Values, column, value)
			if checkAmbiguous && ambiguousFormatCell(start, value, styles) {
				row.AmbiguousNumberFormats++
			}
			book.DecodedCells++
		case xlsxnative.RowEnd:
			if !inRow {
				return errors.New("XLSX row end without row")
			}
			if err := emit(record.Consumed); err != nil {
				if errors.Is(err, ErrStopRows) {
					return nil
				}
				return err
			}
		default:
			return errors.New("unexpected native worksheet record")
		}
	}
}

func buildNativeSharedStrings(ctx context.Context, part *zip.File, root string, wrap func(string, *os.File) io.Writer) (_ *sharedStringStore, peak uint64, err error) {
	dir, err := os.MkdirTemp(root, "opencsv-native-strings-*")
	if err != nil {
		return nil, 0, cacheStorageError(err)
	}
	store := &sharedStringStore{dir: dir, cache: make(map[int64]*list.Element), lru: list.New()}
	defer func() {
		if err != nil {
			_ = store.close()
		}
	}()
	store.data, err = os.OpenFile(filepath.Join(dir, "strings.bin"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, 0, cacheStorageError(err)
	}
	store.offsets, err = os.OpenFile(filepath.Join(dir, "offsets.bin"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, 0, cacheStorageError(err)
	}
	reader, err := part.Open()
	if err != nil {
		return nil, 0, err
	}
	defer reader.Close()
	decoder, err := xlsxnative.New(ctx, reader, true)
	if err != nil {
		return nil, 0, err
	}
	defer decoder.Close()
	var dataWriter, offsetWriter io.Writer = store.data, store.offsets
	if wrap != nil {
		dataWriter = wrap("shared-data", store.data)
		offsetWriter = wrap("shared-offsets", store.offsets)
	}
	data, offsets := bufio.NewWriterSize(dataWriter, 256<<10), bufio.NewWriterSize(offsetWriter, 256<<10)
	var encoded [16]byte
	for {
		record, err := decoder.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, err
		}
		if record.Kind != xlsxnative.Shared {
			return nil, 0, errors.New("unexpected native shared string record")
		}
		binary.LittleEndian.PutUint64(encoded[:8], uint64(store.bytes))
		binary.LittleEndian.PutUint64(encoded[8:], uint64(len(record.Inline)))
		if _, err = offsets.Write(encoded[:]); err != nil {
			return nil, 0, cacheStorageError(err)
		}
		if _, err = data.WriteString(record.Inline); err != nil {
			return nil, 0, cacheStorageError(err)
		}
		store.count++
		store.bytes += int64(len(record.Inline))
	}
	if err = data.Flush(); err != nil {
		return nil, 0, cacheStorageError(err)
	}
	if err = offsets.Flush(); err != nil {
		return nil, 0, cacheStorageError(err)
	}
	store.dataPages = newSharedPageReader(store.data, store.bytes)
	store.offsetPages = newSharedPageReader(store.offsets, store.count*16)
	return store, decoder.BufferBytes(), nil
}
