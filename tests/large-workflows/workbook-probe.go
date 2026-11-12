package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"os"
	"reflect"
	"runtime/pprof"
	"sort"
	"time"

	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/document"
)

type workbookActionOracle struct {
	Rows             int    `json:"rows"`
	SourceRowsSHA256 string `json:"sourceRowsSHA256"`
}

//go:embed workbook-manifests.json
var frozenWorkbookManifests []byte

type frozenWorkbookWorkload struct {
	Manifest workbookManifest                `json:"manifest"`
	Actions  map[string]workbookActionOracle `json:"actions"`
}

func readFrozenWorkbooks() (map[string]frozenWorkbookWorkload, error) {
	var fixtures map[string]frozenWorkbookWorkload
	err := json.Unmarshal(frozenWorkbookManifests, &fixtures)
	return fixtures, err
}

type workbookOracle struct {
	Fixture      string `json:"fixture"`
	SourceSHA256 string `json:"sourceSHA256"`
	Sheets       []struct {
		Sheet         string `json:"sheet"`
		DecodedSHA256 string `json:"decodedSHA256"`
	} `json:"sheets"`
	Actions map[string]workbookActionOracle `json:"actions"`
}

// This diagnostic oracle is separate from the production key encoder and comparator.
func workbookActionRows(shape workbookShape, action string) ([]int, error) {
	if shape.Name == "XS" {
		return xsActionRows(shape.Rows, xsStrings, action)
	}
	rows := make([]int, 0, shape.Rows+1)
	for row := 0; row <= shape.Rows; row++ {
		include := false
		switch action {
		case "open":
			include = true
		case "filter":
			include = row > 0 && (row-1)%100 == 3
		case "sort1", "sort3":
			include = row > 0
		case "search-prefix":
			include = row == 1
		case "search-tail":
			include = row == shape.Rows
		case "search-many":
			include = row > 0 && workloadValue(shape, 0, row, 7) == "many-hit"
		case "search-absent":
		default:
			return nil, fmt.Errorf("unknown workbook action %q", action)
		}
		if include {
			rows = append(rows, row)
		}
	}
	if action == "sort1" {
		sort.Slice(rows, func(i, j int) bool { return workloadID(rows[i], shape.Rows) > workloadID(rows[j], shape.Rows) })
	}
	if action == "sort3" {
		sort.SliceStable(rows, func(i, j int) bool {
			a, b := rows[i], rows[j]
			if (a-1)%100 != (b-1)%100 {
				return (a-1)%100 < (b-1)%100
			}
			if (a-1)%365 != (b-1)%365 {
				return (a-1)%365 < (b-1)%365
			}
			return workloadValue(shape, 0, a, 7) < workloadValue(shape, 0, b, 7)
		})
	}
	return rows, nil
}

func workbookRowsHash(rows []int) string {
	digest := sha256.New()
	for _, row := range rows {
		var encoded [8]byte
		binary.LittleEndian.PutUint64(encoded[:], uint64(row))
		_, _ = digest.Write(encoded[:])
	}
	return fmt.Sprintf("%x", digest.Sum(nil))
}

func readProbeJSON(path string, target any) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if info.Size() > 1<<20 {
		return errors.New("diagnostic manifest exceeds 1 MiB")
	}
	decoder := json.NewDecoder(io.LimitReader(file, 1<<20))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("diagnostic manifest has trailing data")
	}
	return nil
}

