package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

// CellPatch uses zero-based source coordinates, including the header.
type CellPatch struct {
	Row    int    `json:"row"`
	Column int    `json:"column"`
	Value  string `json:"value"`
}

type patchRecord struct {
	raw    []byte
	values []string
	starts []int
	offset int64
}

// Keep original bytes (including skipped blank lines, BOM and embedded CRLF).
// FieldPos reports physical line and byte column in the unnormalized input.
func (index ProgressiveIndex) patchRecord(src io.ReaderAt, meta FileMetadata, row int) (patchRecord, error) {
	var rec patchRecord
	if !index.Complete || row < 0 || row >= index.Rows || ValidateProgressiveMetadata(meta) != nil {
		return rec, ErrProgressiveFormat
	}
	start, err := index.offset(row)
	if err != nil {
		return rec, err
	}
	end := index.IndexedBytes
	if row+1 < index.Rows {
		end, err = index.offset(row + 1)
		if err != nil {
			return rec, err
		}
	}
	if start < 0 || end <= start || end > index.SizeBytes || end-start > MaxProgressiveWindowBytes {
		return rec, ErrIndexWindowLimit
	}
	input := io.NewSectionReader(src, start, end-start)
	if row == 0 {
		n, err := skipProgressiveBOM(input, meta)
		if err != nil {
			return rec, err
		}
		start += n
	}
	raw := make([]byte, end-start)
	if _, err = io.ReadFull(input, raw); err != nil {
		return rec, err
	}
	reader := csv.NewReader(bytes.NewReader(raw))
	reader.Comma = meta.Dialect.Delimiter
	values, err := reader.Read()
	if err != nil {
		return rec, err
	}
	raw = raw[:reader.InputOffset()]
	if bytes.HasSuffix(raw, []byte("\n")) {
		raw = bytes.TrimSuffix(raw, []byte("\n"))
		raw = bytes.TrimSuffix(raw, []byte("\r"))
	}
	starts := make([]int, len(values))
	line, base := 1, 0
	for i := range values {
		l, c := reader.FieldPos(i)
		for line < l {
			n := bytes.IndexByte(raw[base:], '\n')
			if n < 0 {
				return rec, ErrIndexSourceChanged
			}
			base += n + 1
			line++
		}
		starts[i] = base + c - 1
		if starts[i] > len(raw) {
			return rec, ErrIndexSourceChanged
		}
	}
	return patchRecord{raw, values, starts, start}, nil
}

func (index ProgressiveIndex) PatchValue(src io.ReaderAt, meta FileMetadata, row, column int) (string, error) {
	rec, err := index.patchRecord(src, meta, row)
	if err != nil {
		return "", err
	}
	if column < 0 || column >= len(rec.values) {
		return "", ErrCellPage
	}
	return rec.values[column], nil
}

// WritePatched copies untouched spans directly from the source. Only a single
// affected record and the bounded patch list need to fit in memory.
func (index ProgressiveIndex) WritePatched(ctx context.Context, dst io.Writer, src io.ReaderAt, meta FileMetadata, changes []CellPatch) error {
	patches := append([]CellPatch(nil), changes...)
	sort.Slice(patches, func(i, j int) bool {
		if patches[i].Row != patches[j].Row {
			return patches[i].Row < patches[j].Row
		}
		return patches[i].Column < patches[j].Column
	})
	var cursor int64
	copyTo := func(end int64) error {
		if end < cursor {
			return ErrIndexSourceChanged
		}
		_, err := io.CopyN(dst, io.NewSectionReader(contextReaderAt{ctx: ctx, source: src}, cursor, end-cursor), end-cursor)
		return err
	}
	var rec patchRecord
	for i, p := range patches {
		if err := ctx.Err(); err != nil {
			return err
		}
		if i == 0 || patches[i-1].Row != p.Row {
			var err error
			rec, err = index.patchRecord(src, meta, p.Row)
			if err != nil {
				return err
			}
		} else if patches[i-1].Column == p.Column {
			return errors.New("duplicate cell edit")
		}
		if p.Column < 0 || p.Column >= len(rec.values) || !utf8.ValidString(p.Value) || strings.ContainsAny(p.Value, "\r\x00") {
			return ErrCellPage
		}
		start, end := rec.starts[p.Column], len(rec.raw)
		if p.Column+1 < len(rec.starts) {
			end = rec.starts[p.Column+1] - 1
		}
		if end < start {
			return ErrIndexSourceChanged
		}
		if err := copyTo(rec.offset + int64(start)); err != nil {
			return err
		}
		value := p.Value
		if meta.LineEnding.Name == LineEndingCRLF {
			value = strings.ReplaceAll(value, "\n", "\r\n")
		}
		if value == "" || strings.ContainsRune(value, meta.Dialect.Delimiter) || strings.ContainsAny(value, "\n\"") || (start < end && rec.raw[start] == '"') {
			value = "\"" + strings.ReplaceAll(value, "\"", "\"\"") + "\""
		}
		if _, err := io.WriteString(dst, value); err != nil {
			return err
		}
		cursor = rec.offset + int64(end)
	}
	return copyTo(index.SizeBytes)
}

