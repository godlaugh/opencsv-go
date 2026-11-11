# DuckDB Feasibility Probe

This nested Go module is an explicitly authorized experiment, not a production
dependency or a selected backend. The root `go.mod` and frontend are unchanged.
It pins `duckdb-go/v2 v2.5.6` and records the runtime engine version. CGO and the
driver's platform-specific native library are required. Arrow is not enabled.

The SQLite and DuckDB probes share `internal/workflowprobe.SortCSV`: the same
frozen C1 source/hash, CSV reader, exact encoded keys, timing boundaries, complete
disk row-map output and independent full permutation/order oracle. No `LIMIT`,
precomputed view, floating-point numeric keys or warmed query is substituted.
Source hashing and input-oracle work are included in preparation, so these are
comparative diagnostics, not formal product latency acceptance.

Default DuckDB configuration: one worker, 256 MiB buffer-manager memory limit,
private disk database/spill directory, external access and extension autoload/
autoinstall disabled. Stable ties use the input ordinal, independent of DuckDB's
insertion-order setting. Native RSS is sampled separately; the configured memory
limit is **not** a total RSS guarantee. Reported retained scratch is not peak spill.
An independent 100 ms directory sampler records observed database/sidecar/map/spill
high water and joins before cleanup; it cannot bound short-lived or unlinked files.
Actual sampling gaps remain in the report even when they exceed the target cadence.
All owned connections, appenders and scratch files are closed/removed before the
completion handshake. The source file is opened read-only.

Run from the repository root (so the project's Go toolchain is selected):

```sh
GOCACHE="$PWD/.cache/go-build" go -C experiments/duckdb test ./... -count=1
WORKFLOW_ENGINE=duckdb WORKFLOW_RUN=checkpoint1-duckdb-one node tests/large-workflows/run-probe.mjs -csv .cache/alpha/1gb.csv -keys 1
WORKFLOW_ENGINE=duckdb WORKFLOW_RUN=checkpoint1-duckdb-three node tests/large-workflows/run-probe.mjs -csv .cache/alpha/1gb.csv -keys 3
WORKFLOW_ENGINE=duckdb WORKFLOW_RUN=checkpoint1-duckdb-spill-64 node tests/large-workflows/run-probe.mjs -csv .cache/alpha/1gb.csv -keys 3 -memory 64MiB
```

The runner launches only a backend process plus the native RSS sampler, not a
browser or desktop input tool. Results are stored under `.cache/large-workflows/`.
See [the verification ledger](../../docs/large-file-workflows-verification.md)
for evidence, failed experiments and outstanding acceptance.
