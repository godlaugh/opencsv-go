# opencsv

Local Alpha accepted within its bounded scope: see the [trial guide](docs/alpha-trial.md)
and [acceptance report](docs/alpha-verification.md). All fourteen acceptance IDs
pass, including the required 60 Hz AP-04 reference run. Full M1-M5 completion,
desktop packaging and M7 remain outside this checkpoint.

opencsv is a local-first CSV and tabular data workbench. The goal is to keep the fast, familiar feel of a spreadsheet while handling large files, typed queries, and repeatable data-cleaning workflows more gracefully than traditional CSV editors.

This repository starts with a Go-first M0 milestone:

- Go CSV core for dialect sniffing, preview, synthetic data generation, and row offset indexing.
- CLI for inspection and benchmark runs.
- Static Canvas grid prototype for UI and virtual scrolling experiments.
- Architecture and milestone notes for the desktop app that will follow.
- Product PRD and architecture v2 notes for parity development.

## Why Go

SmoothCSV's public technical notes describe a Rust/Tauri architecture. opencsv is intentionally exploring a Go core instead:

- Go is productive for file I/O, concurrency, background indexing, and cross-platform services.
- A Go backend can power desktop, local web, and future server modes from the same core.
- The core can expose a narrow RPC surface to any shell: Wails, a Tauri sidecar, Electron, or a native WebView.

The current direction is `Go core + browser-grade Canvas UI`, with the desktop shell still open. Wails is the most natural first candidate if we want a pure Go desktop packaging story.

## Run

[Cloud setup and repeat-open checks](docs/reopen.md) cover synthetic fixtures,
cache storage, invalidation and headless tests.

Use Go 1.24 or newer. The approved large-file query engine uses DuckDB through
CGO; its package/tests require `CGO_ENABLED=1` and a C/C++ toolchain (Xcode Command
Line Tools on the macOS reference machine). The native query foundation is being
integrated under the [large-file workflow goal](docs/next-goal-large-file-workflows.md);
the existing UI restrictions are not claimed fixed by the engine package alone.

Format and test:

```sh
make fmt
make test
make test-pgo
```

Normal `go build ./cmd/opencsv`, `go run ./cmd/opencsv` and `make serve` use the
checked-in `cmd/opencsv/default.pgo` compiler profile automatically. It improves
the existing XLSX decoder without changing file semantics, cache limits or
dependencies. `go build -pgo=off ./cmd/opencsv` provides an unoptimized comparison;
performance records must identify which build was measured. The profile contains
sampled Go call stacks, not workbook data or a runtime cache. Regeneration
and measured scope are documented in the
[PGO checkpoint](docs/large-file-workflows-verification.md#profile-guided-build-checkpoint).

Generate and inspect a CSV:

```sh
go run ./cmd/opencsv generate -rows 1000 -cols 12 /tmp/opencsv-sample.csv
go run ./cmd/opencsv open -rows 5 -index-rows 5 /tmp/opencsv-sample.csv
go run ./cmd/opencsv inspect -rows 5 /tmp/opencsv-sample.csv
```

Round-trip save a CSV while preserving detected encoding and line endings:

```sh
go run ./cmd/opencsv save -out /tmp/opencsv-sample-copy.csv /tmp/opencsv-sample.csv
go run ./cmd/opencsv save /tmp/opencsv-sample.csv
```

Run the benchmark:

```sh
make bench
```

The benchmark prints JSON for first-screen open, full row indexing, and an
indexed far-row window read. The window can be adjusted directly:

```sh
go run ./cmd/opencsv bench -rows 720000 -cols 12 -window-start 700000 -window-rows 120 -out /tmp/opencsv-m1-100mb.csv
```

Run the grid prototype:

```sh
make serve
```

Then open `http://localhost:43255`.

## Current Shape

```text
cmd/opencsv       CLI entrypoint
pkg/appserver     Local browser prototype API
pkg/csvcore       CSV dialect, preview, indexing, sample generation
web/              static Canvas grid prototype
docs/             planning and architecture notes
```

Key planning documents:

- [Product PRD](docs/product-prd.md)
- [Architecture v2](docs/architecture-v2.md)
- [Product Parity Progress](docs/parity-progress.md)
- [M1 Verification](docs/m1-verification.md)

## M0 Acceptance Criteria

- A clean Go module that builds without third-party dependencies.
- CSV preview returns a first screen of records without loading the whole file.
- Row indexing records byte offsets for future random access.
- A local UI prototype demonstrates large-grid scrolling and cell editing.
- Benchmarks give us a baseline before adding DuckDB/DataFusion-style query capabilities.

## M1 Core Progress

The core and CLI now support:

- Encoding detection for UTF-8, UTF-8 BOM, UTF-16 LE/BE with BOM, heuristic UTF-16, and a conservative legacy single-byte fallback.
- Line ending detection for LF, CRLF, and CR.
- Delimiter and header detection.
- Fast document open with preview rows that does not wait for full-file indexing.
- Row offset indexing as a separate operation.
- CSV save with automatic backup and preservation of detected encoding and line endings.
- Local web API and Canvas grid integration through `opencsv serve`.

Current local benchmark:

```text
112,857,510 byte CSV
openDurationUs: 555
indexDurationMs: 402
windowDurationUs: 156
indexedRows: 720001
windowRowsRead: 120
```

Open a real file in the prototype:

```sh
make serve
```

Then click Open with an empty path field to use the browser file picker, or enter an absolute CSV path in the toolbar. Browser-picked files are uploaded into a local temporary copy before parsing; absolute paths are opened directly by the local server. Edit a cell and press Save. In-place saves create a timestamped `.bak` file first.
