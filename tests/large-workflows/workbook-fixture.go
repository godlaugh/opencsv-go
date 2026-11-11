package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/flate"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

type workbookShape struct {
	Name          string
	Rows, Columns int
	Sheets        []string
}

func workloadShape(name string) (workbookShape, error) {
	switch name {
	case "X250":
		return workbookShape{name, 250000, 24, []string{"Data"}}, nil
	case "X1":
		return workbookShape{name, 1000000, 32, []string{"Data"}}, nil
	case "XM":
		return workbookShape{name, 500000, 32, []string{"North", "Central", "South"}}, nil
	default:
		return workbookShape{}, fmt.Errorf("unknown workbook workload %q", name)
	}
}

type workloadSheetManifest struct {
	Name                   string `json:"name"`
	Path                   string `json:"path"`
	Rows                   int    `json:"rows"`
	Columns                int    `json:"columns"`
	StoredCells            int64  `json:"storedCells"`
	DecodedValueBytes      int64  `json:"decodedValueBytes"`
	DecodedSHA256          string `json:"decodedSHA256"`
	SharedStringsUsed      int    `json:"sharedStringsUsed"`
	SharedStringValueBytes int64  `json:"sharedStringValueBytes"`
	XMLBytes               int64  `json:"xmlBytes"`
}

type workbookManifest struct {
	Fixture                string                  `json:"fixture"`
	Generator              string                  `json:"generator"`
	GeneratorVersion       int                     `json:"generatorVersion"`
	Seed                   int                     `json:"seed"`
	SourceBytes            int64                   `json:"sourceBytes"`
	SourceSHA256           string                  `json:"sourceSHA256"`
	SharedStrings          int                     `json:"sharedStrings"`
	SharedStringValueBytes int64                   `json:"sharedStringValueBytes"`
	SharedStringXMLBytes   int64                   `json:"sharedStringXMLBytes"`
	Sheets                 []workloadSheetManifest `json:"sheets"`
}

var workloadHeaders = []string{"id", "segment", "date", "amount", "name", "precision", "flag", "marker", "cached", "note", "status", "blank"}

func workloadHeader(column int) string {
	if column < len(workloadHeaders) {
		return workloadHeaders[column]
	}
	return fmt.Sprintf("field_%02d", column)
}

func workloadShared(index int) string {
	x := uint64(index+31) * 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return fmt.Sprintf("name-%07d-%016x", index, x^(x>>31))
}

func workloadID(row, count int) int { return ((row-1)*104729+31)%count + 1 }

// row is a source record coordinate: zero is the header, one is the first data row.
func workloadValue(shape workbookShape, sheet, row, column int) string {
	if row == 0 {
		return workloadHeader(column)
	}
	id := workloadID(row, shape.Rows)
	switch column {
	case 0:
		return strconv.Itoa(id)
	case 1:
		return fmt.Sprintf("group_%02d", (row-1)%100)
	case 2:
		return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, (row-1)%365).Format("2006-01-02")
	case 3:
		return fmt.Sprintf("%d.%02d", id%100000, row%100)
	case 4:
		return workloadShared(sheet*shape.Rows + row - 1)
	case 5:
		return fmt.Sprintf("9007199254740993.%06d", row)
	case 6:
		if row%2 == 0 {
			return "TRUE"
		}
		return "FALSE"
	case 7:
		if row == 1 {
			return "prefix-hit"
		}
		if row == shape.Rows/2 {
			return "middle-hit"
		}
		if row == shape.Rows {
			return "tail-hit"
		}
		if row%5 == 0 {
			return "many-hit"
		}
		return "ordinary"
	case 8:
		return strconv.Itoa(id + 1)
	case 9:
		return fmt.Sprintf("sheet %d row %d: \u4e2d\u6587 & <value>\nnext", sheet+1, row)
	case 10:
		if row%10000 == 0 {
			return "#N/A"
		}
		return "ok"
	case 11:
		if row%2 == 0 {
			return ""
		}
		return "present"
	default:
		if column%3 == 0 {
			return strconv.Itoa((id * (column + 3)) % 10000019)
		}
		if column%3 == 1 {
			return workloadShared(sheet*shape.Rows + (row-1+column*7919)%shape.Rows)
		}
		return fmt.Sprintf("s%d-r%d-c%d", sheet+1, row, column+1)
	}
}

func hashWorkloadValue(digest hash.Hash, value string) {
	var length [8]byte
	binary.LittleEndian.PutUint64(length[:], uint64(len(value)))
	_, _ = digest.Write(length[:])
	_, _ = io.WriteString(digest, value)
}

