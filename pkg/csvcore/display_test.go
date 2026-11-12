package csvcore

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestDisplayBudgetAndFullHeaders(t *testing.T) {
	ctx := context.Background()
	store, err := NewRowStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	header := []string{"id", strings.Repeat("header", 2000)}
	if err := store.Append(ctx, header); err != nil {
		t.Fatal(err)
	}
	value := strings.Repeat("<&>\x00\u4e2d\U0001f680", 2000)
	for row := 0; row < 8; row++ {
		record := make([]string, 256)
		for col := range record {
			record[col] = value
		}
		if err := store.Append(ctx, record); err != nil {
			t.Fatal(err)
		}
	}
	index, err := store.Publish(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	headerOption := true
	doc, err := store.Preview(ctx, "wide.xlsx", OpenOptions{HasHeader: &headerOption})
	if err != nil || len(doc.Preview) < 2 || !reflect.DeepEqual(doc.Headers(), header) || len(doc.PreviewTruncated) < 257 {
		t.Fatal("preview", err)
	}
	encoded, err := json.Marshal(doc)
	if err != nil || len(encoded) > MaxProgressivePreviewJSONBytes || strings.Contains(string(encoded), header[1]) {
		t.Fatal("unbounded preview", len(encoded), err)
	}
	ids := DisplayRowRange(index, 1, 100)
	window, _, err := store.DisplayRows(ctx, index, ids, 256<<10)
	if err != nil || len(window.Rows) == 0 || len(window.Rows) >= len(ids) {
		t.Fatal("expected a partial display page", len(window.Rows), err)
	}
	encoded, err = json.Marshal(window)
	if err != nil || len(encoded) > 256<<10 {
		t.Fatal("window budget", len(encoded), err)
	}
	for row, values := range window.Rows {
		if window.SourceRows[row] != row+1 {
			t.Fatal(window.SourceRows)
		}
		for _, shown := range values {
			if !utf8.ValidString(shown) || !strings.HasSuffix(shown, "...") || !strings.HasPrefix(value, strings.TrimSuffix(shown, "...")) {
				t.Fatal("invalid prefix")
			}
		}
	}
	full, err := store.ReadRecord(ctx, index, 1)
	if err != nil || len(full) != 256 || full[255] != value {
		t.Fatal("display changed storage", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := store.DisplayRows(cancelled, index, ids, 256<<10); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
