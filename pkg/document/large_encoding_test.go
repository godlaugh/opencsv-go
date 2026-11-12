package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

func TestLargeEncodingReopenPreservesSourceAndInvalidatesViews(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ambiguous.csv")
	data := "id,label,payload\n" + strings.Repeat("1,\x80,"+strings.Repeat("x", 1100)+"\n", 10000)
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	before := hashSortSource(t, path)
	manager := largeTestManager(t)
	encoding, _ := csvcore.ParseOpenEncoding("latin1")
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{Encoding: encoding})
	if err != nil {
		t.Fatal(err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	ctx := context.Background()
	filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Query: "\u0080"})
	if err != nil {
		t.Fatal(err)
	}
	old := waitView(t, manager, filter.QueryIdentity, func(s LargeViewStatus) bool { return s.State == "ready" })
	if old.Rows != 10000 {
		t.Fatal(old)
	}
	for _, invalid := range []string{"unknown", "utf-8"} {
		if _, err = manager.ReopenLargeEncodingContext(ctx, session.ID, 1, invalid); err == nil {
			t.Fatal("invalid encoding accepted", invalid)
		}
		window, err := manager.ReadLargeViewWindow(ctx, old.QueryIdentity, 0, 1)
		if err != nil || window.Rows[0][1] != "\u0080" {
			t.Fatal("failed preview destroyed the prior readable view", window, err)
		}
	}
	updated, err := manager.ReopenLargeEncodingContext(ctx, session.ID, 1, "windows-1252")
	if err != nil || updated.ID != session.ID || updated.LargeRead.Generation != 2 || updated.Document.Metadata.Encoding.Name != csvcore.EncodingWindows1252 {
		t.Fatal(updated, err)
	}
	if _, err = manager.ReadLargeViewWindow(ctx, old.QueryIdentity, 0, 1); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("old view survived re-decoding", err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	view, err := manager.CurrentLargeView(session.ID, 2)
	if err != nil || view.Active {
		t.Fatal(view, err)
	}
	for start := 0; start < 10000; start += 160 {
		window, err := manager.ReadLargeViewWindow(ctx, view.QueryIdentity, start, min(160, 10000-start))
		if err != nil {
			t.Fatal(err)
		}
		for i, row := range window.Rows {
			if row[1] != "\u20ac" || window.SourceRows[i] != start+i+1 {
				t.Fatal("wrong decoded value or source coordinate", start, i, row)
			}
		}
	}
	if _, err = manager.ReopenLargeEncodingContext(ctx, session.ID, 1, "latin1"); !errors.Is(err, ErrIndexGeneration) {
		t.Fatal("stale encoding request accepted", err)
	}
	retried, err := manager.RetryIndexContext(ctx, session.ID, 2)
	if err != nil || retried.Document.Metadata.Encoding.Name != csvcore.EncodingWindows1252 {
		t.Fatal("retry lost override", retried, err)
	}
	waitIndexState(t, manager, session.ID, "ready")
	auto, err := manager.ReopenLargeEncodingContext(ctx, session.ID, 3, "auto")
	if err != nil || auto.Document.Metadata.Encoding.Confidence >= 0.9 {
		t.Fatal("automatic ambiguity became a confirmed override", auto, err)
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if hashSortSource(t, path) != before {
		t.Fatal("re-decoding modified source")
	}
}