func documentWorkbook(ctx context.Context, path, oraclePath string, sheet int, action, profilePath string) (_ map[string]any, resultErr error) {
	if profilePath != "" {
		file, err := os.OpenFile(profilePath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		allocations, err := os.OpenFile(profilePath+".allocs", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			_ = file.Close()
			return nil, err
		}
		if err := pprof.StartCPUProfile(file); err != nil {
			_ = file.Close()
			_ = allocations.Close()
			return nil, err
		}
		defer func() {
			pprof.StopCPUProfile()
			resultErr = errors.Join(resultErr, pprof.Lookup("allocs").WriteTo(allocations, 0), file.Close(), allocations.Close())
		}()
	}
	var manifest workbookManifest
	if err := readProbeJSON(path+".manifest.json", &manifest); err != nil {
		return nil, err
	}
	shape, err := workbookProbeShape(manifest.Fixture)
	if err != nil {
		return nil, err
	}
	frozenWorkloads, err := readFrozenWorkbooks()
	if err != nil {
		return nil, err
	}
	frozenWorkload, ok := frozenWorkloads[shape.Name]
	if !ok || !reflect.DeepEqual(manifest, frozenWorkload.Manifest) {
		return nil, errors.New("workbook differs from frozen manifest")
	}
	if sheet < 0 || sheet >= len(shape.Sheets) || len(manifest.Sheets) != len(shape.Sheets) {
		return nil, errors.New("invalid worksheet")
	}
	var oracle workbookOracle
	if err := readProbeJSON(oraclePath, &oracle); err != nil {
		return nil, err
	}
	if !reflect.DeepEqual(oracle.Actions, frozenWorkload.Actions) {
		return nil, errors.New("independent action oracle differs from frozen results")
	}
	expected, ok := oracle.Actions[action]
	if !ok || oracle.Fixture != manifest.Fixture || oracle.SourceSHA256 != manifest.SourceSHA256 || len(oracle.Sheets) != len(shape.Sheets) {
		return nil, errors.New("missing or mismatched independent workbook oracle")
	}
	for index, spec := range manifest.Sheets {
		if spec.Name != shape.Sheets[index] || spec.Rows != shape.Rows || spec.Columns != shape.Columns || oracle.Sheets[index].Sheet != spec.Name || oracle.Sheets[index].DecodedSHA256 != spec.DecodedSHA256 {
			return nil, errors.New("workbook shape/digest differs from independent oracle")
		}
	}
	frozen := workflowprobe.CSVManifest{SourceBytes: manifest.SourceBytes, SourceSHA256: manifest.SourceSHA256}
	if err := frozenSourceHash(ctx, path, frozen); err != nil {
		return nil, err
	}
	manager := document.NewManager()
	openedAt := time.Now()
	hasHeader := true
	session, err := manager.OpenPathContext(ctx, path, document.SourceFile, "", csvcore.OpenOptions{SheetName: shape.Sheets[sheet], HasHeader: &hasHeader})
	if err != nil {
		return nil, err
	}
	defer func() { _, err := manager.Close(session.ID, true); resultErr = errors.Join(resultErr, err) }()
	previewMs := time.Since(openedAt).Seconds() * 1000
	if session.LargeRead == nil {
		return nil, errors.New("workbook did not use bounded large-file path")
	}
	started := time.Now()
	var view *document.LargeViewStatus
	var search *document.SearchStatus
	var searchOptions document.FindOptions
	var sortKeys []document.SortKey
	firstMatchMs := float64(-1)
	phase := ""
	lastProgress := time.Now()
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		done := false
		switch action {
		case "open":
			status, err := manager.IndexStatus(session.ID)
			if err != nil {
				return nil, err
			}
			if status.State == "failed" || status.State == "stale" {
				return nil, fmt.Errorf("prepare: %+v", status)
			}
			done = status.TotalRowsFinal
			if done && status.IndexedRows != shape.Rows+1 {
				return nil, errors.New("incorrect prepared row count")
			}
		case "search-prefix", "search-middle", "search-tail", "search-many", "search-absent":
			if search == nil {
				searchOptions = workbookSearchOptions(shape, action)
				status, err := manager.StartLargeSearch(ctx, session.ID, session.LargeRead.Generation, searchOptions)
				if err != nil {
					return nil, err
				}
				search = &status
			} else {
				status, err := manager.LargeSearchStatus(search.QueryIdentity)
				if err != nil {
					return nil, err
				}
				search = &status
			}
			if search.Matches > 0 && firstMatchMs < 0 {
				firstMatchMs = time.Since(started).Seconds() * 1000
			}
			if search.State != "running" && search.State != "ready" {
				return nil, fmt.Errorf("search: %+v", search)
			}
			done = search.State == "ready" && search.TotalFinal
			if done && (search.Matches != int64(expected.Rows) || search.ProcessedRows != shape.Rows+1) {
				return nil, fmt.Errorf("incomplete search: %+v", search)
			}
		case "filter":
			if view == nil {
				status, err := manager.StartLargeFilter(ctx, session.ID, session.LargeRead.Generation, workbookFilterOptions(shape))
				if err != nil {
					return nil, err
				}
				view = &status
			} else {
				status, err := manager.LargeViewStatus(view.QueryIdentity)
				if err != nil {
					return nil, err
				}
				view = &status
			}
			if view.State != "running" && view.State != "ready" {
				return nil, fmt.Errorf("filter: %+v", view)
			}
			done = view.State == "ready" && view.TotalFinal
			if done && view.Rows != int64(expected.Rows) {
				return nil, errors.New("incorrect filtered count")
			}
		case "sort1", "sort3":
			var status document.LargeSortStatus
			if sortKeys == nil {
				sortKeys = []document.SortKey{{Column: 0, Mode: document.SortNumber, Descending: true}}
				if action == "sort3" {
					sortKeys = []document.SortKey{{Column: 1, Mode: document.SortText}, {Column: 2, Mode: document.SortDate}, {Column: 7, Mode: document.SortText}}
					if shape.Name == "XS" {
						sortKeys = []document.SortKey{{Column: 2, Mode: document.SortDate}, {Column: 3, Mode: document.SortText}, {Column: 0, Mode: document.SortNumber, Descending: true}}
					}
				}
				status, err = manager.StartLargeSort(ctx, session.ID, session.LargeRead.Generation, document.LargeSortOptions{Keys: sortKeys})
			} else {
				status, err = manager.LargeSortStatus(view.QueryIdentity)
			}
			if err != nil {
				return nil, err
			}
			view = &document.LargeViewStatus{QueryIdentity: status.QueryIdentity}
			if status.State != "running" && status.State != "ready" {
				return nil, fmt.Errorf("sort: %+v", status)
			}
			if phase != status.Phase {
				phase = status.Phase
				emit(map[string]any{"phase": "workbook-sort-progress", "sortPhase": phase, "rows": status.Rows, "elapsedMs": time.Since(started).Milliseconds()})
			}
			done = status.Result != nil
			if done {
				view = status.Result
				if view.Rows != int64(expected.Rows) {
					return nil, errors.New("incorrect sorted count")
				}
			}
		default:
			return nil, fmt.Errorf("unknown workbook action %q", action)
		}
		if done {
			break
		}
		if time.Since(lastProgress) >= 5*time.Second {
			index, err := manager.IndexStatus(session.ID)
			if err != nil {
				return nil, err
			}
			emit(map[string]any{"phase": "workbook-action-progress", "action": action, "indexedRows": index.IndexedRows, "elapsedMs": time.Since(started).Milliseconds()})
			lastProgress = time.Now()
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
	totalMs := time.Since(started).Seconds() * 1000
	// Build the complete expected order only after the timed operation; no app row mapping is trusted.
	verifiedAt := time.Now()
	rows, err := workbookActionRows(shape, action)
	if err != nil {
		return nil, err
	}
	if len(rows) != expected.Rows || workbookRowsHash(rows) != expected.SourceRowsSHA256 {
		return nil, errors.New("Go and independent Python row oracles differ")
	}
	checkValues := func(cells []string, source int) error {
		if len(cells) != shape.Columns {
			return errors.New("incorrect cell count")
		}
		for column, value := range cells {
			if value != workbookProbeValue(shape, sheet, source, column) {
				return fmt.Errorf("cell %d:%d differs: %q", source, column, value)
			}
		}
		return nil
	}
	if len(session.Document.Preview) == 0 {
		return nil, errors.New("missing preview")
	}
	for source, cells := range session.Document.Preview {
		if err := checkValues(cells, source); err != nil {
			return nil, err
		}
	}
	readWindow := func(start, count int) (float64, error) {
		began := time.Now()
		var window csvcore.RecordWindow
		if view != nil {
			result, err := manager.ReadLargeViewWindow(ctx, view.QueryIdentity, start, count)
			if err != nil {
				return 0, err
			}
			window = result.RecordWindow
			if result.Pending || !result.TotalRowsFinal {
				return 0, errors.New("mapped result is not complete")
			}
		} else {
			result, err := manager.ReadLargeWindow(ctx, session.ID, session.LargeRead.Generation, start, count)
			if err != nil {
				return 0, err
			}
			window = result.RecordWindow
			if result.Pending || !result.TotalRowsFinal {
				return 0, errors.New("source result is not complete")
			}
		}
		elapsed := time.Since(began).Seconds() * 1000
		if len(window.Rows) != min(count, len(rows)-start) || len(window.SourceRows) != len(window.Rows) {
			return 0, errors.New("incorrect window count")
		}
		for index, cells := range window.Rows {
			source := rows[start+index]
			if window.SourceRows[index] != source {
				return 0, fmt.Errorf("ordinal %d: source %d != %d", start+index, window.SourceRows[index], source)
			}
			if err := checkValues(cells, source); err != nil {
				return 0, err
			}
		}
		return elapsed, nil
	}
	var timings []float64
	if search != nil {
		for offset := 0; offset < len(rows); offset += 200 {
			page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, int64(offset), 200)
			if err != nil {
				return nil, err
			}
			if len(page.Matches) != min(200, len(rows)-offset) {
				return nil, errors.New("search page count differs")
			}
			for index, match := range page.Matches {
				if match.Row != rows[offset+index] || match.Col != *searchOptions.Column || match.ViewRow != nil ||
					len(match.Ranges) != 1 || match.Ranges[0] != (document.TextRange{Start: 0, End: len(searchOptions.Query)}) {
					return nil, fmt.Errorf("search coordinate differs: %+v", match)
				}
			}
		}
		page, err := manager.LargeSearchPage(ctx, search.QueryIdentity, int64(len(rows)), 200)
		if err != nil || len(page.Matches) != 0 {
			return nil, errors.New("search result has unexpected trailing matches")
		}
	} else {
		random := rand.New(rand.NewSource(31))
		for n := 0; n < 200; n++ {
			start := random.Intn(max(1, len(rows)-159))
			if n == 0 {
				start = 0
			}
			if n == 1 {
				start = max(0, len(rows)-160)
			}
			elapsed, err := readWindow(start, 160)
			if err != nil {
				return nil, err
			}
			timings = append(timings, elapsed)
		}
		for start := 0; start < len(rows); start += 160 {
			if _, err := readWindow(start, 160); err != nil {
				return nil, err
			}
			if start%100000 == 0 {
				emit(map[string]any{"phase": "workbook-result-oracle", "verifiedRows": min(start+160, len(rows)), "action": action})
			}
		}
	}
	if err := frozenSourceHash(ctx, path, frozen); err != nil {
		return nil, err
	}
	ordered := append([]float64(nil), timings...)
	sort.Float64s(ordered)
	p95 := float64(0)
	if len(ordered) > 0 {
		p95 = ordered[189]
	}
	return map[string]any{"experiment": "fresh-document-workbook", "acceptance": false, "cpuProfiled": profilePath != "", "fixture": shape.Name, "worksheet": shape.Sheets[sheet],
		"source": path, "sourceBytes": manifest.SourceBytes, "sourceSHA256": manifest.SourceSHA256, "action": action,
		"previewMs": previewMs, "totalMs": totalMs, "firstMatchMs": firstMatchMs, "rows": len(rows), "sourceRowsSHA256": expected.SourceRowsSHA256,
		"allResultRowsVerified": true, "allResultCellsVerified": search == nil, "oracleMs": time.Since(verifiedAt).Milliseconds(),
		"windowTimingsMs": timings, "windowP95Ms": p95,
		"timingScope": "fresh document manager; action immediately after preview including pending preparation; independent order and complete result checks after timing; hashes outside timing warm filesystem; API diagnostic, not browser acceptance"}, nil
}
