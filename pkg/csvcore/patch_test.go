package csvcore

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWritePatchedPreservesRawSpans(t *testing.T) {
	const bom = "\xef\xbb\xbf"
	const input = bom + "name,note,tail\r\n\r\n\"甲\",\"hello\r\n\"\"world\"\"\",\r\nend,plain,33"
	meta := FileMetadata{SizeBytes: int64(len(input)), Encoding: EncodingInfo{Name: EncodingUTF8BOM}, Dialect: Dialect{Delimiter: ','}, LineEnding: LineEndingInfo{Name: LineEndingCRLF}}
	ctx := context.Background()
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(input)), meta, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	src := strings.NewReader(input)
	if v, err := index.PatchValue(src, meta, 1, 1); err != nil || v != "hello\n\"world\"" {
		t.Fatalf("%q %v", v, err)
	}
	var dst bytes.Buffer
	changes := []CellPatch{{2, 2, ""}, {1, 2, "a,b"}, {0, 0, "new"}, {1, 0, "乙"}, {2, 1, "one\n\"two\""}}
	if err := index.WritePatched(ctx, &dst, src, meta, changes); err != nil {
		t.Fatal(err)
	}
	const want = bom + "new,note,tail\r\n\r\n\"乙\",\"hello\r\n\"\"world\"\"\",\"a,b\"\r\nend,\"one\r\n\"\"two\"\"\",\"\""
	if dst.String() != want {
		t.Fatalf("got %q want %q", dst.String(), want)
	}
	for _, bad := range [][]CellPatch{{{0, 3, "x"}}, {{3, 0, "x"}}, {{1, 1, "x"}, {1, 1, "y"}}, {{1, 0, "\r"}}} {
		if err := index.WritePatched(ctx, io.Discard, src, meta, bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
}

func TestWritePatchedPublicationRace(t *testing.T) {
	const input = "a,b\n1,2\n"
	ctx := context.Background()
	meta := FileMetadata{SizeBytes: int64(len(input)), Dialect: Dialect{Delimiter: ','}}
	index, err := BuildProgressiveIndex(ctx, io.NopCloser(strings.NewReader(input)), meta, ProgressiveIndexOptions{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "copy.csv")
	save := func(check func() error) error {
		return index.SavePatchedCopy(ctx, path, strings.NewReader(input), meta, []CellPatch{{1, 0, "3"}}, check)
	}
	if err = save(func() error { return ErrIndexSourceChanged }); !errors.Is(err, ErrIndexSourceChanged) {
		t.Fatal(err)
	}
	if err = save(func() error { return os.WriteFile(path, []byte("winner"), 0600) }); !errors.Is(err, os.ErrExist) {
		t.Fatal(err)
	}
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "winner" {
		t.Fatalf("%q %v", b, err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatalf("%v %v", files, err)
	}
}