func workloadColumn(column int) string {
	result := ""
	for column++; column > 0; column = (column - 1) / 26 {
		result = string(rune('A'+(column-1)%26)) + result
	}
	return result
}

type countingWriter struct {
	io.Writer
	bytes int64
}

func (w *countingWriter) Write(data []byte) (int, error) {
	n, err := w.Writer.Write(data)
	w.bytes += int64(n)
	return n, err
}

func writeWorkloadWorkbook(ctx context.Context, output io.Writer, shape workbookShape) (workbookManifest, error) {
	manifest := workbookManifest{Fixture: shape.Name, Generator: "opencsv.workbook-workload", GeneratorVersion: 1, Seed: 31,
		SharedStrings: shape.Rows * len(shape.Sheets)}
	if shape.Rows < 2 || shape.Rows > 1048575 || shape.Columns < 12 || shape.Columns > 32 || len(shape.Sheets) < 1 {
		return manifest, errors.New("invalid workbook workload dimensions")
	}
	archive := zip.NewWriter(output)
	defer archive.Close()
	archive.RegisterCompressor(zip.Deflate, func(writer io.Writer) (io.WriteCloser, error) { return flate.NewWriter(writer, flate.BestSpeed) })
	writePart := func(name, body string) error {
		writer, err := archive.Create(name)
		if err == nil {
			_, err = io.WriteString(writer, body)
		}
		return err
	}
	contentTypes := `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`
	workbook := `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
	relations := `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`
	for index, name := range shape.Sheets {
		contentTypes += fmt.Sprintf(`<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`, index+1)
		var escaped bytes.Buffer
		if err := xml.EscapeText(&escaped, []byte(name)); err != nil {
			return manifest, err
		}
		workbook += fmt.Sprintf(`<sheet name="%s" sheetId="%d" r:id="sheet%d"/>`, escaped.String(), index+1, index+1)
		relations += fmt.Sprintf(`<Relationship Id="sheet%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/>`, index+1, index+1)
	}
	for _, part := range [][2]string{
		{"[Content_Types].xml", contentTypes + "</Types>"},
		{"_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="workbook" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`},
		{"xl/workbook.xml", workbook + "</sheets></workbook>"},
		{"xl/_rels/workbook.xml.rels", relations + "</Relationships>"},
		{"xl/styles.xml", `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`},
	} {
		if err := writePart(part[0], part[1]); err != nil {
			return manifest, err
		}
	}
	shared, err := archive.Create("xl/sharedStrings.xml")
	if err != nil {
		return manifest, err
	}
	counted := &countingWriter{Writer: shared}
	buffer := bufio.NewWriterSize(counted, 256<<10)
	_, _ = fmt.Fprintf(buffer, `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" uniqueCount="%d">`, manifest.SharedStrings)
	sharedBytes := make([]int64, len(shape.Sheets))
	for index := 0; index < manifest.SharedStrings; index++ {
		if index%4096 == 0 {
			if err := ctx.Err(); err != nil {
				return manifest, err
			}
		}
		value := workloadShared(index)
		sharedBytes[index/shape.Rows] += int64(len(value))
		_, _ = fmt.Fprintf(buffer, "<si><t>%s</t></si>", value)
	}
	_, _ = buffer.WriteString("</sst>")
	if err := buffer.Flush(); err != nil {
		return manifest, err
	}
	manifest.SharedStringXMLBytes = counted.bytes
	for _, n := range sharedBytes {
		manifest.SharedStringValueBytes += n
	}
	for index, name := range shape.Sheets {
		sheet := workloadSheetManifest{Name: name, Path: fmt.Sprintf("xl/worksheets/sheet%d.xml", index+1), Rows: shape.Rows, Columns: shape.Columns,
			SharedStringsUsed: shape.Rows, SharedStringValueBytes: sharedBytes[index], StoredCells: int64(shape.Rows+1) * int64(shape.Columns)}
		writer, err := archive.Create(sheet.Path)
		if err != nil {
			return manifest, err
		}
		counted = &countingWriter{Writer: writer}
		buffer = bufio.NewWriterSize(counted, 256<<10)
		digest := sha256.New()
		_, _ = fmt.Fprintf(buffer, `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:%s%d"/><sheetData>`, workloadColumn(shape.Columns-1), shape.Rows+1)
		for row := 0; row <= shape.Rows; row++ {
			if row%4096 == 0 {
				if err := ctx.Err(); err != nil {
					return manifest, err
				}
			}
			_, _ = fmt.Fprintf(buffer, `<row r="%d">`, row+1)
			for column := 0; column < shape.Columns; column++ {
				value := workloadValue(shape, index, row, column)
				hashWorkloadValue(digest, value)
				sheet.DecodedValueBytes += int64(len(value))
				ref := workloadColumn(column) + strconv.Itoa(row+1)
				switch {
				case row == 0:
					_, _ = fmt.Fprintf(buffer, `<c r="%s" t="inlineStr"><is><t>%s</t></is></c>`, ref, value)
				case column == 4 || column >= 12 && column%3 == 1:
					sharedIndex := index*shape.Rows + row - 1
					if column != 4 {
						sharedIndex = index*shape.Rows + (row-1+column*7919)%shape.Rows
					}
					_, _ = fmt.Fprintf(buffer, `<c r="%s" t="s"><v>%d</v></c>`, ref, sharedIndex)
				case column == 2:
					serial := int(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).Sub(time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC)).Hours()/24) + (row-1)%365
					_, _ = fmt.Fprintf(buffer, `<c r="%s" s="1"><v>%d</v></c>`, ref, serial)
				case column == 6:
					_, _ = fmt.Fprintf(buffer, `<c r="%s" t="b"><v>%d</v></c>`, ref, (row+1)%2)
				case column == 8:
					_, _ = fmt.Fprintf(buffer, `<c r="%s"><f>A%d+1</f><v>%s</v></c>`, ref, row+1, value)
				case column == 10 && value == "#N/A":
					_, _ = fmt.Fprintf(buffer, `<c r="%s" t="e"><v>%s</v></c>`, ref, value)
				case column == 0 || column == 3 || column >= 12 && column%3 == 0:
					_, _ = fmt.Fprintf(buffer, `<c r="%s"><v>%s</v></c>`, ref, value)
				default:
					_, _ = fmt.Fprintf(buffer, `<c r="%s" t="inlineStr"><is><t xml:space="preserve">`, ref)
					if err := xml.EscapeText(buffer, []byte(value)); err != nil {
						return manifest, err
					}
					_, _ = buffer.WriteString("</t></is></c>")
				}
			}
			_, _ = buffer.WriteString("</row>")
			if row > 0 && row%100000 == 0 {
				emit(map[string]any{"phase": "generating-workbook", "fixture": shape.Name, "sheet": name, "rows": row})
			}
		}
		_, _ = buffer.WriteString("</sheetData></worksheet>")
		if err := buffer.Flush(); err != nil {
			return manifest, err
		}
		sheet.XMLBytes, sheet.DecodedSHA256 = counted.bytes, fmt.Sprintf("%x", digest.Sum(nil))
		manifest.Sheets = append(manifest.Sheets, sheet)
	}
	return manifest, errors.Join(archive.Close(), ctx.Err())
}

