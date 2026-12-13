package csvcore

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestEditRowsDifferential(t *testing.T) {
	ctx := context.Background()
	var input bytes.Buffer
	records := make([][]string, 300)
	w := csv.NewWriter(&input)
	for i := range records {
		records[i] = []string{fmt.Sprint(i), "hé,好", "x\ny", "abc"}
		if err := w.Write(records[i]); err != nil {
			t.Fatal(err)
		}
	}
	w.Flush()
	meta := FileMetadata{SizeBytes: int64(input.Len()), Dialect: Dialect{Delimiter: ','}}
	idx, err := BuildProgressiveIndex(ctx, io.NopCloser(bytes.NewReader(input.Bytes())), meta, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rng := rand.New(rand.NewSource(43))
	for trial := 0; trial < 40; trial++ {
		expected := make([][]string, len(records))
		for i, r := range records {
			expected[i] = append([]string(nil), r...)
		}
		var shape []Splice
		for step := 0; step < 40; step++ {
			width := len(expected[0])
			row := rng.Intn(2) == 0
			n, axis := width, "column"
			if row {
				n, axis = len(expected), "row"
			}
			remove := n > 1 && rng.Intn(2) == 0
			at := rng.Intn(n + 1)
			if remove {
				at = rng.Intn(n)
			}
			shape = append(shape, Splice{Axis: axis, At: at, Remove: remove})
			if row {
				if remove {
					expected = append(expected[:at], expected[at+1:]...)
				} else {
					expected = append(expected[:at], append([][]string{make([]string, width)}, expected[at:]...)...)
				}
			} else {
				for i, r := range expected {
					if remove {
						expected[i] = append(r[:at], r[at+1:]...)
					} else {
						expected[i] = append(r[:at], append([]string{""}, r[at:]...)...)
					}
				}
			}
		}
		patches := []CellPatch{{0, 0, "\"α\""}, {len(expected) - 1, len(expected[0]) - 1, "\nlast"}}
		for _, p := range patches {
			expected[p.Row][p.Column] = p.Value
		}
		plan, err := NewEditRows(ctx, idx, bytes.NewReader(input.Bytes()), nil, meta, shape, patches)
		if err != nil {
			t.Fatal(trial, err)
		}
		var out bytes.Buffer
		if err = plan.WriteCSV(&out, '\t', true, true); err != nil {
			t.Fatal(err)
		}
		r := csv.NewReader(strings.NewReader(strings.TrimPrefix(out.String(), "\ufeff")))
		r.Comma = '\t'
		got, err := r.ReadAll()
		if err != nil || !reflect.DeepEqual(got, expected) {
			t.Fatalf("trial %d: %v shape %v", trial, err, shape)
		}
	}
}

func TestEditRowsReplaceFailure(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "source.csv")
	if err := os.WriteFile(path, []byte("original"), 0640); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fail := errors.New("injected failure")
	for _, stage := range []int{0, 1, 2, 3} {
		n := 0
		_, err = ReplaceWithBackup(context.Background(), path, f, func(w io.Writer) error {
			if _, err := io.WriteString(w, "update"); err != nil {
				return err
			}
			if stage == 0 {
				return fail
			}
			return nil
		}, func() error {
			n++
			if n == stage {
				return fail
			}
			return nil
		})
		if !errors.Is(err, fail) {
			t.Fatal(stage, err)
		}
		b, err := os.ReadFile(path)
		if err != nil || string(b) != "original" {
			t.Fatal(stage, string(b), err)
		}
		if names, err := os.ReadDir(dir); err != nil || len(names) != 1 {
			t.Fatal(names, err)
		}
	}
}

func TestEditRowsRejectUnsafeReplacement(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "test.csv")
	if err := os.WriteFile(path, []byte("source"), 0600); err != nil {
		t.Fatal(err)
	}
	src, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	link := filepath.Join(dir, "alias.csv")
	if err = os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	write := func(dst io.Writer) error { _, err := io.WriteString(dst, "new"); return err }
	check := func() error { return nil }
	if _, err = ReplaceWithBackup(context.Background(), link, src, write, check); !errors.Is(err, ErrIndexSourceChanged) {
		t.Fatal("symlink", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if _, err = ReplaceWithBackup(ctx, path, src, func(dst io.Writer) error { cancel(); return write(dst) }, check); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation", err)
	}
	if err = os.Chmod(path, 0400); err != nil {
		t.Fatal(err)
	}
	if _, err = ReplaceWithBackup(context.Background(), path, src, write, check); !errors.Is(err, os.ErrPermission) {
		t.Fatal("read-only", err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "source" {
		t.Fatal(string(b), err)
	}
	if names, err := os.ReadDir(dir); err != nil || len(names) != 2 {
		t.Fatal(names, err)
	}
}

func TestEditRowsInvalidOperations(t *testing.T) {
	ctx := context.Background()
	const data = "id,value\n1,a\n"
	meta := FileMetadata{SizeBytes: int64(len(data)), Dialect: Dialect{Delimiter: ','}}
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(data)), meta, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, shape := range [][]Splice{
		{{Axis: "x"}}, {{Axis: "column", At: -1}}, {{Axis: "row", At: 2, Remove: true}}, {{Axis: "column", At: 2, Remove: true}},
		{{Axis: "row", Remove: true}, {Axis: "row", Remove: true}}, {{Axis: "column", Remove: true}, {Axis: "column", Remove: true}},
		make([]Splice, 129),
	} {
		if _, err = NewEditRows(ctx, index, strings.NewReader(data), nil, meta, shape, nil); !errors.Is(err, ErrDraft) {
			t.Fatal(shape, err)
		}
	}
	for _, edits := range [][]CellPatch{
		{{1, 0, "x"}, {1, 0, "y"}}, {{2, 0, "x"}}, {{1, -1, "x"}}, {{1, 1, strings.Repeat("a", 65537)}}, {{1, 1, "\x00"}}, make([]CellPatch, 10001),
	} {
		if _, err = NewEditRows(ctx, index, strings.NewReader(data), nil, meta, nil, edits); !errors.Is(err, ErrDraft) {
			t.Fatal("invalid edits accepted", err)
		}
	}
}

func TestEditRowsCompetingReplacements(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "source.csv")
	if err := os.WriteFile(path, []byte("original"), 0640); err != nil {
		t.Fatal(err)
	}
	src, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	type result struct {
		value, backup string
		err           error
	}
	results := make(chan result, 2)
	for _, text := range []string{"first", "second"} {
		go func(value string) {
			backup, err := ReplaceWithBackup(context.Background(), path, src, func(w io.Writer) error {
				_, err := io.WriteString(w, value)
				return err
			}, func() error { return nil })
			results <- result{value, backup, err}
		}(text)
	}
	winner, loser := <-results, <-results
	if winner.err != nil {
		winner, loser = loser, winner
	}
	if winner.err != nil || !errors.Is(loser.err, ErrIndexSourceChanged) || loser.backup != "" {
		t.Fatal(winner, loser)
	}
	for file, want := range map[string]string{path: winner.value, winner.backup: "original"} {
		data, err := os.ReadFile(file)
		if err != nil || string(data) != want {
			t.Fatal(file, string(data), err)
		}
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 2 {
		t.Fatal(files, err)
	}
}
