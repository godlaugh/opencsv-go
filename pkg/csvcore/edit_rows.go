package csvcore

import (
	"bufio"
	"context"
	"encoding/csv"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

// Splice addresses the current draft, before applying this operation.
type Splice struct {
	Axis   string `json:"axis"`
	At     int    `json:"at"`
	Remove bool   `json:"remove"`
}

// A span represents consecutive original rows or one new blank row (-1).
type editSpan struct{ first, n int }

type EditRows struct {
	Rows    int
	Width   int
	spans   []editSpan
	columns []Splice
	changes map[int][]CellPatch
	source  func(int) ([]string, error)
}

var ErrDraft = errors.New("invalid draft coordinates or edit limit exceeded")

// Bind a bounded, ordered operation log to a complete source index. Memory for
// the row mapping depends only on the number of edits, never the file size.
func NewEditRows(ctx context.Context, index ProgressiveIndex, src io.ReaderAt, store *RowStore, meta FileMetadata, shape []Splice, patches []CellPatch) (*EditRows, error) {
	if !index.Complete || index.Rows < 1 || len(shape) > 128 || len(patches) > 10000 {
		return nil, ErrDraft
	}
	start := -1
	var batch [][]string
	source := func(row int) ([]string, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if row < start || row >= start+len(batch) {
			var w ProgressiveWindow
			var err error
			if store != nil {
				w, err = store.Window(ctx, index, row, 128)
			} else {
				w, err = ReadProgressiveWindow(ctx, src, meta, index, row, 128)
			}
			if errors.Is(err, ErrIndexWindowLimit) {
				if store != nil {
					return store.ReadRecord(ctx, index, row)
				}
				return ReadProgressiveRecord(ctx, src, meta, index, row)
			}
			if err != nil {
				return nil, err
			}
			if len(w.Rows) == 0 {
				return nil, ErrIndexSourceChanged
			}
			start, batch = row, w.Rows
		}
		return batch[row-start], nil
	}
	first, err := source(0)
	if err != nil {
		return nil, err
	}
	p := &EditRows{Rows: index.Rows, Width: len(first), source: source, spans: []editSpan{{0, index.Rows}}, changes: make(map[int][]CellPatch)}
	for _, op := range shape {
		if op.At < 0 {
			return nil, ErrDraft
		}
		switch op.Axis {
		case "row":
			if op.At > p.Rows || op.Remove && (op.At == p.Rows || p.Rows == 1) {
				return nil, ErrDraft
			}
			p.spliceRow(op)
		case "column":
			if op.At > p.Width || op.Remove && (op.At == p.Width || p.Width <= 1) {
				return nil, ErrDraft
			}
			if op.Remove {
				p.Width--
			} else {
				p.Width++
			}
			if p.Width > 16384 {
				return nil, ErrDraft
			}
			p.columns = append(p.columns, op)
		default:
			return nil, ErrDraft
		}
	}
	seen := map[[2]int]bool{}
	for _, c := range patches {
		id := [2]int{c.Row, c.Column}
		if c.Row < 0 || c.Row >= p.Rows || c.Column < 0 || c.Column >= 16384 || seen[id] || len(c.Value) > 65536 || !utf8.ValidString(c.Value) || strings.ContainsAny(c.Value, "\x00\r") {
			return nil, ErrDraft
		}
		seen[id] = true
		p.changes[c.Row] = append(p.changes[c.Row], c)
	}
	return p, nil
}

func (p *EditRows) spliceRow(op Splice) {
	at := op.At
	for i, s := range p.spans {
		if at >= s.n {
			at -= s.n
			continue
		}
		next := append([]editSpan{}, p.spans[:i]...)
		if at > 0 {
			next = append(next, editSpan{s.first, at})
		}
		if op.Remove {
			at++
			p.Rows--
		} else {
			next = append(next, editSpan{-1, 1})
			p.Rows++
		}
		if at < s.n {
			next = append(next, editSpan{s.first + at, s.n - at})
		}
		p.spans = append(next, p.spans[i+1:]...)
		return
	}
	p.spans = append(p.spans, editSpan{-1, 1})
	p.Rows++
}

func (p *EditRows) Record(row int) ([]string, error) {
	if row < 0 || row >= p.Rows {
		return nil, ErrDraft
	}
	pos := row
	for _, span := range p.spans {
		if pos < span.n {
			return p.record(row, span, pos)
		}
		pos -= span.n
	}
	return nil, ErrDraft
}

func (p *EditRows) record(row int, s editSpan, pos int) ([]string, error) {
	var values []string
	if s.first < 0 {
		values = make([]string, p.Width)
	} else {
		var err error
		values, err = p.source(s.first + pos)
		if err != nil {
			return nil, err
		}
		if len(p.columns) > 0 || len(p.changes[row]) > 0 {
			values = append([]string(nil), values...)
		}
		for _, op := range p.columns {
			if op.Remove {
				if op.At < len(values) {
					values = append(values[:op.At], values[op.At+1:]...)
				}
			} else {
				values = append(values, "")
				for len(values) <= op.At {
					values = append(values, "")
				}
				copy(values[op.At+1:], values[op.At:])
				values[op.At] = ""
			}
		}
	}
	for _, c := range p.changes[row] {
		if c.Column >= max(p.Width, len(values)) {
			return nil, ErrDraft
		}
		for len(values) <= c.Column {
			values = append(values, "")
		}
		values[c.Column] = c.Value
	}
	return values, nil
}

func (p *EditRows) Walk(visit func(int, []string) error) error {
	row := 0
	for _, s := range p.spans {
		for j := 0; j < s.n; j++ {
			values, err := p.record(row, s, j)
			if err != nil {
				return err
			}
			if err = visit(row, values); err != nil {
				return err
			}
			row++
		}
	}
	return nil
}

// Structural changes regenerate CSV quoting. Explicitly encode empty records
// because encoding/csv skips blank lines on read.
func (p *EditRows) WriteCSV(dst io.Writer, delimiter rune, crlf, bom bool) error {
	b := bufio.NewWriterSize(dst, 128<<10)
	if bom {
		if _, err := b.WriteString("\xef\xbb\xbf"); err != nil {
			return err
		}
	}
	w := csv.NewWriter(b)
	w.Comma = delimiter
	w.UseCRLF = crlf
	err := p.Walk(func(_ int, values []string) error {
		for _, v := range values {
			if strings.ContainsRune(v, '\r') {
				return errors.New("cannot normalize embedded carriage return")
			}
		}
		if len(values) == 0 || len(values) == 1 && values[0] == "" {
			w.Flush()
			if err := w.Error(); err != nil {
				return err
			}
			end := "\n"
			if crlf {
				end = "\r\n"
			}
			_, err := b.WriteString("\"\"" + end)
			return err
		}
		return w.Write(values)
	})
	if err != nil {
		return err
	}
	w.Flush()
	if err = w.Error(); err != nil {
		return err
	}
	return b.Flush()
}
