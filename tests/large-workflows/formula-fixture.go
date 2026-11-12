package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"strings"
)

func generateFormulaSheetUIFixture(path string, large bool) (map[string]any, error) {
	var sheet strings.Builder
	sheet.WriteString(`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>result</t></is></c></row>`)
	for id := 1; id <= 300; id++ {
		cellType, cache := "", `<f>5+5</f><v>10</v>`
		switch id {
		case 1:
			cache = `<f>1-1</f><v>0</v>`
		case 2:
			cellType, cache = ` t="b"`, `<f>TRUE()</f>`
		case 3:
			cellType, cache = ` t="b"`, `<f>FALSE()</f><v>0</v>`
		case 4:
			cellType, cache = ` t="str"`, `<f>""</f><v/>`
		case 5:
			cache = `<f>1+1</f>`
		case 300:
			cache = `<f>1+1</f><v/>`
		}
		fmt.Fprintf(&sheet, `<row r="%d"><c r="A%d"><v>%d</v></c><c r="B%d"%s>%s</c></row>`, id+1, id+1, id, id+1, cellType, cache)
	}
	sheet.WriteString(`</sheetData></worksheet>`)
	var data bytes.Buffer
	archive := zip.NewWriter(&data)
	for _, part := range []struct{ name, body string }{
		{"xl/workbook.xml", `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`},
		{"xl/worksheets/sheet1.xml", sheet.String()},
		{"xl/worksheets/sheet2.xml", `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>id</t></is></c><c r="B1" t="inlineStr"><is><t>result</t></is></c></row><row r="2"><c r="A2"><v>900</v></c><c r="B2"><f>1-1</f><v>0</v></c></row></sheetData></worksheet>`},
	} {
		writer, err := archive.Create(part.name)
		if err != nil {
			return nil, err
		}
		if _, err := writer.Write([]byte(part.body)); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	if large {
		return writePaddedUIWorkbook(path, data.Bytes(), 301, 2)
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	_, err = file.Write(data.Bytes())
	closeErr := file.Close()
	if err != nil {
		return nil, err
	}
	return map[string]any{"fixture": "formula-ui-only", "rows": 301, "sheets": 2, "sourceBytes": data.Len(), "acceptance": false}, closeErr
}
