package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestCSVFixtureMatchesExistingGenerator(t *testing.T) {
	for _, columns := range []int{2, 12, 16, 32} {
		var expected, actual bytes.Buffer
		if err := csvcore.GenerateSynthetic(&expected, 10000, columns); err != nil {
			t.Fatal(err)
		}
		if err := writeSyntheticFixture(context.Background(), &actual, 10000, columns, nil); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(actual.Bytes(), expected.Bytes()) {
			t.Fatalf("fixture bytes changed at %d columns", columns)
		}
	}
}

func TestCSVFixtureCancellationAndOwnedCleanup(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	root := t.TempDir()
	path := filepath.Join(root, "C10.csv")
	if _, err := generateC10(ctx, path); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation: %v", err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("cancelled generation retained files: %v %v", entries, err)
	}
	if err := os.WriteFile(path, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := generateC10(context.Background(), path); err == nil {
		t.Fatal("generator overwrote an existing file")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "original" {
		t.Fatalf("original changed: %s %v", data, err)
	}
	if err := writeSyntheticFixture(context.Background(), failingFixtureWriter{}, 10000, 16, nil); err == nil {
		t.Fatal("write failure was ignored")
	}
}

type failingFixtureWriter struct{}

func (failingFixtureWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }
