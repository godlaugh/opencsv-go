package document

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeEditCopyAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	path := writeLargeTestCSV(t, dir, "source.csv", 170000, "\n")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	open := func() (*Manager, LargeEditRequest) {
		cache, err := NewPersistentCache(filepath.Join(dir, "cache"), 512<<20)
		if err != nil {
			t.Fatal(err)
		}
		m := NewManager()
		m.SetPersistentCache(cache)
		s, err := m.OpenPath(path, SourceFile, "source.csv", csvcore.OpenOptions{PreviewRows: 160})
		if err != nil {
			t.Fatal(err)
		}
		idx := waitForIndexReady(t, m, s.ID)
		if idx.EditVersion == "" {
			t.Fatal("missing edit version")
		}
		return m, LargeEditRequest{DocumentID: s.ID, Generation: idx.Generation, Version: idx.EditVersion}
	}
	m, r := open()
	ctx := context.Background()
	r.Cell = &Cell{Row: 170000, Col: 3}
	old, err := m.EditLargeCopy(ctx, r)
	if err != nil || old != "payload-row-169999-padding-abcdefghij-0123456789" {
		t.Fatalf("%q %v", old, err)
	}
	m.CloseAll()
	m, r2 := open()
	defer m.CloseAll()
	if r.Version != r2.Version {
		t.Fatal("version changed on unmodified restart")
	}
	wrong := r2
	wrong.Version = "stale"
	wrong.Cell = r.Cell
	if _, err = m.EditLargeCopy(ctx, wrong); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("accepted stale draft version")
	}
	r2.Path = filepath.Join(dir, "copy.csv")
	r2.Changes = []csvcore.CellPatch{{Row: 170000, Column: 3, Value: "new,value"}}
	if _, err = m.EditLargeCopy(ctx, r2); err != nil {
		t.Fatal(err)
	}
	out, err := os.ReadFile(r2.Path)
	if err != nil || !bytes.Equal(out, bytes.Replace(before, []byte(old), []byte("\"new,value\""), 1)) {
		t.Fatalf("copy mismatch: %v", err)
	}
	for _, target := range []string{path, r2.Path} {
		r2.Path = target
		if _, err = m.EditLargeCopy(ctx, r2); !errors.Is(err, os.ErrExist) {
			t.Fatalf("overwrite: %v", err)
		}
	}
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(original, before) {
		t.Fatal("source modified")
	}
	r2.Path = filepath.Join(dir, "failed.csv")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = m.EditLargeCopy(cancelled, r2); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	r2.Changes[0].Column = 999
	if _, err = m.EditLargeCopy(ctx, r2); err == nil {
		t.Fatal("invalid column accepted")
	}
	r2.Changes[0].Column = 3
	if err = os.WriteFile(path, []byte("replaced"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = m.EditLargeCopy(ctx, r2); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal(err)
	}
	if _, err = os.Stat(r2.Path); !os.IsNotExist(err) {
		t.Fatal("failed save published")
	}
	if names, _ := filepath.Glob(filepath.Join(dir, ".opencsv-edit-*")); len(names) != 0 {
		t.Fatal(names)
	}
}
