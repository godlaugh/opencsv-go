// Command probe records engine feasibility, not production UI acceptance.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"

	"github.com/opencsv/opencsv/internal/appruntime"
	"github.com/opencsv/opencsv/internal/workflowprobe"
	"github.com/opencsv/opencsv/pkg/queryview"
)

func main() {
	path := flag.String("csv", "", "existing deterministic C1 CSV fixture")
	indexPath := flag.String("index-csv", "", "verify a paged CSV index and random windows")
	documentSort := flag.String("document-sort", "", "diagnose production document sorting and mapped windows")
	documentCSV := flag.String("document-csv", "", "fresh production CSV search/filter diagnostic")
	mappedSearch := flag.String("mapped-search-experiment", "", "isolated source-scan/native-map search experiment on frozen CSV")
	csvAction := flag.String("csv-action", "search-tail", "search-prefix/middle/tail/many/absent, search-text-tail/absent or filter-none/one-percent/half/all")
	fullSortOracle := flag.Bool("document-sort-full-oracle", false, "verify every sorted source coordinate and cell after timing")
	sortedSearch := flag.Bool("document-sort-search", false, "measure tail-only and absent whole-cell searches on the complete sorted view")
	sortedSearchMatrix := flag.Bool("document-sort-search-matrix", false, "also verify prefix, many and default all-column text searches after sorting")
	sortedSearchProfile := flag.String("document-sort-search-profile", "", "optional CPU profile of sorted-view searches only; not a natural timing run")
	manifestPath := flag.String("csv-manifest", "", "frozen C10 manifest; defaults to C1")
	root := flag.String("cache", "", "existing scratch parent")
	keys := flag.Int("keys", 1, "one or three sort keys")
	engine := flag.String("engine", "sqlite", "sqlite baseline or integrated native sort")
	xlsxPath := flag.String("xlsx", "", "XS workbook for streaming preview")
	xlsxRows := flag.Int("xlsx-rows", 160, "XS rows to verify; zero scans the entire sheet")
	workbookPath := flag.String("document-workbook", "", "fresh production XLSX workflow diagnostic")
	workbookAction := flag.String("workbook-action", "open", "open, search-prefix/middle/tail/many/absent, filter, sort1 or sort3 (must have a frozen action oracle)")
	workbookSheet := flag.Int("workbook-sheet", 0, "zero-based worksheet index")
	workbookOracle := flag.String("workbook-oracle", "", "independent full-workbook oracle JSON")
	workbookProfile := flag.String("workbook-cpu-profile", "", "optional CPU profile plus .allocs sidecar; not a natural timing run")
	generate := flag.String("generate-xs", "", "create deterministic XS fixture; refuses overwrite")
	generateCSV := flag.String("generate-c10", "", "create deterministic C10 fixture; refuses overwrite")
	generateWorkbookUI := flag.String("generate-workbook-ui", "", "create a small multi-sheet UI fixture with unused ZIP padding; not a performance workload")
	workbookUICSV := flag.String("workbook-ui-csv", "", "optional UTF-8 CSV cell data for the UI-only workbook fixture")
	workbookUIPadding := flag.Bool("workbook-ui-padding", true, "pad the CSV-derived UI workbook to select the large route")
	workbookUIStored := flag.Bool("workbook-ui-stored", false, "store CSV-derived worksheet ZIP parts uncompressed for late range-fault tests; not performance acceptance")
	workbookUIShared := flag.Bool("workbook-ui-shared", false, "use a two-sheet shared-string fixture for UI storage tests, not performance acceptance")
	workbookUIFormulas := flag.String("workbook-ui-formulas", "", "small or large formula-cache UI fixture, not performance acceptance")
	workbookUISemantics := flag.String("workbook-ui-semantics", "", "small-1900, small-1904, large-1900 or large-1904 semantic UI fixture, not performance acceptance")
	nativeStorageUI := flag.String("generate-native-storage-ui", "", "create streamed CSV/XLSX with full-value native spill keys; not a performance workload")
	wideRecovery := flag.Bool("wide-sort-recovery", false, "diagnose production wide-key OOM recovery and full row-ID order; not performance acceptance")
	generateWorkbook := flag.String("generate-workbook", "", "X250, X1 or XM deterministic workbook workload")
	workbookOutput := flag.String("workbook-output", "", "new workload workbook path; refuses overwrite")
	wait := flag.Bool("wait", false, "wait for sampler handshakes")
	flag.Parse()
	applicationRuntime := *workbookPath != "" || *documentSort != "" || *documentCSV != "" || *wideRecovery
	if applicationRuntime {
		appruntime.Configure()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	input := bufio.NewReader(os.Stdin)
	if *wait {
		emit(map[string]any{"phase": "ready", "pid": os.Getpid(), "go": runtime.Version(),
			"applicationRuntime": applicationRuntime, "runtimeSettings": appruntime.Snapshot()})
		if _, err := input.ReadString('\n'); err != nil {
			fail(err)
		}
	}
	var result map[string]any
	var err error
	switch {
	case *wideRecovery:
		result, err = diagnoseWideRecovery(ctx, *root)
	case *nativeStorageUI != "":
		result, err = generateNativeStorageUIFixture(*nativeStorageUI)
	case *workbookPath != "":
		result, err = documentWorkbook(ctx, *workbookPath, *workbookOracle, *workbookSheet, *workbookAction, *workbookProfile)
	case *generateWorkbook != "":
		result, err = generateWorkloadWorkbook(ctx, *generateWorkbook, *workbookOutput)
	case *generateWorkbookUI != "":
		if *workbookUISemantics != "" {
			switch *workbookUISemantics {
			case "small-1900", "small-1904", "large-1900", "large-1904":
				result, err = generateSemanticsUIFixture(*generateWorkbookUI, strings.HasPrefix(*workbookUISemantics, "large"), strings.HasSuffix(*workbookUISemantics, "1904"))
			default:
				fail(fmt.Errorf("invalid semantic fixture variant"))
			}
		} else if *workbookUIFormulas != "" {
			if *workbookUIFormulas != "small" && *workbookUIFormulas != "large" {
				fail(fmt.Errorf("invalid formula fixture size"))
			}
			result, err = generateFormulaSheetUIFixture(*generateWorkbookUI, *workbookUIFormulas == "large")
		} else if *workbookUIShared {
			result, err = generateSharedSheetUIFixture(*generateWorkbookUI)
		} else if *workbookUICSV != "" {
			result, err = generateCSVSheetUIFixture(*workbookUICSV, *generateWorkbookUI, *workbookUIPadding, *workbookUIStored)
		} else {
			result, err = generateSheetUIFixture(*generateWorkbookUI)
		}
	case *generateCSV != "":
		result, err = generateC10(ctx, *generateCSV)
	case *generate != "":
		result, err = generateXS(ctx, *generate)
	case *xlsxPath != "":
		result, err = previewXS(ctx, *xlsxPath, *root, *xlsxRows)
	default:
		manifest := workflowprobe.C1Manifest()
		if *manifestPath != "" {
			manifest, err = workflowprobe.ReadCSVManifest(*manifestPath)
			if err != nil {
				fail(err)
			}
		}
		if *indexPath != "" {
			result, err = indexCSV(ctx, *indexPath, *root, manifest)
			break
		}
		if *documentSort != "" {
			result, err = documentSortCSV(ctx, *documentSort, *keys, manifest, *fullSortOracle, *sortedSearch || *sortedSearchMatrix, *sortedSearchMatrix, *sortedSearchProfile)
			break
		}
		if *mappedSearch != "" {
			result, err = mappedSearchExperiment(ctx, *mappedSearch, *root, *csvAction, manifest)
			break
		}
		if *documentCSV != "" {
			result, err = documentCSVQuery(ctx, *documentCSV, *csvAction, manifest)
			break
		}
		var nativeStore *queryview.Store
		result, err = workflowprobe.SortCSVFixture(ctx, *path, *root, *keys, manifest, func(ctx context.Context, root string, keys int) (workflowprobe.Store, error) {
			if *engine == "native" {
				store, err := queryview.New(ctx, root, keys)
				nativeStore = store
				return store, err
			}
			if *engine != "sqlite" {
				return nil, fmt.Errorf("unknown probe engine %q", *engine)
			}
			return queryview.NewSQLite(ctx, root, keys)
		}, emit)
		if err == nil {
			result["experiment"] = "sqlite-projected-key-sort"
			result["cacheKiB"] = queryview.CacheKiB
			if *engine == "native" {
				delete(result, "cacheKiB")
				result["experiment"], result["engine"] = "integrated-native-projected-key-sort", nativeStore.Info()
			}
		}
	}
	if err != nil {
		fail(err)
	}
	result["phase"] = "complete"
	result["applicationRuntime"] = applicationRuntime
	result["runtimeSettings"] = appruntime.Snapshot()
	emit(result)
	if *wait {
		_, _ = input.ReadString('\n')
	}
}

func emit(value any) { _ = json.NewEncoder(os.Stdout).Encode(value) }
func fail(err error) { emit(map[string]any{"phase": "failed", "error": err.Error()}); os.Exit(1) }