// SavePatchedCopy publishes the completed copy without replacing any existing
// entry. Revalidate the source after the last potentially long disk operation.
func (index ProgressiveIndex) SavePatchedCopy(ctx context.Context, path string, src io.ReaderAt, meta FileMetadata, changes []CellPatch, check func() error) error {
	return SaveEditCopy(path, func(out io.Writer) error { return index.WritePatched(ctx, out, src, meta, changes) }, check)
}

func SaveEditCopy(path string, write func(io.Writer) error, check func() error) error {
	if _, err := os.Lstat(path); err == nil {
		return os.ErrExist
	} else if !os.IsNotExist(err) {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".opencsv-edit-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err = write(tmp); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = check(); err != nil {
		return err
	}
	// A concurrent creator must never be overwritten, even after the initial check.
	if err = os.Link(tmp.Name(), path); err != nil {
		return err
	}
	syncParentDir(path)
	return nil
}

// Serialize in-process replacements, including the final source-version check.
var replaceMu sync.Mutex

// ReplaceWithBackup stages the output and an independent, byte-exact original.
// Never rename before the backup is durable and the source has been rechecked.
func ReplaceWithBackup(ctx context.Context, path string, src *os.File, write func(io.Writer) error, check func() error) (string, error) {
	info, err := src.Stat()
	if err != nil {
		return "", err
	}
	if info.Mode().Perm()&0222 == 0 {
		return "", os.ErrPermission
	}
	validate := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entry, err := os.Lstat(path)
		if err != nil || !entry.Mode().IsRegular() || !os.SameFile(info, entry) {
			return ErrIndexSourceChanged
		}
		return check()
	}
	if err = validate(); err != nil {
		return "", err
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".opencsv-replace-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err = write(tmp); err != nil {
		return "", err
	}
	if err = tmp.Chmod(info.Mode().Perm()); err != nil {
		return "", err
	}
	if err = tmp.Sync(); err != nil {
		return "", err
	}
	if err = tmp.Close(); err != nil {
		return "", err
	}
	replaceMu.Lock()
	defer replaceMu.Unlock()
	if err = validate(); err != nil {
		return "", err
	}
	prefix := filepath.Base(path)
	if len(prefix) > 140 {
		prefix = "opencsv"
	}
	backup, err := os.CreateTemp(dir, prefix+".backup-*"+filepath.Ext(path))
	if err != nil {
		return "", err
	}
	keep := false
	defer func() {
		backup.Close()
		if !keep {
			os.Remove(backup.Name())
		}
	}()
	if _, err = io.CopyN(backup, io.NewSectionReader(contextReaderAt{ctx: ctx, source: src}, 0, info.Size()), info.Size()); err != nil {
		return "", err
	}
	if err = backup.Sync(); err != nil {
		return "", err
	}
	if err = backup.Close(); err != nil {
		return "", err
	}
	parent, err := os.Open(dir)
	if err != nil {
		return "", err
	}
	defer parent.Close()
	if err = parent.Sync(); err != nil {
		return "", err
	}
	if err = validate(); err != nil {
		return "", err
	}
	if err = os.Rename(tmp.Name(), path); err != nil {
		return "", err
	}
	keep = true
	syncParentDir(path)
	return backup.Name(), nil
}
