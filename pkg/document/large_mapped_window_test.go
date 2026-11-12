package document

import (
	"context"
	"encoding/csv"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeMappedWindowOwnsOneSourceAndDetectsChanges(t *testing.T) {
	for _, mutation := range []string{"none", "modify", "truncate"} {
		t.Run(mutation, func(t *testing.T) {
			manager := largeTestManager(t)
			path := largeFilterFixture(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Mode: "sql", Expression: "category = 'group_1'"})
			if err != nil {
				t.Fatal(err)
			}
			waitView(t, manager, status.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
			created := make(chan *heldWindowReader, 2)
			opened := 0
			manager.windowSource = func(ctx context.Context, file *os.File) io.ReaderAt {
				opened++
				reader := &heldWindowReader{file: file, ctx: ctx, entered: make(chan struct{}), release: make(chan struct{})}
				created <- reader
				return reader
			}
			type result struct {
				window LargeViewWindow
				err    error
			}
			done := make(chan result, 1)
			go func() {
				window, err := manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 0, 160)
				done <- result{window, err}
			}()
			reader := <-created
			<-reader.entered
			switch mutation {
			case "modify":
				file, err := os.OpenFile(path, os.O_WRONLY, 0600)
				if err != nil {
					t.Fatal(err)
				}
				_, writeErr := file.WriteAt([]byte("ID"), 0)
				if err := errors.Join(writeErr, file.Close()); err != nil {
					t.Fatal(err)
				}
			case "truncate":
				if err := os.Truncate(path, 100); err != nil {
					t.Fatal(err)
				}
			}
			close(reader.release)
			select {
			case got := <-done:
				if opened != 1 {
					t.Fatal("mapped page reopened its source", opened)
				}
				if _, err := reader.file.Stat(); !errors.Is(err, os.ErrClosed) {
					t.Fatal("mapped page retained source descriptor", err)
				}
				if mutation != "none" {
					if !errors.Is(got.err, ErrLargeSourceStale) || len(got.window.Rows) != 0 {
						t.Fatal("changed source published values", got.err)
					}
					return
				}
				if got.err != nil || len(got.window.Rows) != 160 {
					t.Fatal(got.err, len(got.window.Rows))
				}
				for index, row := range got.window.Rows {
					source := 1 + index*4
					if got.window.SourceRows[index] != source || row[0] != strconv.Itoa(source) || row[1] != "group_1" || row[2] != largeTestValue {
						t.Fatal("mapped page changed cells/order", index, row)
					}
				}
			case <-time.After(time.Second):
				t.Fatal("mapped page did not join")
			}
		})
	}
}

func TestLargeMappedWindowKeepsDecodedBudgetAcrossRawPages(t *testing.T) {
	manager := largeTestManager(t)
	var data strings.Builder
	writer := csv.NewWriter(&data)
	_ = writer.Write([]string{"id", "value"})
	for row := 1; row <= 160; row++ {
		_ = writer.Write([]string{strconv.Itoa(row), "preview"})
	}
	value := strings.Repeat("\"", 400000)
	for row := 161; row <= 176; row++ {
		_ = writer.Write([]string{strconv.Itoa(row), value})
	}
	writer.Flush()
	path := filepath.Join(t.TempDir(), "quoted.csv")
	if err := os.WriteFile(path, []byte(data.String()), 0600); err != nil {
		t.Fatal(err)
	}
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	column := 0
	status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{
		Mode: "values", Column: &column, Values: []string{"161", "163", "165", "167", "169", "171"},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitView(t, manager, status.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
	window, err := manager.ReadLargeViewWindow(context.Background(), status.QueryIdentity, 0, 6)
	if err != nil || len(window.Rows) != 6 {
		t.Fatal("bounded raw-page split failed", err)
	}
	for index, row := range window.Rows {
		if row[0] != strconv.Itoa(161+2*index) || row[1] != value || window.SourceRows[index] != 161+2*index {
			t.Fatal("raw-page split changed values", index)
		}
	}
	current, err := manager.ClearLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	window, err = manager.ReadLargeViewWindow(context.Background(), current.QueryIdentity, 160, 11)
	if !errors.Is(err, csvcore.ErrIndexWindowLimit) || len(window.Rows) != 0 {
		t.Fatal("decoded budget exceeded or partial data published", err, len(window.Rows))
	}
}
