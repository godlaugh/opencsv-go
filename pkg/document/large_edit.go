package document

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

// Never share a draft between different sheet projections. Without a full
// browser fingerprint only this live range source may reuse the draft.
func editVersion(s *Session) string {
	l := s.large
	if l.snapshot != nil {
		return ""
	}
	meta := s.Document.Metadata
	var source any
	if l.ranges != nil {
		source = l.uploadFingerprint
		if l.uploadFingerprint.SampleHash == "" {
			source = l.ranges.ID()
		}
	} else if s.SourceKind == SourceFile && l.base != nil {
		source = []any{s.WorkingPath, l.base.Size(), l.base.ModTime().UnixNano(), fileChangeID(l.base)}
		if l.workbook == nil && l.normalized == nil {
			// Preserve the first release's draft keys.
			return hashCanonicalJSON("csv-edits-v1", []any{s.WorkingPath, l.base.Size(), l.base.ModTime().UnixNano(), fileChangeID(l.base), meta.Dialect.Delimiter, meta.Encoding.Name})
		}
	} else {
		return ""
	}
	var sheets []string
	if l.workbook != nil {
		for _, span := range l.workbook.ranges {
			sheets = append(sheets, span.Sheet.Path)
		}
	}
	return hashCanonicalJSON("table-edits-v2", []any{source, sheets, meta.Dialect.Delimiter, meta.Encoding.Name, l.options.NumberFormatRegion})
}

type LargeEditRequest struct {
	DocumentID   string              `json:"documentId"`
	Generation   uint64              `json:"generation"`
	Version      string              `json:"version"`
	Cell         *Cell               `json:"cell,omitempty"`
	Page         *Cell               `json:"page,omitempty"`
	Path         string              `json:"path,omitempty"`
	ExportValues bool                `json:"exportValues,omitempty"`
	Mode         string              `json:"mode,omitempty"`
	Shape        []csvcore.Splice    `json:"shape,omitempty"`
	Changes      []csvcore.CellPatch `json:"changes,omitempty"`
}

type EditResult struct {
	Value       string     `json:"value"`
	Backup      string     `json:"backup,omitempty"`
	Rows        [][]string `json:"rows,omitempty"`
	Total       int        `json:"total,omitempty"`
	Width       int        `json:"width,omitempty"`
	ReplacePath string     `json:"replacePath,omitempty"`
	Replaceable bool       `json:"replaceable,omitempty"`
	Workbook    bool       `json:"workbook,omitempty"`
	ValuesOnly  bool       `json:"valuesOnly,omitempty"`
	Session     *Session   `json:"-"`
}

func (m *Manager) EditLargeCopy(ctx context.Context, r LargeEditRequest) (string, error) {
	if r.Mode != "" || r.Page != nil {
		return "", csvcore.ErrDraft
	}
	result, err := m.EditLarge(ctx, r)
	return result.Value, err
}

