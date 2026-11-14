package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"os"

	"github.com/opencsv/opencsv/pkg/xlsx"
)

// Deliberately small cell data with an unused stored part exercises range
// routing and sheet ownership, not large-workbook throughput acceptance.
func generateSheetUIFixture(path string) (_ map[string]any, err error) {
	rows := make([][]string, 301)
	rows[0] = []string{"id", "value"}
	for row := 1; row < len(rows); row++ {
		rows[row] = []string{fmt.Sprint(row), "value"}
	}
	rows[300] = []string{"300", "value", "", "", "", "", "", "", "late-column"}
	return writeSheetUIFixture(path, []xlsx.WorkbookSheet{
		{Name: "Data", Records: rows},
		{Name: "Other", Records: [][]string{{"id", "value"}, {"900", "other-sheet"}, {"901", "last"}}},
	})
}

func generateCSVSheetUIFixture(source, path string, padded, stored bool) (map[string]any, error) {
	if stored && !padded {
		return nil, fmt.Errorf("stored UI fixture requires padding")
	}
	file, err := os.Open(source)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	reader := csv.NewReader(file)
	reader.FieldsPerRecord = -1
	rows, err := reader.ReadAll()
	if err != nil {
		return nil, err
	}
	sheets := []xlsx.WorkbookSheet{
		{Name: "Data", Records: rows},
		{Name: "Other", Records: [][]string{{"id", "value", "group", "payload"}, {"1", "2", "other", ""}, {"2", "10", "other", ""}}},
	}
	if padded {
		if stored {
			data, err := xlsx.EncodeWorkbookSheets(sheets)
			if err != nil {
				return nil, err
			}
			return writePaddedUIWorkbookStorage(path, data, len(rows), len(sheets), true)
		}
		return writeSheetUIFixture(path, sheets)
	}
	data, err := xlsx.EncodeWorkbookSheets(sheets)
	if err != nil {
		return nil, err
	}
	output, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	_, writeErr := output.Write(data)
	closeErr := output.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(path)
		if writeErr != nil {
			return nil, writeErr
		}
		return nil, closeErr
	}
	return map[string]any{"fixture": "worksheet-ui-only", "rows": len(rows), "sheets": len(sheets), "sourceBytes": len(data), "acceptance": false}, nil
}

func writeSheetUIFixture(path string, sheets []xlsx.WorkbookSheet) (_ map[string]any, err error) {
	data, err := xlsx.EncodeWorkbookSheets(sheets)
	if err != nil {
		return nil, err
	}
	return writePaddedUIWorkbook(path, data, len(sheets[0].Records), len(sheets))
}

func generateSharedSheetUIFixture(path string) (map[string]any, error) {
	var data bytes.Buffer
	shape := workbookShape{"shared-storage-ui-only", 20000, 12, []string{"Data", "Other"}}
	if _, err := writeWorkloadWorkbook(context.Background(), &data, shape); err != nil {
		return nil, err
	}
	return writePaddedUIWorkbook(path, data.Bytes(), shape.Rows+1, len(shape.Sheets))
}

func writePaddedUIWorkbook(path string, data []byte, rows, sheets int) (map[string]any, error) {
	return writePaddedUIWorkbookStorage(path, data, rows, sheets, false)
}

func writePaddedUIWorkbookStorage(path string, data []byte, rows, sheets int, stored bool) (_ map[string]any, err error) {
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
	original, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	archive := zip.NewWriter(file)
	for _, part := range original.File {
		if !stored {
			err = archive.Copy(part)
		} else {
			header := part.FileHeader
			header.Method = zip.Store
			var input io.ReadCloser
			input, err = part.Open()
			if err == nil {
				var output io.Writer
				output, err = archive.CreateHeader(&header)
				if err == nil {
					_, err = io.Copy(output, input)
				}
				_ = input.Close()
			}
		}
		if err != nil {
			return nil, err
		}
	}
	padding, err := archive.CreateHeader(&zip.FileHeader{Name: "xl/media/unneeded", Method: zip.Store})
	if err != nil {
		return nil, err
	}
	chunk := bytes.Repeat([]byte("x"), 256<<10)
	for i := 0; i < 48; i++ {
		if _, err = padding.Write(chunk); err != nil {
			return nil, err
		}
	}
	if err = archive.Close(); err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	return map[string]any{"fixture": "worksheet-ui-only", "rows": rows, "sheets": sheets, "sourceBytes": info.Size(), "acceptance": false}, nil
}
