package xlsx

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf16"
)

type CellChange struct {
	Row, Column int
	Value       string
}

// WriteEditedWorkbook only replaces existing literal cells. ZIP members outside
// the edited sheets are copied compressed. Row numbers refer to the merged view.
func WriteEditedWorkbook(ctx context.Context, dst io.Writer, src io.ReaderAt, size int64, ranges []SheetRange, changes []CellChange) error {
	sheets := map[string]map[[2]int]string{}
	for _, c := range changes {
		if !validCellText(c.Value) {
			return errors.New("invalid Excel cell text or length")
		}
		if len(ranges) > 1 && c.Row == 0 {
			return errors.New("edit merged headers on individual sheets")
		}
		found := false
		for i, s := range ranges {
			if c.Row < s.Start || c.Row >= s.Start+s.Rows {
				continue
			}
			row := c.Row - s.Start
			if i > 0 {
				row++
			}
			if sheets[s.Sheet.Path] == nil {
				sheets[s.Sheet.Path] = map[[2]int]string{}
			}
			sheets[s.Sheet.Path][[2]int{row, c.Column}] = c.Value
			found = true
			break
		}
		if !found {
			return errors.New("worksheet row unavailable")
		}
	}
	book, err := zip.NewReader(src, size)
	if err != nil {
		return err
	}
	out := zip.NewWriter(dst)
	if err = out.SetComment(book.Comment); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, f := range book.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if seen[f.Name] || strings.HasPrefix(strings.ToLower(f.Name), "_xmlsignatures/") {
			return errors.New("duplicate workbook member or signed workbook")
		}
		seen[f.Name] = true
		cells := sheets[f.Name]
		if cells == nil {
			if err = out.Copy(f); err != nil {
				return err
			}
			continue
		}
		part, err := f.Open()
		if err != nil {
			return err
		}
		target, err := out.Create(f.Name)
		if err == nil {
			err = patchSheet(ctx, target, part, cells)
		}
		err = errors.Join(err, part.Close())
		if err != nil {
			return err
		}
		delete(sheets, f.Name)
	}
	if len(sheets) != 0 {
		return errors.New("worksheet not found")
	}
	return out.Close()
}

// InputOffset tracks raw bytes even when the decoder reads ahead. Passing
// untouched tokens through verbatim preserves namespaces, styles and formulas.
func patchSheet(ctx context.Context, dst io.Writer, src io.Reader, changes map[[2]int]string) error {
	var pending bytes.Buffer
	decoder := xml.NewDecoder(io.TeeReader(contextInput{ctx, src}, &pending))
	row, col, depth := -1, -1, 0
	inRow := false
	for {
		before := decoder.InputOffset()
		tok, err := decoder.RawToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		raw := pending.Next(int(decoder.InputOffset() - before))
		switch el := tok.(type) {
		case xml.StartElement:
			if depth > 0 {
				if el.Name.Local == "f" {
					return errors.New("formula cells cannot be replaced")
				}
				depth++
				continue
			}
			switch el.Name.Local {
			case "row":
				row = rowIndexFromStart(el, row+1)
				col = -1
				inRow = true
			case "c":
				if !inRow {
					break
				}
				col = columnIndexFromStart(el, col+1)
				id := [2]int{row, col}
				if text, ok := changes[id]; ok {
					prefix := ""
					if el.Name.Space != "" {
						prefix = el.Name.Space + ":"
					}
					var style string
					for _, a := range el.Attr {
						switch a.Name.Local {
						case "s":
							style = ` s="` + escapeAttr(a.Value) + `"`
						case "r", "t":
						default:
							return errors.New("cannot overwrite a cell with extended metadata")
						}
					}
					if _, err = fmt.Fprintf(dst, `<%[1]sc r="%[2]s"%[3]s t="inlineStr"><%[1]sis><%[1]st xml:space="preserve">%[4]s</%[1]st></%[1]sis></%[1]sc>`, prefix, cellRef(row+1, col+1), style, escapeText(text)); err != nil {
						return err
					}
					delete(changes, id)
					depth = 1
					continue
				}
			}
		case xml.EndElement:
			if depth > 0 {
				depth--
				// The decoder can buffer beyond the final edited cell. Flush
				// those bytes first and stream the remaining XML unchanged.
				if depth == 0 && len(changes) == 0 {
					if _, err := pending.WriteTo(dst); err != nil {
						return err
					}
					_, err := io.Copy(dst, contextInput{ctx, src})
					return err
				}
				continue
			}
			if el.Name.Local == "row" {
				inRow = false
			}
		}
		// Suppress text, comments and other tokens inside the old cell too.
		if depth > 0 {
			continue
		}
		if _, err = dst.Write(raw); err != nil {
			return err
		}
	}
	if len(changes) != 0 || depth != 0 {
		return errors.New("target Excel cell is absent; use a values-only CSV copy")
	}
	return nil
}

func validCellText(value string) bool {
	return len(utf16.Encode([]rune(value))) <= 32767 && strings.IndexFunc(value, func(r rune) bool { return r < 32 && r != '\n' && r != '\t' || r == 0xfffe || r == 0xffff }) < 0
}

// WriteTable creates a separate, values-only workbook. It deliberately does not
// try to relocate formula references, charts or merged ranges after splices.
func WriteTable(dst io.Writer, walk func(func(int, []string) error) error) error {
	z := zip.NewWriter(dst)
	for _, entry := range []struct{ name, body string }{
		{"[Content_Types].xml", contentTypesXMLForSheets(1)}, {"_rels/.rels", rootRelsXML},
		{"docProps/app.xml", appXML}, {"docProps/core.xml", coreXML(time.Now().UTC())},
		{"xl/workbook.xml", workbookXMLForSheets([]WorkbookSheet{{Name: "Data"}})},
		{"xl/_rels/workbook.xml.rels", workbookRelsXMLForSheets(1)},
	} {
		if err := writeEntry(z, entry.name, entry.body); err != nil {
			return err
		}
	}
	sheet, err := z.Create("xl/worksheets/sheet1.xml")
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(sheet, 128<<10)
	if _, err = w.WriteString(xml.Header + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`); err != nil {
		return err
	}
	err = walk(func(i int, row []string) error {
		if i >= 1048576 || len(row) > 16384 {
			return errors.New("table exceeds Excel sheet dimensions")
		}
		if _, err := fmt.Fprintf(w, `<row r="%d">`, i+1); err != nil {
			return err
		}
		for j, v := range row {
			if !validCellText(v) {
				return errors.New("invalid Excel cell text or length")
			}
			if _, err := fmt.Fprintf(w, `<c r="%s" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>`, cellRef(i+1, j+1), escapeText(v)); err != nil {
				return err
			}
		}
		_, err := w.WriteString("</row>")
		return err
	})
	if err != nil {
		return err
	}
	if _, err = w.WriteString("</sheetData></worksheet>"); err != nil {
		return err
	}
	if err = w.Flush(); err != nil {
		return err
	}
	return z.Close()
}
