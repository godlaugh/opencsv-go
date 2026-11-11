package main

import (
	"archive/zip"
	"bytes"
	"fmt"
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
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "Data", Records: rows},
		{Name: "Other", Records: [][]string{{"id", "value"}, {"900", "other-sheet"}, {"901", "last"}}},
	})
	if err != nil {
		return nil, err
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
	original, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	archive := zip.NewWriter(file)
	for _, part := range original.File {
		if err := archive.Copy(part); err != nil {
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
	return map[string]any{"fixture": "worksheet-ui-only", "rows": 301, "sheets": 2, "sourceBytes": info.Size(), "acceptance": false}, nil
}
