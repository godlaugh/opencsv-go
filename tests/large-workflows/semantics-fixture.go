package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"strings"
)

func generateSemanticsUIFixture(path string, large, date1904 bool) (_ map[string]any, err error) {
	serial, epoch := 40729, 1
	if date1904 {
		serial, epoch = 39267, 0
	}
	headers := []string{"id", "date", "amount", "name", "flag", "error", "cached", "missing", "merged", "sparse", "time", "custom", "number", "iso", "month", "elapsed", "conditional", "literal", "regional_date", "regional_time", "thai_datetime", "thai_elapsed", "ambiguous"}
	var header, sheet strings.Builder
	header.WriteString(`<row r="1">`)
	for column, name := range headers {
		fmt.Fprintf(&header, `<c r="%s1" t="inlineStr"><is><t>%s</t></is></c>`, workloadColumn(column), name)
	}
	header.WriteString(`</row>`)
	sheet.WriteString(`<worksheet><sheetData>` + header.String())
	for id := 1; id <= 320; id++ {
		if id == 2 {
			continue
		}
		row, day := id+1, serial+(id-1)%10
		fmt.Fprintf(&sheet, `<row r="%d">`, row)
		cell := func(column int, attrs, value string) {
			fmt.Fprintf(&sheet, `<c r="%s%d"%s>%s</c>`, workloadColumn(column), row, attrs, value)
		}
		cell(0, "", fmt.Sprintf(`<v>%d</v>`, id))
		cell(1, ` s="1"`, fmt.Sprintf(`<v>%d</v>`, day))
		cell(2, ` s="4"`, fmt.Sprintf(`<v>%d.25</v>`, id%7-3))
		if id%2 == 0 {
			cell(3, ` t="s"`, `<v>0</v>`)
		} else {
			cell(3, ` t="inlineStr"`, `<is><r><t>&#x4e2d;&#x6587;</t></r><rPh><t>annotation-only</t></rPh><r><t xml:space="preserve"> name</t></r></is>`)
		}
		cell(4, ` t="b"`, fmt.Sprintf(`<v>%d</v>`, (id+1)%2))
		if id%7 == 0 {
			cell(5, ` t="e"`, `<v>#N/A</v>`)
		} else {
			cell(5, ` t="str"`, `<v>ok</v>`)
		}
		cell(6, "", fmt.Sprintf(`<f>A%d+1</f><v>%d</v>`, row, id+1))
		if id%13 == 0 {
			cell(7, "", `<f>1+1</f>`)
		} else {
			cell(7, ` t="inlineStr"`, `<is><t>present</t></is>`)
		}
		if id == 1 {
			cell(8, ` t="inlineStr"`, `<is><t>merged</t></is>`)
		} else if id%2 != 0 {
			cell(9, ` t="inlineStr"`, `<is><t>stored</t></is>`)
		}
		cell(10, ` s="2"`, `<v>0.5</v>`)
		cell(11, ` s="3"`, fmt.Sprintf(`<f>B%d+0.5</f><v>%d.5</v>`, row, day))
		cell(12, ` s="5"`, `<v>0.125</v>`)
		cell(13, ` t="d"`, `<v>2011-07-05T01:02:03Z</v>`)
		cell(14, ` s="6"`, fmt.Sprintf(`<v>%d</v>`, day))
		cell(15, ` s="7"`, fmt.Sprintf(`<v>%d.25</v>`, id%7-3))
		conditional := day
		if id%2 == 0 {
			conditional = 42
		}
		cell(16, ` s="8"`, fmt.Sprintf(`<v>%d</v>`, conditional))
		cell(17, ` s="9"`, `<v>123.4500</v>`)
		cell(18, ` s="10"`, fmt.Sprintf(`<v>%d</v>`, day))
		cell(19, ` s="11"`, `<v>0.5</v>`)
		cell(20, ` s="12"`, fmt.Sprintf(`<v>%d.5</v>`, day))
		cell(21, ` s="13"`, fmt.Sprintf(`<v>%d.25</v>`, id%7-3))
		cell(22, ` s="14"`, `<v>42.1250</v>`)
		sheet.WriteString(`</row>`)
	}
	sheet.WriteString(`</sheetData><mergeCells><mergeCell ref="I2:J2"/></mergeCells></worksheet>`)
	var data bytes.Buffer
	archive := zip.NewWriter(&data)
	for _, part := range []struct{ name, body string }{
		{"xl/workbook.xml", fmt.Sprintf(`<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="%t"/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/><sheet name="Unused" sheetId="3" r:id="rId3"/></sheets></workbook>`, date1904)},
		{"xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Target="worksheets/sheet3.xml"/></Relationships>`},
		{"xl/styles.xml", `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy/mm/dd hh:mm:ss"/><numFmt numFmtId="165" formatCode="0.000 &quot;days&quot;"/><numFmt numFmtId="166" formatCode="mmmm"/><numFmt numFmtId="167" formatCode="[h]:mm:ss"/><numFmt numFmtId="168" formatCode="[&gt;=30000]yyyy-mm-dd;0.000"/><numFmt numFmtId="169" formatCode="0.00_d*m"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="21"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="10"/><xf numFmtId="166"/><xf numFmtId="167"/><xf numFmtId="168"/><xf numFmtId="169"/><xf numFmtId="31"/><xf numFmtId="32"/><xf numFmtId="77"/><xf numFmtId="79"/><xf numFmtId="34"/></cellXfs></styleSheet>`},
		{"xl/sharedStrings.xml", `<sst><si><r><t>Tokyo</t></r><rPh><t>annotation-only</t></rPh><r><t xml:space="preserve"> city</t></r></si></sst>`},
		{"xl/worksheets/sheet1.xml", sheet.String()},
		{"xl/worksheets/sheet2.xml", fmt.Sprintf(`<worksheet><sheetData>%s<row r="2"><c r="A2"><v>900</v></c><c r="B2" s="1"><v>%d</v></c><c r="D2" t="str"><v>Other</v></c></row></sheetData></worksheet>`, header.String(), epoch)},
	} {
		writer, err := archive.Create(part.name)
		if err != nil {
			return nil, err
		}
		if _, err := writer.Write([]byte(part.body)); err != nil {
			return nil, err
		}
	}
	for _, name := range []string{"xl/worksheets/sheet3.xml", "xl/media/unrequested.bin"} {
		writer, err := archive.CreateRaw(&zip.FileHeader{Name: name, Method: 99, CompressedSize64: 4, UncompressedSize64: 4})
		if err != nil {
			return nil, err
		}
		if _, err := writer.Write([]byte("skip")); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	if large {
		return writePaddedUIWorkbook(path, data.Bytes(), 321, 3)
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = file.Close()
		if err != nil {
			_ = os.Remove(path)
		}
	}()
	if _, err = file.Write(data.Bytes()); err != nil {
		return nil, err
	}
	return map[string]any{"fixture": "semantics-ui-only", "rows": 321, "sheets": 3, "sourceBytes": data.Len(), "acceptance": false}, file.Close()
}
