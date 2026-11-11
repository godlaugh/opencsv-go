# Large-File Workflow Verification

Status: active, checkpoint 1 in progress, 2026-11-11. No LQ/LQP case accepted yet.
Scope: [next-goal-large-file-workflows.md](next-goal-large-file-workflows.md).
Baseline: `bbac755`. The user authorized this goal and progressive commits.

## Checkpoint Ledger

| Checkpoint | Status | Remaining |
| --- | --- | --- |
| 1. Contracts, fixtures, feasibility | In progress | Resolve sort backend after below-target SQLite experiments; expand fixture/oracle manifests and XLSX baseline |
| 2. Unified fast opening | Not started | Production source/range transport, automatic routing, paged CSV index and XLSX integration |
| 3. Search/filter | Not started | Progressive jobs, disk-backed view maps, UI and complete-result oracles |
| 4. Global sort/composition | Not started | Chosen engine, complete ordered mappings and both-format UI workflow |
| 5. Reliability/regression | Not started | Source/job lifecycle, failure matrix and applicable legacy acceptance |
| 6. Formal acceptance/handoff | Not started | Every LQ/LQP gate, approved desktop interval, final trial guide and cleanup |

The [contract](large-file-workflows-contract.md) freezes source/view ownership,
query states and typed/stable ordering. Current new packages are foundations and
experiments; the running product still has its old restrictions. No user-facing
workflow is claimed fixed by these standalone tests.

## Baseline Gaps

`node tests/large-workflows/baseline.mjs` ran against a dedicated local server and
headless Chromium, without clipboard permissions. It used the existing C1 file,
verified populated canvas pixels, recorded disabled query controls, and obtained:

| Action | Baseline result |
| --- | --- |
| Local-path C1 open | Real progressive preview, large-file source-read-only session |
| Find on C1 | HTTP 400, `large-file-read-only` |
| Filter on C1 | HTTP 400, `large-file-read-only` |
| Sort on C1 | HTTP 400, `large-file-read-only` |
| Browser file input, generated > 10 MB CSV | HTTP 400, `large-import-unsupported` |

Evidence: `.cache/large-workflows/baseline.json` and
`baseline-import-error.png`. These are observed gaps, not passing new acceptance.
The initial sandbox run could not bind loopback (`listen EPERM`); it exited before
starting a server/browser. The authorized rerun completed and joined its owned
server/browser. Existing user/preview servers were untouched.

## Disk-Sort Feasibility

Candidate: existing `modernc.org/sqlite`, disposable file-backed key store,
8 MiB page cache, `temp_store=FILE`, mmap disabled. Input contains only projected
order-preserving keys, source row IDs and stable input ordinals. Final row IDs
are written to an 8-byte-per-row disk file and read in bounded pages.

Fixture: existing 1,090,774,595-byte C1, 5,000,000 data rows x 16 columns.
SHA-256: `9d6b8b2903e9c400fca0dc965aace23bc0575efefd2864f862218ac693ff266b`.
Single key is exact numeric ID descending. Three keys are segment text ascending,
date ascending and exact numeric ID descending. The independent generator oracle
checks every source ID, complete permutation and full output order; not only samples.

| Experiment | Prepare | Seal/Map | Total | Peak Backend RSS | Retained Owned Scratch |
| --- | --- | --- | --- | --- | --- |
| One key, individual inserts | 28.140 s | 9.542 s | 37.682 s | 47.81 MiB | 443,152,896 bytes |
| One key, 128-row batches | 16.745 s | 8.912 s | 25.658 s | 50.73 MiB | 443,152,896 bytes |
| Three keys, batches + covering index | 26.407 s | 13.089 s | 39.496 s | 53.45 MiB | 836,487,680 bytes |

All complete-order oracles passed; all totals exceed the proposed 20-second C1
gate. The experiment includes source hashing and input-oracle checks in preparation;
it is deliberately not advertised as a formal production timing. Retained scratch
is not a measurement of all transient engine spill files. LQP-04/07/08 remain pending.

RSS uses the existing native sampler every 25 ms, maximum observed gaps 35.44 /
35.14 / 36.96 ms. Both sampler PID fields point to the same backend process in
this experiment; there is no page-renderer measurement. No GC was forced.

Raw files under `.cache/large-workflows/`:

- `checkpoint1-sort-one.json`
- `checkpoint1-sort-one-batch.json`
- `checkpoint1-sort-three-covering.json`

