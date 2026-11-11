package queryview

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const MaxValuePage = 200
const MaxValuePageBytes = 1 << 20

type ValueItem struct {
	ID    int64  `json:"id"`
	Value string `json:"value"`
	Count int64  `json:"count"`
	Blank bool   `json:"blank"`
}

type ValueStats struct {
	Rows     int64 `json:"rows"`
	Distinct int64 `json:"distinct"`
}

type ValuePage struct {
	ValueStats
	Values  []ValueItem `json:"values"`
	Next    int64       `json:"next"`
	HasMore bool        `json:"hasMore"`
}

// ValueStore incrementally counts exact byte strings in bounded SQLite storage.
// Append/Publish have one writer; Page is concurrent. IDs are the first-seen row
// ordinal, so new batches never reorder existing pages as their counts change.
type ValueStore struct {
	dir     string
	db      *sql.DB
	gate    chan struct{}
	stats   ValueStats
	pending map[string]*ValueItem
	bytes   int
	rows    int64
	closed  bool
}

func NewValues(ctx context.Context, root string) (_ *ValueStore, err error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "opencsv-values-*")
	if err != nil {
		return nil, err
	}
	s := &ValueStore{dir: dir, gate: make(chan struct{}, 1), pending: make(map[string]*ValueItem)}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	s.db, err = sql.Open("sqlite", filepath.Join(dir, "values.sqlite"))
	if err != nil {
		return nil, err
	}
	s.db.SetMaxOpenConns(1)
	for _, statement := range []string{
		"PRAGMA journal_mode=TRUNCATE", "PRAGMA synchronous=OFF", "PRAGMA temp_store=FILE",
		"PRAGMA mmap_size=0", fmt.Sprintf("PRAGMA cache_size=-%d", CacheKiB),
		"CREATE TABLE items (id INTEGER PRIMARY KEY, value BLOB NOT NULL UNIQUE, folded BLOB NOT NULL, count INTEGER NOT NULL)",
	} {
		if _, err = s.db.ExecContext(ctx, statement); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *ValueStore) Append(ctx context.Context, value string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.rows++
	if item := s.pending[value]; item != nil {
		item.Count++
	} else {
		s.pending[value] = &ValueItem{ID: s.rows, Value: value, Count: 1}
		s.bytes += len(value) + 64
	}
	if s.bytes >= 1<<20 || len(s.pending) >= 1024 {
		_, err := s.Publish(ctx)
		return err
	}
	return nil
}

func (s *ValueStore) lock(ctx context.Context) error {
	select {
	case s.gate <- struct{}{}:
		if s.closed {
			<-s.gate
			return errors.New("value index is closed")
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *ValueStore) Publish(ctx context.Context) (ValueStats, error) {
	if err := s.lock(ctx); err != nil {
		return ValueStats{}, err
	}
	defer func() { <-s.gate }()
	if len(s.pending) == 0 {
		return s.stats, ctx.Err()
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return s.stats, err
	}
	defer tx.Rollback()
	// At most 1 MiB/1,024 distinct pending values; aggregation avoids one SQL
	// operation per repeated cell. RETURNING distinguishes new first-seen IDs.
	stmt, err := tx.PrepareContext(ctx, "INSERT INTO items(id,value,folded,count) VALUES(?,?,?,?) ON CONFLICT(value) DO UPDATE SET count=count+excluded.count RETURNING id")
	if err != nil {
		return s.stats, err
	}
	defer stmt.Close()
	next := s.stats
	for _, item := range s.pending {
		var id int64
		err := stmt.QueryRowContext(ctx, item.ID, []byte(item.Value), []byte(strings.ToLower(item.Value)), item.Count).Scan(&id)
		if err != nil {
			return s.stats, err
		}
		if id == item.ID {
			next.Distinct++
		}
		next.Rows += item.Count
	}
	if err := tx.Commit(); err != nil {
		return s.stats, err
	}
	s.stats = next
	clear(s.pending)
	s.bytes = 0
	return next, nil
}

func (s *ValueStore) Page(ctx context.Context, after int64, limit int, query string) (ValuePage, error) {
	return s.PageDirection(ctx, after, limit, query, false)
}

func (s *ValueStore) PageDirection(ctx context.Context, cursor int64, limit int, query string, previous bool) (ValuePage, error) {
	if cursor < 0 || limit < 1 || limit > MaxValuePage || len(query) > 4096 {
		return ValuePage{}, errors.New("invalid value page")
	}
	if err := s.lock(ctx); err != nil {
		return ValuePage{}, err
	}
	defer func() { <-s.gate }()
	page := ValuePage{ValueStats: s.stats, Values: []ValueItem{}, Next: cursor}
	comparison, order := ">", "ASC"
	if previous {
		comparison, order = "<", "DESC"
	}
	statement := "SELECT id,value,count FROM items WHERE id " + comparison + " ?"
	args := []any{cursor}
	if query != "" {
		statement += " AND instr(folded,?) > 0"
		args = append(args, []byte(strings.ToLower(query)))
	}
	rows, err := s.db.QueryContext(ctx, statement+" ORDER BY id "+order+" LIMIT ?", append(args, limit+1)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	bytes := 0
	for rows.Next() {
		if len(page.Values) == limit {
			page.HasMore = true
			break
		}
		var item ValueItem
		if err := rows.Scan(&item.ID, &item.Value, &item.Count); err != nil {
			return page, err
		}
		bytes += len(item.Value)
		if bytes > MaxValuePageBytes {
			if len(page.Values) == 0 {
				return page, errors.New("value exceeds page byte budget")
			}
			page.HasMore = true
			break
		}
		item.Blank = item.Value == ""
		page.Values = append(page.Values, item)
	}
	if previous {
		slices.Reverse(page.Values)
	}
	if len(page.Values) > 0 {
		page.Next = page.Values[len(page.Values)-1].ID
	}
	return page, errors.Join(rows.Err(), ctx.Err())
}

// WriterStats is only called by the Append/Publish owner, including after a
// cancelled batch. Readers cannot change the last committed counters.
func (s *ValueStore) WriterStats() ValueStats { return s.stats }

// The owner joins the writer and page readers before closing.
func (s *ValueStore) Close() error {
	s.gate <- struct{}{}
	defer func() { <-s.gate }()
	if s.closed {
		return nil
	}
	s.closed = true
	var err error
	if s.db != nil {
		err = s.db.Close()
	}
	return errors.Join(err, os.RemoveAll(s.dir))
}
