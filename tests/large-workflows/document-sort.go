package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"io"
	"math/rand"
	"os"
	"runtime/pprof"
	"sort"
	"strconv"
	"time"

	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/document"
)

type fixtureSortGroup struct{ first, count, end int64 }

func fixtureSortedRow(rows int64, keys int) (func(int64) int64, error) {
	if keys == 1 {
		return func(ordinal int64) int64 { return rows - ordinal }, nil
	}
	if keys != 3 {
		return nil, errors.New("document sort probe needs one or three keys")
	}
	var groups []fixtureSortGroup
	segments := []int{0, 1, 10, 11, 2, 3, 4, 5, 6, 7, 8, 9}
	var total int64
	for _, segment := range segments {
		for day := 0; day < 28; day++ {
			for residue := 0; residue < 84; residue++ {
				if residue%12 != segment || residue%28 != day {
					continue
				}
				first := int64(residue + 1)
				if first > rows {
					continue
				}
				count := (rows-first)/84 + 1
				total += count
				groups = append(groups, fixtureSortGroup{first: first, count: count, end: total})
			}
		}
	}
	if total != rows {
		return nil, errors.New("fixture sort oracle count differs")
	}
	return func(ordinal int64) int64 {
		index := sort.Search(len(groups), func(index int) bool { return groups[index].end > ordinal })
		group := groups[index]
		return group.first + (group.end-ordinal-1)*84
	}, nil
}

func frozenSourceHash(ctx context.Context, path string, manifest workflowprobe.CSVManifest) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	buffer := make([]byte, 1<<20)
	var bytes int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buffer)
		bytes += int64(n)
		_, _ = hash.Write(buffer[:n])
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if bytes != manifest.SourceBytes || fmt.Sprintf("%x", hash.Sum(nil)) != manifest.SourceSHA256 {
		return errors.New("source differs from frozen manifest")
	}
	return nil
}

