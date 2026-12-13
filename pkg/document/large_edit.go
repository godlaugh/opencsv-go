package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

// Bind recovery to the local file version and parser, independently of whether
// the optional persistent index cache is enabled.
func editVersion(s *Session) string {
	l := s.large
	if s.SourceKind != SourceFile || l.ranges != nil || l.workbook != nil || l.normalized != nil || l.base == nil || csvcore.ValidateProgressiveMetadata(s.Document.Metadata) != nil {
		return ""
	}
	return hashCanonicalJSON("csv-edits-v1", []any{s.WorkingPath, l.base.Size(), l.base.ModTime().UnixNano(), fileChangeID(l.base), s.Document.Metadata.Dialect.Delimiter, s.Document.Metadata.Encoding.Name})
}

type LargeEditRequest struct {
	DocumentID string              `json:"documentId"`
	Generation uint64              `json:"generation"`
	Version    string              `json:"version"`
	Cell       *Cell               `json:"cell,omitempty"`
	Path       string              `json:"path,omitempty"`
	Changes    []csvcore.CellPatch `json:"changes,omitempty"`
}

// EditLargeCopy reads a complete original field or publishes a separate copy.
// The live document, query results and shared offsets remain immutable.
func (m *Manager) EditLargeCopy(ctx context.Context, r LargeEditRequest) (string, error) {
	m.mu.Lock()
	s := m.sessions[r.DocumentID]
	if s == nil || s.large == nil || s.large.closing || s.large.restarting ||
		s.LargeRead.Generation != r.Generation || s.LargeRead.State != "ready" ||
		r.Version == "" || s.LargeRead.EditVersion != r.Version {
		m.mu.Unlock()
		return "", ErrIndexGeneration
	}
	l := s.large
	epoch, base, index, path, meta := l.windows, l.base, l.index, s.WorkingPath, s.Document.Metadata
	epoch.running.Add(1)
	m.mu.Unlock()
	defer epoch.running.Done()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(epoch.ctx, cancel)
	defer stop()
	if err := checkLargeVersion(path, nil, base); err != nil {
		return "", err
	}
	src, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer src.Close()
	check := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := epoch.ctx.Err(); err != nil {
			return err
		}
		return checkLargeVersion(path, src, base)
	}
	if err = check(); err != nil {
		return "", err
	}
	if r.Cell != nil && r.Path == "" && len(r.Changes) == 0 {
		v, err := index.PatchValue(src, meta, r.Cell.Row, r.Cell.Col)
		if err != nil {
			return "", err
		}
		if len(v) > 65536 || strings.ContainsAny(v, "\r\x00") {
			return "", errors.New("cell exceeds editor limits or contains CR/NUL")
		}
		return v, check()
	}
	ext := strings.ToLower(filepath.Ext(r.Path))
	if r.Cell != nil || !filepath.IsAbs(r.Path) || (ext != ".csv" && ext != ".tsv") || len(r.Changes) == 0 || len(r.Changes) > 1000 {
		return "", errors.New("provide 1–1000 edits and a new absolute .csv or .tsv path")
	}
	for _, p := range r.Changes {
		if len(p.Value) > 65536 {
			return "", errors.New("cell exceeds 64 KiB")
		}
	}
	beforePublish := func() error {
		// Even an absent destination can belong to another open large session.
		if err := m.CheckMaterializationPaths(r.Path); err != nil {
			return err
		}
		return check()
	}
	if err = index.SavePatchedCopy(ctx, r.Path, src, meta, r.Changes, beforePublish); err != nil {
		return "", err
	}
	return r.Path, nil
}
