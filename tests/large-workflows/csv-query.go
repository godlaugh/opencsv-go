package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"strconv"
	"time"

	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/document"
)

type csvQueryWorkload struct {
	search *document.FindOptions
	filter *document.LargeFilterOptions
	count  int64
	first  int64
	step   int64
	column int
}

// The frozen generator's ID and segment cycles give an O(1)-space independent
// result oracle. It never trusts an application predicate or returned row map.
func csvQueryPlan(rows int64, action string) (csvQueryWorkload, error) {
	if rows <= 0 {
		return csvQueryWorkload{}, errors.New("CSV query requires data rows")
	}
	plan := csvQueryWorkload{first: 1, step: 1}
	column := 0
	query := ""
	switch action {
	case "search-prefix", "search-middle", "search-tail":
		plan.count = 1
		if action == "search-middle" {
			plan.first = max(1, rows/2)
		} else if action == "search-tail" {
			plan.first = rows
		}
		query = strconv.FormatInt(plan.first, 10)
	case "search-many":
		column, query = 1, "segment_1"
		plan.first, plan.step = 2, 12
		plan.count = (rows + 10) / 12
	case "search-absent":
		query = "absent-id"
	case "search-text-tail", "search-text-absent":
		query = "no-such-marker"
		if action == "search-text-tail" {
			plan.count, plan.first, column = 1, rows, 3
			query = fmt.Sprintf("NOTE ROW %d COL 4", rows)
		}
		plan.search = &document.FindOptions{Query: query, Scope: document.SearchSource}
	case "filter-none", "filter-one-percent", "filter-half", "filter-all":
		switch action {
		case "filter-one-percent":
			plan.count = rows / 100
		case "filter-half":
			plan.count = rows / 2
		case "filter-all":
			plan.count = rows
		}
		plan.filter = &document.LargeFilterOptions{Mode: "sql", Expression: fmt.Sprintf("CAST(c1 AS number) <= %d", plan.count)}
	default:
		return csvQueryWorkload{}, fmt.Errorf("unknown CSV action %q", action)
	}
	if plan.filter == nil && plan.search == nil {
		plan.search = &document.FindOptions{Query: query, Column: &column, WholeCell: true, CaseSensitive: true, Scope: document.SearchSource}
	}
	plan.column = column
	return plan, nil
}

func (plan csvQueryWorkload) sourceRow(ordinal int64) int {
	return int(plan.first + ordinal*plan.step)
}

func (plan csvQueryWorkload) checkWindow(window document.LargeViewWindow, start, count, columns int, final bool) error {
	if len(window.Rows) != count || len(window.SourceRows) != count || window.Pending || (final && !window.TotalRowsFinal) {
		return errors.New("incorrect CSV filter window count/finality")
	}
	for index, cells := range window.Rows {
		source := plan.sourceRow(int64(start + index))
		if window.SourceRows[index] != source {
			return fmt.Errorf("filter ordinal %d: source %d != %d", start+index, window.SourceRows[index], source)
		}
		if err := checkSyntheticRow(cells, source, columns); err != nil {
			return err
		}
	}
	return nil
}

func (plan csvQueryWorkload) checkMatches(page document.SearchPage, offset int64, count int) error {
	if offset < 0 || offset > plan.count || count < 0 || int64(count) > plan.count-offset || len(page.Matches) != count || page.Offset != offset {
		return errors.New("incorrect CSV search page count/offset")
	}
	for index, match := range page.Matches {
		if match.Row != plan.sourceRow(offset+int64(index)) || match.Col != plan.column || match.ViewRow != nil {
			return fmt.Errorf("incorrect CSV search coordinate: %+v", match)
		}
	}
	return nil
}