func generateWorkloadWorkbook(ctx context.Context, name, path string) (_ map[string]any, err error) {
	shape, err := workloadShape(name)
	if err != nil {
		return nil, err
	}
	return generateWorkbookShape(ctx, shape, path)
}

func generateWorkbookShape(ctx context.Context, shape workbookShape, path string) (_ map[string]any, err error) {
	for _, name := range []string{path, path + ".manifest.json"} {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			return nil, fmt.Errorf("fixture output must not exist: %s", name)
		}
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".opencsv-workbook-*")
	if err != nil {
		return nil, err
	}
	base, err := file.Stat()
	if err != nil {
		_ = file.Close()
		_ = os.Remove(file.Name())
		return nil, err
	}
	published := false
	defer func() {
		_ = file.Close()
		removeOwnedFixture(file.Name(), base)
		if err != nil && published {
			removeOwnedFixture(path, base)
		}
	}()
	digest := sha256.New()
	started := time.Now()
	manifest, err := writeWorkloadWorkbook(ctx, io.MultiWriter(file, digest), shape)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	manifest.SourceBytes, manifest.SourceSHA256 = info.Size(), fmt.Sprintf("%x", digest.Sum(nil))
	if err := file.Sync(); err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.Link(file.Name(), path); err != nil {
		return nil, err
	}
	published = true
	manifestFile, err := os.OpenFile(path+".manifest.json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	manifestBase, statErr := manifestFile.Stat()
	err = errors.Join(statErr, json.NewEncoder(manifestFile).Encode(manifest), manifestFile.Close())
	if err != nil {
		if manifestBase != nil {
			removeOwnedFixture(path+".manifest.json", manifestBase)
		}
		return nil, err
	}
	return map[string]any{"fixture": shape.Name, "source": path, "manifest": manifest, "totalMs": time.Since(started).Milliseconds(), "acceptance": false}, nil
}
