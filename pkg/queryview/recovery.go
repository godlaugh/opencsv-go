package queryview

import (
	"context"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// A native sort can pin too many variable-length blocks even after spilling.
// Migrate its committed encoded keys, not source/display values, to the existing
// disk sorter. Explicit ordinals preserve stable ties without another wide sort.
func (s *Store) recoverMemorySort(ctx context.Context) (resultErr error) {
	if s.view != nil {
		if err := s.view.Close(); err != nil {
			return err
		}
		s.view = nil
		if err := os.Remove(filepath.Join(s.dir, "rows.bin")); err != nil {
			return err
		}
	}
	fallback, err := NewSQLite(ctx, s.dir, s.keys)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, fallback.Close()) }()
	fallback.wrapView = s.wrapView
	columns := []string{"ordinal", "source"}
	for key := range s.keys {
		columns = append(columns, fmt.Sprintf("k%d", key))
	}
	rows, err := s.conn.QueryContext(ctx, "SELECT "+strings.Join(columns, ",")+" FROM keys", nil)
	if err != nil {
		return err
	}
	defer func() {
		if rows != nil {
			resultErr = errors.Join(resultErr, rows.Close())
		}
	}()
	values := make([]driver.Value, s.keys+2)
	keys := make([][]byte, s.keys)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := rows.Next(values); err != nil {
			if err == io.EOF {
				break
			}
			return err
		}
		ordinal, okOrdinal := values[0].(int64)
		source, okSource := values[1].(int64)
		if !okOrdinal || !okSource || ordinal < 0 || ordinal >= s.rows {
			return errors.New("invalid native sort identity during recovery")
		}
		for key := range keys {
			var ok bool
			keys[key], ok = values[key+2].([]byte)
			if !ok {
				return errors.New("invalid native sort key during recovery")
			}
		}
		if err := fallback.appendOrdinal(ctx, ordinal, source, keys...); err != nil {
			return err
		}
		clear(values)
		clear(keys)
	}
	if fallback.Rows() != s.rows {
		return errors.New("incomplete native sort keys during recovery")
	}
	err = rows.Close()
	rows = nil
	if err != nil {
		return err
	}
	if err := s.closeNative(); err != nil {
		return err
	}
	if err := fallback.Seal(ctx); err != nil {
		return err
	}
	if err := fallback.view.Close(); err != nil {
		return err
	}
	fallback.view = nil
	path := filepath.Join(s.dir, "rows.bin")
	if err := os.Rename(filepath.Join(fallback.dir, "rows.bin"), path); err != nil {
		return err
	}
	if err := fallback.Close(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	s.view, err = os.Open(path)
	if err != nil {
		return err
	}
	s.recovered = true
	return nil
}