func documentCSVQuery(ctx context.Context, path, action string, manifest workflowprobe.CSVManifest) (_ map[string]any, resultErr error) {
	if err := manifest.Validate(); err != nil {
		return nil, err
	}
	plan, err := csvQueryPlan(manifest.Rows, action)
	if err != nil {
		return nil, err
	}
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	manager := document.NewManager()
	openedAt := time.Now()
	session, err := manager.OpenPathContext(ctx, path, document.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _, err := manager.Close(session.ID, true); resultErr = errors.Join(resultErr, err) }()
	previewMs := time.Since(openedAt).Seconds() * 1000
	if session.LargeRead == nil {
		return nil, errors.New("CSV did not use bounded large-file path")
	}
	started := time.Now()
	var search document.SearchStatus
	var view document.LargeViewStatus
	if plan.search != nil {
		search, err = manager.StartLargeSearch(ctx, session.ID, session.LargeRead.Generation, *plan.search)
	} else {
		view, err = manager.StartLargeFilter(ctx, session.ID, session.LargeRead.Generation, *plan.filter)
	}
	if err != nil {
		return nil, err
	}
	firstMatchMs, firstPageMs := float64(-1), float64(-1)
	lastProgress := time.Now()
	processed, matched := 0, int64(0)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var state string
		var final bool
		if plan.search != nil {
			search, err = manager.LargeSearchStatus(search.QueryIdentity)
			state, final, processed, matched = search.State, search.TotalFinal, search.ProcessedRows, search.Matches
			if err == nil && search.Matches > 0 && firstMatchMs < 0 {
				page, readErr := manager.LargeSearchPage(ctx, search.QueryIdentity, 0, 1)
				if readErr != nil {
					return nil, readErr
				}
				if err := plan.checkMatches(page, 0, 1); err != nil {
					return nil, err
				}
				firstMatchMs = time.Since(started).Seconds() * 1000
			}
		} else {
			view, err = manager.LargeViewStatus(view.QueryIdentity)
			state, final, processed, matched = view.State, view.TotalFinal, view.ProcessedRows, view.Rows
			if err == nil && view.Rows >= 160 && firstPageMs < 0 {
				window, readErr := manager.ReadLargeViewWindow(ctx, view.QueryIdentity, 0, 160)
				if readErr != nil {
					return nil, readErr
				}
				if err := plan.checkWindow(window, 0, 160, manifest.Columns, false); err != nil {
					return nil, err
				}
				firstPageMs = time.Since(started).Seconds() * 1000
			}
		}
		if err != nil {
			return nil, err
		}
		if state != "running" && state != "ready" {
			return nil, fmt.Errorf("CSV action %s: search=%+v filter=%+v", action, search, view)
		}
		if state == "ready" && final {
			if processed != int(manifest.Rows)+1 || matched != plan.count {
				return nil, fmt.Errorf("CSV action %s incomplete: processed=%d matched=%d expected=%d", action, processed, matched, plan.count)
			}
			break
		}
		if time.Since(lastProgress) >= 5*time.Second {
			emit(map[string]any{"phase": "csv-query-progress", "action": action, "processedRows": processed, "matches": matched, "elapsedMs": time.Since(started).Milliseconds()})
			lastProgress = time.Now()
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
	totalMs := time.Since(started).Seconds() * 1000
	verifiedAt := time.Now()
	if len(session.Document.Preview) == 0 {
		return nil, errors.New("missing CSV preview")
	}
	for row, cells := range session.Document.Preview {
		if err := checkSyntheticRow(cells, row, manifest.Columns); err != nil {
			return nil, err
		}
	}
	digest := sha256.New()
	addDigest := func(row int) {
		var encoded [8]byte
		binary.LittleEndian.PutUint64(encoded[:], uint64(row))
		_, _ = digest.Write(encoded[:])
	}
	var timings []float64
	if plan.search != nil {
		for offset := int64(0); offset < plan.count; offset += 200 {
			page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, offset, 200)
			if err != nil {
				return nil, err
			}
			if err := plan.checkMatches(page, offset, int(min(200, plan.count-offset))); err != nil {
				return nil, err
			}
			for _, match := range page.Matches {
				addDigest(match.Row)
			}
		}
		page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, plan.count, 200)
		if err != nil {
			return nil, err
		}
		if err := plan.checkMatches(page, plan.count, 0); err != nil {
			return nil, err
		}
	} else {
		readWindow := func(start, count int, recordDigest bool) (float64, error) {
			began := time.Now()
			window, err := manager.ReadLargeViewWindow(ctx, view.QueryIdentity, start, count)
			elapsed := time.Since(began).Seconds() * 1000
			if err != nil {
				return elapsed, err
			}
			if err := plan.checkWindow(window, start, min(count, int(plan.count)-start), manifest.Columns, true); err != nil {
				return elapsed, err
			}
			if recordDigest {
				for _, row := range window.SourceRows {
					addDigest(row)
				}
			}
			return elapsed, nil
		}
		random := rand.New(rand.NewSource(41))
		for index := 0; index < 200; index++ {
			start := random.Intn(max(1, int(plan.count)-159))
			if index == 0 {
				start = 0
			} else if index == 1 {
				start = max(0, int(plan.count)-160)
			}
			elapsed, err := readWindow(start, 160, false)
			if err != nil {
				return nil, err
			}
			timings = append(timings, elapsed)
		}
		for start := 0; start < int(plan.count); start += 160 {
			if _, err := readWindow(start, 160, true); err != nil {
				return nil, err
			}
			if start%1_000_000 == 0 {
				emit(map[string]any{"phase": "csv-query-oracle", "action": action, "verifiedRows": min(start+160, int(plan.count))})
			}
		}
		if _, err := readWindow(int(plan.count), 160, false); err != nil {
			return nil, err
		}
	}
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	ordered := append([]float64(nil), timings...)
	sort.Float64s(ordered)
	p95 := float64(0)
	if len(ordered) > 0 {
		p95 = ordered[189]
	}
	return map[string]any{"experiment": "fresh-document-csv-query", "acceptance": false, "fixture": manifest.Fixture,
		"source": path, "sourceBytes": manifest.SourceBytes, "sourceSHA256": manifest.SourceSHA256, "action": action,
		"previewMs": previewMs, "totalMs": totalMs, "firstMatchMs": firstMatchMs, "firstPageMs": firstPageMs, "processedRows": processed,
		"rows": plan.count, "sourceRowsSHA256": fmt.Sprintf("%x", digest.Sum(nil)), "allResultRowsVerified": true,
		"allResultCellsVerified": plan.filter != nil, "oracleMs": time.Since(verifiedAt).Milliseconds(),
		"windowTimingsMs": timings, "windowP95Ms": p95,
		"oracle":      "frozen source hash before/after; algebraic ID/segment-cycle oracle; every match coordinate or filtered row/cell; no whole result mapping retained",
		"timingScope": "fresh manager; action immediately after preview, includes pending index work and first result read/validation; full oracle after timing; hashes warm filesystem; backend diagnostic, not UI acceptance"}, nil
}