func documentSortCSV(ctx context.Context, path string, keys int, manifest workflowprobe.CSVManifest, fullOracle, sortedSearch, searchMatrix bool, profilePath string) (_ map[string]any, resultErr error) {
	if profilePath != "" && !sortedSearch {
		return nil, errors.New("search CPU profiling requires sorted-view searches")
	}
	if err := manifest.Validate(); err != nil {
		return nil, err
	}
	oracle, err := fixtureSortedRow(manifest.Rows, keys)
	if err != nil {
		return nil, err
	}
	hashStarted := time.Now()
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	hashMs := time.Since(hashStarted).Milliseconds()
	manager := document.NewManager()
	openedAt := time.Now()
	session, err := manager.OpenPathContext(ctx, path, document.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _, err := manager.Close(session.ID, true); resultErr = errors.Join(resultErr, err) }()
	previewMs := time.Since(openedAt).Milliseconds()
	var indexMs int64
	sortKeys := []document.SortKey{{Column: 0, Mode: document.SortNumber, Descending: true}}
	if keys == 3 {
		sortKeys = append([]document.SortKey{{Column: 1, Mode: document.SortText}, {Column: 2, Mode: document.SortDate}}, sortKeys...)
	}
	started := time.Now()
	status, err := manager.StartLargeSort(ctx, session.ID, session.LargeRead.Generation, document.LargeSortOptions{Keys: sortKeys})
	if err != nil {
		return nil, err
	}
	phase := ""
	var preparedMs int64
	for status.Result == nil {
		if indexMs == 0 {
			index, err := manager.IndexStatus(session.ID)
			if err != nil {
				return nil, err
			}
			if index.TotalRowsFinal {
				indexMs = time.Since(openedAt).Milliseconds()
			}
		}
		status, err = manager.LargeSortStatus(status.QueryIdentity)
		if err != nil {
			return nil, err
		}
		if status.State != "running" && status.State != "ready" {
			return nil, fmt.Errorf("sort: %+v", status)
		}
		if status.Phase != phase {
			phase = status.Phase
			emit(map[string]any{"phase": "document-sort-progress", "sortPhase": phase, "rows": status.Rows, "elapsedMs": time.Since(started).Milliseconds()})
			if phase == "ordering" {
				preparedMs = time.Since(started).Milliseconds()
			}
		}
		if status.Result == nil {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	totalMs := time.Since(started).Milliseconds()
	if status.Result.Rows != manifest.Rows {
		return nil, errors.New("sort row count differs")
	}
	verifiedAt := time.Now()
	var orderedDigest hash.Hash
	verify := func(start, count int) (float64, error) {
		began := time.Now()
		window, err := manager.ReadLargeViewWindow(ctx, status.Result.QueryIdentity, start, count)
		elapsed := time.Since(began).Seconds() * 1000
		if err != nil {
			return elapsed, err
		}
		if len(window.Rows) != min(count, int(manifest.Rows)-start) || !window.TotalRowsFinal || window.Pending {
			return elapsed, errors.New("incorrect sorted window count/finality")
		}
		for index, cells := range window.Rows {
			source := oracle(int64(start + index))
			if int64(window.SourceRows[index]) != source {
				return elapsed, fmt.Errorf("sorted ordinal %d: source %d, expected %d", start+index, window.SourceRows[index], source)
			}
			if err := checkSyntheticRow(cells, int(source), manifest.Columns); err != nil {
				return elapsed, err
			}
			if orderedDigest != nil {
				var encoded [8]byte
				binary.LittleEndian.PutUint64(encoded[:], uint64(window.SourceRows[index]))
				_, _ = orderedDigest.Write(encoded[:])
			}
		}
		return elapsed, nil
	}
	random := rand.New(rand.NewSource(4))
	timings := make([]float64, 200)
	for n := range timings {
		start := random.Intn(int(manifest.Rows) - 160)
		if n == 0 {
			start = 0
		}
		if n == 1 {
			start = int(manifest.Rows) - 160
		}
		timings[n], err = verify(start, 160)
		if err != nil {
			return nil, err
		}
	}
	if fullOracle {
		orderedDigest = sha256.New()
		for start := 0; int64(start) < manifest.Rows; start += 160 {
			if _, err := verify(start, 160); err != nil {
				return nil, err
			}
			if start%1_000_000 == 0 {
				emit(map[string]any{"phase": "document-oracle-progress", "verifiedRows": start + 160, "elapsedMs": time.Since(verifiedAt).Milliseconds()})
			}
		}
	}
	ordered := append([]float64(nil), timings...)
	sort.Float64s(ordered)
	oracleMs := time.Since(verifiedAt).Milliseconds()
	outputDigest := ""
	if orderedDigest != nil {
		outputDigest = fmt.Sprintf("%x", orderedDigest.Sum(nil))
		orderedDigest = nil
	}
	reuseStarted := time.Now()
	reused, err := manager.StartLargeSort(ctx, session.ID, session.LargeRead.Generation, document.LargeSortOptions{Keys: sortKeys})
	if err != nil {
		return nil, err
	}
	if reused.Phase != "cached" || reused.Result == nil || reused.Result.QueryIdentity != status.Result.QueryIdentity {
		return nil, errors.New("identical sort did not reuse its complete view")
	}
	if _, err := verify(0, 160); err != nil {
		return nil, err
	}
	reuseMs := time.Since(reuseStarted).Seconds() * 1000
	var searches []map[string]any
	if sortedSearch {
		searches, err = probeSortedSearch(ctx, manager, *status.Result, oracle, searchMatrix, profilePath)
		if err != nil {
			return nil, err
		}
	}
	if err := frozenSourceHash(ctx, path, manifest); err != nil {
		return nil, err
	}
	return map[string]any{"experiment": "document-global-sort", "acceptance": false, "fixture": manifest.Fixture,
		"cpuProfiled": profilePath != "", "searchCPUProfile": profilePath,
		"source": path, "sourceBytes": manifest.SourceBytes, "sourceSHA256": manifest.SourceSHA256, "keys": keys, "rows": manifest.Rows,
		"orderedRowIDsSHA256":  outputDigest,
		"sourceVerificationMs": hashMs, "previewMs": previewMs, "indexMs": indexMs, "prepareMs": preparedMs, "sealMs": totalMs - preparedMs,
		"totalMs": totalMs, "oracleMs": oracleMs, "cachedQueryMs": reuseMs, "fullRowAndCellOracle": fullOracle,
		"sortedSearches": searches,
		"windowCount":    len(timings), "windowRows": 160, "windowTimingsMs": timings, "windowP95Ms": ordered[189], "windowMaxMs": ordered[len(ordered)-1],
		"oracle":      "frozen source hash before/after; exact generated sorted ordinal, all cells and source coordinates in 200 seeded windows; optional complete scan",
		"timingScope": "fresh document manager; sort submitted immediately after preview, includes pending index work, native setup, projected keys, seal and publication; source hashes outside timing; not cold filesystem or browser acceptance"}, nil
}

func probeSortedSearch(ctx context.Context, manager *document.Manager, view document.LargeViewStatus, sourceAt func(int64) int64, matrix bool, profilePath string) (_ []map[string]any, resultErr error) {
	if profilePath != "" {
		file, err := os.OpenFile(profilePath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		if err := pprof.StartCPUProfile(file); err != nil {
			return nil, errors.Join(err, file.Close())
		}
		defer func() {
			pprof.StopCPUProfile()
			resultErr = errors.Join(resultErr, file.Close())
		}()
	}
	var results []map[string]any
	actions := []string{"tail", "absent"}
	if matrix {
		actions = append(actions, "prefix", "many", "text-tail", "text-absent")
	}
	for _, action := range actions {
		plan, err := csvQueryPlan(view.Rows, "search-"+action)
		if err != nil {
			return nil, err
		}
		if action == "tail" || action == "prefix" {
			position := view.Rows - 1
			if action == "prefix" {
				position = 0
			}
			plan.first = sourceAt(position)
			plan.search.Query = strconv.FormatInt(plan.first, 10)
		}
		plan.search.Scope = document.SearchView
		started := time.Now()
		status, err := manager.StartLargeSearch(ctx, view.DocumentID, view.Generation, *plan.search)
		if err != nil {
			return nil, err
		}
		var firstMatchMs int64 = -1
		var phases []string
		for status.State == "running" {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			status, err = manager.LargeSearchStatus(status.QueryIdentity)
			if err != nil {
				return nil, err
			}
			if status.Matches > 0 && firstMatchMs < 0 {
				firstMatchMs = time.Since(started).Milliseconds()
			}
			if len(phases) == 0 || phases[len(phases)-1] != status.Phase {
				phases = append(phases, status.Phase)
			}
			if status.State == "running" {
				time.Sleep(10 * time.Millisecond)
			}
		}
		elapsed := time.Since(started).Milliseconds()
		if status.State != "ready" || !status.TotalFinal || status.Matches != plan.count || int64(status.ProcessedRows) != view.Rows {
			return nil, fmt.Errorf("sorted %s search incomplete: %+v", action, status)
		}
		verifiedAt := time.Now()
		var page document.SearchPage
		var matched int64
		position := 0
		for ordinal := int64(0); ordinal < view.Rows && plan.count > 0; ordinal++ {
			if ordinal%4096 == 0 {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
			}
			source := sourceAt(ordinal)
			if source < plan.first || (source-plan.first)%plan.step != 0 || (source-plan.first)/plan.step >= plan.count {
				continue
			}
			if position == len(page.Matches) {
				page, err = manager.LargeSearchPage(ctx, status.QueryIdentity, matched, 200)
				if err != nil || int64(len(page.Matches)) != min(200, plan.count-matched) {
					return nil, fmt.Errorf("sorted %s page is incomplete at %d: %v", action, matched, err)
				}
				position = 0
			}
			match := page.Matches[position]
			if int64(match.Row) != source || match.Col != plan.column || match.ViewRow == nil || int64(*match.ViewRow) != ordinal || len(match.Ranges) == 0 {
				return nil, fmt.Errorf("sorted %s locator differs at %d: %+v", action, ordinal, match)
			}
			position++
			matched++
		}
		if matched != plan.count {
			return nil, errors.New("incomplete sorted match oracle")
		}
		page, err = manager.LargeSearchPage(ctx, status.QueryIdentity, plan.count, 200)
		if err != nil || len(page.Matches) != 0 {
			return nil, fmt.Errorf("sorted %s page extended past EOF: %v", action, err)
		}
		result := map[string]any{"workload": action, "query": plan.search.Query, "totalMs": elapsed,
			"firstMatchMs": firstMatchMs, "matches": status.Matches, "processedRows": status.ProcessedRows,
			"sourceRowsScanned": status.SourceRowsScanned, "phases": phases, "oracleMs": time.Since(verifiedAt).Milliseconds(),
			"oracle": "every source/column/view coordinate and nonempty highlight through public pages; exact count and terminal empty page"}
		results = append(results, result)
		emit(map[string]any{"phase": "sorted-search-complete", "result": result})
	}
	return results, nil
}