Reproduction (diagnostic, not formal acceptance):

```sh
WORKFLOW_RUN=checkpoint1-sort-three-covering node tests/large-workflows/run-probe.mjs -csv .cache/alpha/1gb.csv -keys 3
```

Decision: the existing pure-Go SQLite candidate is not yet selected for production
global sorting. A user question proposes an isolated DuckDB comparison before any
major dependency addition; no new engine has been installed or added to `go.mod`.
The [official Go client](https://duckdb.org/docs/current/clients/go/overview) and
[memory/spill design](https://duckdb.org/2024/07/09/memory-management) identify it
as a candidate, not evidence that it meets our correctness/resource/latency gates.
Independent XLSX/source work continues while that decision is outstanding.

## XLSX Shared-String Feasibility

Deterministic XS generator version 1 produced a 71,424,731-byte workbook with
250,000 data rows x 24 columns, plus header, and 2,000,000 distinct shared strings.
Shared-string value bytes: 62,000,000. First data rows reference dictionary entries
near the end, so a tiny dictionary prefix cannot satisfy the preview.
SHA-256: `bc71c2dac780c126e26fac7e9cb63778beb0ced6b3cdbbab60b141f506e2b4f0`.

`pkg/xlsx.OpenStream` reads required metadata and streams shared strings into
data/offset files; a bounded LRU serves random references. Worksheet rows are
decoded incrementally. It does not inflate every package part or retain every
decoded sheet row. Missing formula caches are explicit row metadata.

Initial experiment: dictionary preparation **2.601 s**, correct 160-row preview
**2.612 s** including preparation, peak backend RSS **15.73 MiB**. All 3,840 cells
and coordinates match the independent generator formula. Dictionary disk bytes
are 94,000,000; preview's string-value cache is 31,744 bytes. RSS interval 25 ms,
maximum gap 35.04 ms. This is a decoder-only result, not browser-file transfer,
Canvas first-screen or a complete workbook query acceptance.

Evidence: `.cache/large-workflows/checkpoint1-xs-generator.json`,
`checkpoint1-xs-preview.json`, and owned fixture `XS.xlsx`.

```sh
WORKFLOW_RUN=checkpoint1-xs-generator node tests/large-workflows/run-probe.mjs -generate-xs .cache/large-workflows/XS.xlsx
WORKFLOW_RUN=checkpoint1-xs-preview node tests/large-workflows/run-probe.mjs -xlsx .cache/large-workflows/XS.xlsx
```

The generator refuses to overwrite a file. Reuse the existing fixture for repeats.
It writes ZIP/XML incrementally and records source hash/shape. Independent workbook
reader validation and full sheet oracles still need expansion beyond this preview.

## Focused Verification

- `make test`: passed before changes, and passed with the new foundations.
- `go test ./pkg/queryview ./pkg/xlsx -count=1`: passed.
- `go test -race ./pkg/queryview ./pkg/xlsx -count=1`: passed.
- Exact numeric keys are checked against 10,000 deterministic `math/big.Rat`
  oracle values; tests cover values beyond 2^53, decimal/exponent equivalence,
  full-width characters, prefix reversal, invalid/blank categories and date zones.
- Disk-store tests verify full stable order, far/tail windows, disk growth past
  its configured cache, cancellation without publication and source-safe cleanup.
- XLSX tests cover sparse coordinates, sheet choice, rich/shared strings,
  phonetic-run exclusion, 1904 dates, missing formula-cache metadata, bounded
  dictionary cache, malformed inputs and cleanup. A deliberately unsupported
  compression method on an unused ZIP part proves it is not opened. Preview
  stops before an invalid sheet suffix; full iteration reports that error.
- `git diff --check`: passed. New core work is not integrated into server/UI yet.

## Environment and Pending Acceptance

Only generated data and ignored `.cache/large-workflows/` artifacts were used.
No visible browser, physical input, system clipboard, Yomado screen creation or
display changes occurred. Natural probes run serially without concurrent test
CPU workloads; later unit/race/baseline runs are separate.

Disk availability is approximately 40 GiB after initial fixtures. C10 generation
and full spill acceptance still require the space check in the accepted plan.
All LQ-01 through LQ-12 and LQP-01 through LQP-08 remain **pending**. The goal
remains active; do not stop at these feasibility results or call browsing alone
complete. Final acceptance and the user trial guide are not yet delivered.