func (m *Manager) EditLarge(ctx context.Context, r LargeEditRequest) (EditResult, error) {
	var result EditResult
	m.mu.Lock()
	s := m.sessions[r.DocumentID]
	if s == nil || s.large == nil || s.large.closing || s.large.restarting ||
		s.LargeRead.Generation != r.Generation || s.LargeRead.State != "ready" ||
		r.Version == "" || s.LargeRead.EditVersion != r.Version {
		m.mu.Unlock()
		return result, ErrIndexGeneration
	}
	l := s.large
	epoch, base, index, path, meta := l.windows, l.base, l.index, s.WorkingPath, s.Document.Metadata
	store := l.rowStore()
	result.Workbook = l.workbook != nil
	result.ValuesOnly = l.normalized != nil
	extension := strings.ToLower(filepath.Ext(path))
	result.Replaceable = s.SourceKind == SourceFile && l.ranges == nil &&
		((store == nil && (extension == ".csv" || extension == ".tsv")) || (result.Workbook && extension == ".xlsx" && len(r.Shape) == 0))
	if result.Replaceable {
		result.ReplacePath = path
	}
	epoch.running.Add(1)
	m.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(epoch.ctx, cancel)
	defer stop()
	if err := checkLargeSource(l, path, nil, base); err != nil {
		return result, err
	}
	src, file, err := openLargeSource(ctx, l, path, base)
	if err != nil {
		return result, err
	}
	defer src.Close()
	check := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := epoch.ctx.Err(); err != nil {
			return err
		}
		return checkLargeSource(l, path, file, base)
	}
	if err = check(); err != nil {
		return result, err
	}
	plan, err := csvcore.NewEditRows(ctx, index, src, store, meta, r.Shape, r.Changes)
	if err != nil {
		return result, err
	}
	result.Total, result.Width = plan.Rows, plan.Width
	if r.Cell != nil || r.Page != nil {
		return result.readPage(r, plan, check)
	}

	if len(r.Changes)+len(r.Shape) == 0 {
		return result, csvcore.ErrDraft
	}
	if r.Mode == "query" && r.Path == "" {
		result.Session, err = m.openEditSnapshot(ctx, plan, meta.Dialect.HasHeader, check)
		return result, err
	}
	ext := strings.ToLower(filepath.Ext(r.Path))
	if r.Mode == "replace" {
		if !result.Replaceable || r.Path != "" || r.ExportValues {
			return result, csvcore.ErrDraft
		}
		ext = extension
	}
	write := func(out io.Writer) error {
		if ext == ".xlsx" {
			if r.ExportValues {
				return xlsx.WriteTable(out, plan.Walk)
			}
			if !result.Workbook || len(r.Shape) > 0 {
				return errors.New("workbook structure edits require a values-only CSV copy")
			}
			changes := make([]xlsx.CellChange, len(r.Changes))
			for i, c := range r.Changes {
				changes[i] = xlsx.CellChange{Row: c.Row, Column: c.Column, Value: c.Value}
			}
			size := meta.SizeBytes
			if l.ranges != nil {
				size = l.ranges.Size()
			} else {
				size = base.Size()
			}
			return xlsx.WriteEditedWorkbook(ctx, out, src, size, l.workbook.ranges, changes)
		}
		if store == nil && len(r.Shape) == 0 {
			return index.WritePatched(ctx, out, src, meta, r.Changes)
		}
		if store != nil {
			delimiter := ','
			if ext == ".tsv" {
				delimiter = '\t'
			}
			return plan.WriteCSV(out, delimiter, false, false)
		}
		return plan.WriteCSV(out, meta.Dialect.Delimiter, meta.LineEnding.Name == csvcore.LineEndingCRLF, meta.Encoding.Name == csvcore.EncodingUTF8BOM || meta.Dialect.UTF8BOM)
	}
	if r.Mode == "replace" {
		result.Backup, err = csvcore.ReplaceWithBackup(ctx, path, file, write, check)
		if err == nil {
			result.Value = path
			m.markLargeStale(s.ID, l, r.Generation)
		}
		return result, err
	}
	if r.Mode != "" || !filepath.IsAbs(r.Path) || (ext != ".csv" && ext != ".tsv" && ext != ".xlsx") {
		return result, errors.New("provide a new absolute .csv, .tsv or .xlsx path")
	}
	beforePublish := func() error {
		if err := m.CheckMaterializationPaths(r.Path); err != nil {
			return err
		}
		return check()
	}
	if err = csvcore.SaveEditCopy(r.Path, write, beforePublish); err != nil {
		return result, err
	}
	result.Value = r.Path
	return result, nil
}

// A private immutable snapshot gets its own generation, index and queries. It
// never enters the persistent cache or replaces the session being edited.
func (m *Manager) openEditSnapshot(ctx context.Context, plan *csvcore.EditRows, header bool, check func() error) (*Session, error) {
	f, err := os.CreateTemp("", "opencsv-query-*.csv")
	if err != nil {
		return nil, err
	}
	path := f.Name()
	owned := false
	defer func() {
		f.Close()
		if !owned {
			os.Remove(path)
		}
	}()
	if err = plan.WriteCSV(f, ',', false, false); err != nil {
		return nil, err
	}
	if err = check(); err != nil {
		return nil, err
	}
	base, err := f.Stat()
	if err != nil {
		return nil, err
	}
	delim := ','
	options := csvcore.OpenOptions{PreviewRows: 160, HasHeader: &header, Delimiter: &delim, DelimiterName: "comma"}
	doc, index, err := csvcore.ReadProgressivePreview(ctx, f, path, base.Size(), options)
	if err != nil {
		return nil, err
	}
	l := &largeReadSession{base: base, snapshot: base, index: index, options: options, windows: newWindowEpoch()}
	session, err := m.admitLarge(ctx, path, "Draft.csv", SourceUpload, doc, l, index.Complete)
	owned = err == nil
	return session, err
}

func (result EditResult) readPage(r LargeEditRequest, plan *csvcore.EditRows, check func() error) (EditResult, error) {
	if r.Path != "" || r.Mode != "" || r.Cell != nil && r.Page != nil {
		return result, csvcore.ErrDraft
	}
	if r.Cell != nil {
		row, err := plan.Record(r.Cell.Row)
		if err != nil {
			return result, err
		}
		if r.Cell.Col < 0 || r.Cell.Col >= max(plan.Width, len(row)) {
			return result, csvcore.ErrDraft
		}
		v := cellValue(row, r.Cell.Col)
		if len(v) > 65536 || strings.ContainsAny(v, "\r\x00") {
			return result, errors.New("cell exceeds editor limits or contains CR/NUL")
		}
		result.Value = v
	} else {
		start, col := r.Page.Row, r.Page.Col
		if start < 0 || start >= plan.Rows || col < 0 || col >= 16384 {
			return result, csvcore.ErrDraft
		}
		for i := start; i < min(start+10, plan.Rows); i++ {
			row, err := plan.Record(i)
			if err != nil {
				return result, err
			}
			result.Width = max(result.Width, len(row))
			values := make([]string, 0, 6)
			for j := col; j < min(col+6, len(row)); j++ {
				v := row[j]
				if len(v) > 65536 || strings.ContainsAny(v, "\r\x00") {
					return result, errors.New("page contains a cell exceeding editor limits")
				}
				values = append(values, v)
			}
			result.Rows = append(result.Rows, values)
		}
	}
	return result, check()
}
