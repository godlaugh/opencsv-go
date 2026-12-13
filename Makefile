.PHONY: fmt test test-ui test-perf test-large-read test-large-read-ui test-large-read-lifecycle-ui test-large-read-telemetry test-large-read-perf test-large-workflows test-large-workflows-ui test-large-workflows-lifecycle test-large-workflows-composition test-large-workflows-perf test-large-workflows-probe bench web serve

GO_BUILD_CACHE ?= $(CURDIR)/.cache/go-build

.PHONY: test-pgo test-native-storage-diagnostics test-large-workflows-cycles test-cloud

test-cloud:
	node --test tests/ui/range-upload.test.mjs tests/ui/edit-history.test.mjs
	CGO_ENABLED=1 go test -mod=readonly ./pkg/csvcore ./pkg/document ./pkg/appserver ./pkg/xlsx -run 'PersistentCache|WorkbookSheetCache|StaticAssets|WritePatched|LargeEdit|EditRows|PatchSheet|WriteTable' -count=1
	ALPHA_RUN=cloud OPENCSV_REGENERATE=1 npx playwright test --project=reopen -g 'C100|X250|same-metadata|million-row CSV copy|P1 '

fmt:
	gofmt -w cmd pkg

test:
	GOCACHE=$(GO_BUILD_CACHE) go test ./...

test-pgo:
	GOCACHE=$(GO_BUILD_CACHE) go test -pgo=$(CURDIR)/cmd/opencsv/default.pgo ./...

test-ui:
	npx playwright test --project=workflows

test-perf:
	npx playwright test --project=performance

test-large-read-perf:
	npx playwright test --project=large-read-perf

test-large-read-telemetry:
	node --test tests/ui/rss-sampler.test.mjs
	npx playwright test --project=large-read-telemetry

test-large-read:
	GOCACHE=$(GO_BUILD_CACHE) go test ./pkg/csvcore ./pkg/document ./pkg/appserver -run 'Progressive|LargeRead' -count=1
	GOCACHE=$(GO_BUILD_CACHE) go test -tags=opencsv_browser_test ./pkg/appserver -run '^TestLargeReadSocket' -count=1

test-large-read-ui:
	npx playwright test --project=large-read

test-large-read-lifecycle-ui:
	npx playwright test --project=large-read-lifecycle

test-large-workflows:
	GOCACHE=$(GO_BUILD_CACHE) go test ./pkg/csvcore ./pkg/queryview ./pkg/xlsx ./tests/large-workflows -count=1
	GOCACHE=$(GO_BUILD_CACHE) go test -p 1 ./pkg/document ./pkg/appserver -run 'Large(Search|Filter|Values|View|Sort|Cell|Workbook|Mapped|Copy|Display)|NormalizedCSV|LongCSV|RangeUpload|LegacyLarge|LargeReadAPIInterpretationGuards|NativeStorage|MemoryDiagnostics' -count=1
	GOCACHE=$(GO_BUILD_CACHE) go test -tags=opencsv_browser_test ./pkg/appserver -run '^TestBrowser(Read|Offset|Row|Sort)PlanConsumedOnce$$' -count=1
	node --test tests/ui/large-views.test.mjs tests/ui/filter-presets.test.mjs
	node --test tests/ui/range-upload.test.mjs
	node --test tests/large-workflows/scratch-sampler.test.mjs
	node --test tests/large-workflows/rss-highwater-observer.test.mjs tests/ui/large-read-perf-helpers.test.mjs
	node --test tests/large-workflows/storage-envelope.test.mjs
	node --test tests/large-workflows/composition-oracle.test.mjs
	node --test tests/large-workflows/native-storage-metrics.test.mjs
	node --test tests/ui/query-resource-observer.test.mjs

.PHONY: test-large-workflows-resources
test-large-workflows-resources:
	OPENCSV_TEST_MODE=background GOGC=400 npx playwright test --project=large-workflows-resources $(WORKFLOW_RESOURCE_ARGS)

.PHONY: test-query-scroll
test-query-scroll:
	node --test tests/ui/query-scroll-contract.test.mjs tests/ui/desktop-policy.test.mjs
	npx playwright test --project=query-scroll

.PHONY: test-native-clipboard
test-native-clipboard:
	node --test tests/ui/desktop-policy.test.mjs
	npx playwright test --project=native-clipboard

test-native-storage-diagnostics:
	GOCACHE=$(GO_BUILD_CACHE) go test -p 1 -pgo=$(CURDIR)/cmd/opencsv/default.pgo ./pkg/queryview ./pkg/document ./pkg/appserver -run 'NativeStorage|MemoryDiagnostics' -count=1
	node --test tests/large-workflows/native-storage-metrics.test.mjs
	npx playwright test --project=native-storage-diagnostics

test-large-workflows-cycles:
	npx playwright test --project=large-workflows-lifecycle $(WORKFLOW_CYCLE_ARGS)

test-large-workflows-ui:
	npx playwright test --project=large-filter --project=large-sort --project=large-read --project=long-display --project=workflows --project=saved-views --project=sort-modes --project=search-scope --project=encoded-csv --project=quoted-csv

test-large-workflows-lifecycle:
	GOCACHE=$(GO_BUILD_CACHE) go test -race -tags=opencsv_browser_test ./pkg/csvcore ./pkg/xlsx ./pkg/queryview ./pkg/document ./pkg/appserver -run 'TestPaged|TestRowStore|TestStreamSharedStorage|TestNative|TestSortRowMap|TestSQLiteRecoveryOrdinal|TestLargeCacheStorageErrorCode|TestLargeReadPagedIndex|TestBrowser(Read|Offset|Row|Sort)PlanConsumedOnce|TestLargeReadSocket' -count=1
	npx playwright test --project=large-read-lifecycle --project=large-filter --project=large-sort

test-large-workflows-probe:
	node tests/large-workflows/run-probe.mjs $(WORKFLOW_PROBE_ARGS)

test-large-workflows-composition:
	npx playwright test --project=large-composition

test-large-workflows-perf:
	npx playwright test --project=large-workflows-perf $(WORKFLOW_PERF_ARGS)

bench:
	GOCACHE=$(GO_BUILD_CACHE) go run ./cmd/opencsv bench -rows 100000 -cols 16 -out /tmp/opencsv-bench.csv

web:
	python3 -m http.server 43255 -d web

serve:
	GOCACHE=$(GO_BUILD_CACHE) go run ./cmd/opencsv serve -addr 127.0.0.1:43255 -web web
