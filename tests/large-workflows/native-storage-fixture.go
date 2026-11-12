package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/opencsv/opencsv/pkg/xlsx"
)

// Identical visible prefixes force sorting to use the complete 8 KiB keys.
// Only one record is constructed at a time, including for the compressed XLSX.
func generateNativeStorageUIFixture(path string) (_ map[string]any, err error) {
	format := strings.ToLower(filepath.Ext(path))
	if format != ".csv" && format != ".xlsx" {
		return nil, errors.New("native storage fixture needs csv or xlsx")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = file.Close()
		if err != nil {
			_ = os.Remove(path)
		}
	}()
	const rows = 20000
	prefix := strings.Repeat("x", 8192)
	if format == ".csv" {
		writer := bufio.NewWriterSize(file, 256<<10)
		_, _ = writer.WriteString("id,category,note\n")
		for row := 1; row <= rows; row++ {
			_, _ = fmt.Fprintf(writer, "%d,group_%d,%skey-%06d\n", row, row%3, prefix, row)
		}
		err = writer.Flush()
	} else {
		data, encodeErr := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{{Name: "Data", Records: [][]string{{"id", "category", "note"}}}})
		if encodeErr != nil {
			return nil, encodeErr
		}
		original, readErr := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if readErr != nil {
			return nil, readErr
		}
		archive := zip.NewWriter(file)
		defer archive.Close()
		for _, part := range original.File {
			if part.Name != "xl/worksheets/sheet1.xml" {
				if err = archive.Copy(part); err != nil {
					return nil, err
				}
			}
		}
		part, createErr := archive.Create("xl/worksheets/sheet1.xml")
		if createErr != nil {
			return nil, createErr
		}
		writer := bufio.NewWriterSize(part, 256<<10)
		_, _ = writer.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>category</t></is></c><c r="C1" t="inlineStr"><is><t>note</t></is></c></row>`)
		for row := 1; row <= rows; row++ {
			_, _ = fmt.Fprintf(writer, `<row r="%d"><c r="A%d"><v>%d</v></c><c r="B%d" t="inlineStr"><is><t>group_%d</t></is></c><c r="C%d" t="inlineStr"><is><t>%skey-%06d</t></is></c></row>`, row+1, row+1, row, row+1, row%3, row+1, prefix, row)
		}
		_, _ = writer.WriteString(`</sheetData></worksheet>`)
		err = errors.Join(writer.Flush(), archive.Close())
	}
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	return map[string]any{"fixture": "native-storage-ui-only", "rows": rows, "columns": 3, "sourceBytes": info.Size(), "acceptance": false}, nil
}
