package main

import (
	"archive/zip"
	"bufio"
	"compress/flate"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/opencsv/opencsv/pkg/xlsx"
)

const xsRows = 250000
const xsColumns = 24
const xsStrings = 2000000

func sharedValue(index int) string {
	value := uint64(index+1) * 0x9e3779b97f4a7c15
	value = (value ^ (value >> 30)) * 0xbf58476d1ce4e5b9
	return fmt.Sprintf("shared-%07d-%016x", index, value)
}

func generateXS(ctx context.Context, path string) (_ map[string]any, err error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(path)
		}
		_ = file.Close()
	}()
	digest := sha256.New()
	archive := zip.NewWriter(io.MultiWriter(file, digest))
	archive.RegisterCompressor(zip.Deflate, func(writer io.Writer) (io.WriteCloser, error) { return flate.NewWriter(writer, flate.BestSpeed) })
	entries := []struct{ name, body string }{
		{"[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`},
		{"_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`},
		{"xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="SharedStrings" sheetId="1" r:id="rId1"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`},
	}
	for _, entry := range entries {
		writer, err := archive.Create(entry.name)
		if err != nil {
			return nil, err
		}
		if _, err = io.WriteString(writer, entry.body); err != nil {
			return nil, err
		}
	}
	shared, err := archive.Create("xl/sharedStrings.xml")
	if err != nil {
		return nil, err
	}
	buffer := bufio.NewWriterSize(shared, 256<<10)
	_, _ = fmt.Fprintf(buffer, `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" uniqueCount="%d">`, xsStrings)
	var valueBytes int64
	for index := 0; index < xsStrings; index++ {
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		value := sharedValue(index)
		valueBytes += int64(len(value))
		_, _ = fmt.Fprintf(buffer, "<si><t>%s</t></si>", value)
	}
	_, _ = buffer.WriteString("</sst>")
	if err = buffer.Flush(); err != nil {
		return nil, err
	}
	sheet, err := archive.Create("xl/worksheets/sheet1.xml")
	if err != nil {
		return nil, err
	}
	buffer = bufio.NewWriterSize(sheet, 256<<10)
	_, _ = buffer.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`)
	for row := 0; row <= xsRows; row++ {
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		_, _ = fmt.Fprintf(buffer, `<row r="%d">`, row+1)
		for column := 0; column < xsColumns; column++ {
			ref := fmt.Sprintf("%c%d", 'A'+column, row+1)
			if row == 0 {
				_, _ = fmt.Fprintf(buffer, `<c r="%s" t="inlineStr"><is><t>field_%02d</t></is></c>`, ref, column)
			} else if column == 0 {
				_, _ = fmt.Fprintf(buffer, `<c r="%s"><v>%d</v></c>`, ref, row)
			} else if column%4 == 2 {
				_, _ = fmt.Fprintf(buffer, `<c r="%s" t="inlineStr"><is><t>2026-05-%02d</t></is></c>`, ref, (row-1)%28+1)
			} else {
				index := (row*37 + column*7919) % xsStrings
				if column == 1 {
					index = xsStrings - row
				}
				_, _ = fmt.Fprintf(buffer, `<c r="%s" t="s"><v>%d</v></c>`, ref, index)
			}
		}
		_, _ = buffer.WriteString("</row>")
	}
	_, _ = buffer.WriteString("</sheetData></worksheet>")
	if err = buffer.Flush(); err != nil {
		return nil, err
	}
	if err = archive.Close(); err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	return map[string]any{"fixture": "XS", "generatorVersion": 1, "rows": xsRows, "columns": xsColumns, "sharedStrings": xsStrings, "sharedStringValueBytes": valueBytes, "sourceBytes": info.Size(), "sourceSHA256": fmt.Sprintf("%x", digest.Sum(nil)), "source": path}, nil
}

func previewXS(ctx context.Context, path, root string, limit int) (map[string]any, error) {
	if limit < 0 || limit > xsRows+1 {
		return nil, fmt.Errorf("invalid XS row limit")
	}
	if limit == 0 {
		limit = xsRows + 1
	}
	started := time.Now()
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	book, err := xlsx.OpenStream(ctx, file, info.Size(), root)
	if err != nil {
		return nil, err
	}
	defer book.Close()
	prepared := time.Now()
	count := 0
	err = book.WalkSheet(ctx, xlsx.DecodeOptions{}, func(row xlsx.StreamRow) error {
		if len(row.Values) != xsColumns || row.Index != count {
			return fmt.Errorf("XS row coordinates differ at %d", count)
		}
		for column, value := range row.Values {
			var expected string
			switch {
			case row.Index == 0:
				expected = fmt.Sprintf("field_%02d", column)
			case column == 0:
				expected = fmt.Sprintf("%d", row.Index)
			case column%4 == 2:
				expected = fmt.Sprintf("2026-05-%02d", (row.Index-1)%28+1)
			default:
				index := (row.Index*37 + column*7919) % xsStrings
				if column == 1 {
					index = xsStrings - row.Index
				}
				expected = sharedValue(index)
			}
			if value != expected {
				return fmt.Errorf("XS value differs at %d:%d", row.Index, column)
			}
		}
		count++
		if count == limit && limit < xsRows+1 {
			return xlsx.ErrStopRows
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if count != limit || book.SharedStrings().Count != xsStrings {
		return nil, fmt.Errorf("incomplete XS oracle")
	}
	return map[string]any{"acceptance": false, "experiment": "xlsx-disk-shared-strings-scan", "source": path, "sourceBytes": info.Size(), "rows": count, "sharedStrings": book.SharedStrings(), "prepareMs": prepared.Sub(started).Milliseconds(), "totalMs": time.Since(started).Milliseconds(), "oracle": fmt.Sprintf("all %d cells, source coordinates, high shared-string references", count*xsColumns)}, nil
}
