package queryview

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

func TestValuesFullPagingAndLiteralSearch(t *testing.T) {
	ctx := context.Background()
	s, err := NewValues(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	oracle := make([]string, 20006)
	copy(oracle, []string{"", "A", "a", "零\x00值", "ALPHA%_", "äÖ"})
	for i := 6; i < len(oracle); i++ {
		oracle[i] = fmt.Sprintf("v-%06d", i)
	}
	for repeat := 0; repeat < 2; repeat++ {
		for _, value := range oracle {
			if err := s.Append(ctx, value); err != nil {
				t.Fatal(err)
			}
		}
	}
	stats, err := s.Publish(ctx)
	if err != nil || stats.Rows != 2*int64(len(oracle)) || stats.Distinct != int64(len(oracle)) {
		t.Fatalf("stats=%+v err=%v", stats, err)
	}
	var after int64
	seen := 0
	for {
		page, err := s.Page(ctx, after, 137, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range page.Values {
			if item.ID != int64(seen+1) || item.Value != oracle[seen] || item.Count != 2 || item.Blank != (seen == 0) {
				t.Fatalf("row %d: %+v", seen, item)
			}
			seen++
		}
		if !page.HasMore {
			break
		}
		if page.Next <= after {
			t.Fatal("cursor did not advance")
		}
		after = page.Next
	}
	if seen != len(oracle) {
		t.Fatalf("seen=%d", seen)
	}
	for _, cursor := range []int64{138, 275} {
		page, err := s.PageDirection(ctx, cursor, 137, "", true)
		if err != nil || len(page.Values) != 137 || page.HasMore != (cursor > 138) || page.Next != cursor-1 {
			t.Fatalf("reverse cursor %d: %+v %v", cursor, page, err)
		}
		for index, item := range page.Values {
			want := cursor - 137 + int64(index)
			if item.ID != want || item.Value != oracle[want-1] {
				t.Fatalf("reverse item: %+v, want ID %d", item, want)
			}
		}
	}
	page, err := s.PageDirection(ctx, 6, 1, "a", true)
	if err != nil || len(page.Values) != 1 || page.Values[0].Value != "ALPHA%_" || !page.HasMore {
		t.Fatalf("reverse search: %+v %v", page, err)
	}
	for query, value := range map[string]string{"alpha%_": "ALPHA%_", "Äö": "äÖ", "\x00": "零\x00值", "' OR 1=1 --": ""} {
		page, err := s.Page(ctx, 0, 200, query)
		if err != nil {
			t.Fatal(err)
		}
		if value == "" && len(page.Values) != 0 || value != "" && (len(page.Values) != 1 || page.Values[0].Value != value) {
			t.Fatalf("query %q: %+v", query, page)
		}
	}
	dir := s.dir
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("scratch retained: %v", err)
	}
}

func TestValuesFailedBatchPreservesCommittedCounts(t *testing.T) {
	ctx := context.Background()
	s, err := NewValues(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	_ = s.Append(ctx, "good")
	_, _ = s.Publish(ctx)
	_, err = s.db.Exec("CREATE TRIGGER fail BEFORE INSERT ON items WHEN NEW.value=x'626164' BEGIN SELECT RAISE(ABORT, 'forced'); END")
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Append(ctx, "good")
	_ = s.Append(ctx, "bad")
	if _, err := s.Publish(ctx); err == nil {
		t.Fatal("failure not injected")
	}
	page, err := s.Page(ctx, 0, 10, "")
	if err != nil || page.Rows != 1 || len(page.Values) != 1 || page.Values[0].Count != 1 {
		t.Fatalf("failed transaction changed prefix: %+v %v", page, err)
	}
	_, _ = s.db.Exec("DROP TRIGGER fail")
	if stats, err := s.Publish(ctx); err != nil || stats.Rows != 3 || stats.Distinct != 2 {
		t.Fatalf("retry: %+v %v", stats, err)
	}
}

func TestValuesBoundsCancellationAndConcurrentPages(t *testing.T) {
	ctx := context.Background()
	s, err := NewValues(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.gate <- struct{}{}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	started := time.Now()
	if _, err := s.Page(cancelled, 0, 10, ""); !errors.Is(err, context.Canceled) || time.Since(started) > time.Second {
		t.Fatalf("cancelled page: %v", err)
	}
	<-s.gate
	if _, err := s.Page(ctx, 0, MaxValuePage+1, ""); err == nil {
		t.Fatal("unbounded page")
	}
	done := make(chan error, 1)
	go func() {
		for range 50 {
			page, err := s.Page(ctx, 0, 100, "")
			if err != nil {
				done <- err
				return
			}
			for _, item := range page.Values {
				if item.Count != 1 || item.ID > page.Rows {
					done <- errors.New("uncommitted value exposed")
					return
				}
			}
		}
		done <- nil
	}()
	for i := range 2048 {
		if err := s.Append(ctx, fmt.Sprint(i)); err != nil {
			t.Fatal(err)
		}
	}
	_, _ = s.Publish(ctx)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		_ = s.Append(ctx, fmt.Sprint(i)+strings.Repeat("x", MaxValuePageBytes/2))
	}
	_, _ = s.Publish(ctx)
	page, err := s.Page(ctx, 2048, 200, "")
	if err != nil || len(page.Values) != 1 || !page.HasMore || page.Next != 2049 {
		t.Fatalf("bounded page: %+v %v", page.ValueStats, err)
	}
}
