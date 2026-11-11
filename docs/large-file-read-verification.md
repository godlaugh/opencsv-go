# Progressive Large-File Read Verification

Status: in progress, started 2026-11-11.
Scope: [next-goal-large-file-read.md](next-goal-large-file-read.md).
Product baseline: `10e00a5`. No new gate is passed by prior Alpha evidence alone.

## Execution Checkpoints

- Baseline and incremental core: index/window contract and bounded complete-record
  preview implemented and verified; end-to-end first screen remains pending.
- Session lifecycle and API: bounded automatic routing, progress/control/window
  APIs, whole-document guards and delivery-failure cleanup implemented and
  verified at core/session/handler level; browser integration is recorded below.
- Browser integration: implemented; nine headless behavior cases pass. Held-worker
  first-screen proof and the full adversarial browser matrix remain pending.
- Acceptance and handoff: not started.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| LF-01 | Partial browser evidence | Natural populated/selectable grid checked; deterministic held-worker grid-pixel proof pending |
| LF-02 | Partial browser evidence | Core/API oracle and ready-index far-row UI checks; partial-index browser fixture matrix pending |
| LF-03 | Partial browser evidence | Provisional/final UI, ready/cancelled/stale and retry generations implemented; queued/failed lifecycle UI matrix pending |
| LF-04 | Partial browser evidence | Natural cancel/close, retry, late open/session/progress/copy and pending-tab closure tested; outstanding-window cancel and full matrix pending |
| LF-05 | Partial browser evidence | Browser overwrite/retry and delayed-old-window discard tested; all change types/timings end-to-end pending |
| LF-06 | Partial browser evidence | API guards plus disabled UI, English/Chinese and bounded copy checked; full UI/error/hash matrix pending |
| LF-07 | Partial browser evidence | Compact transport, bounded jobs and five natural 1 GB cancel/close cycles with FD/poller checks; real disconnect cleanup proof pending |
| LF-08 | Partial rerun | 13 background Alpha workflow cases pass; three desktop cases and AP-01 through AP-04 still pending |
| LP-01 | Not run | 100 MB / 1 GB interactive first screen |
| LP-02 | Core diagnostic only | 1 GB core benchmark below; final session-path measurement pending |
| LP-03 | Partial behavior evidence | Deterministic sub-second cancellation and five natural 1 GB UI cancellations; formal natural latency measurement pending |
| LP-04 | Partial API evidence only | Generated API responses fit budgets without offsets; 1 GB peak process memory/cache measurements pending |

## Environment and Data

- Disk space before fixture generation: approximately 42 GiB available.
- Only generated fixtures under ignored `.cache/` are used.
- Record machine/browser/commit and cache conditions with each performance run.
- Do not relax a failing gate or claim completion while any ID is unverified.

## Desktop Testing Constraint

The user requested non-interfering tests on 2026-11-11. See
[browser-testing.md](browser-testing.md): ordinary workflows now default to
headless mode, system clipboard cases remain pending, and performance acceptance
requires a separately authorized, verified work screen. Yomado is running but
no task screen/input isolation has been verified. This does not waive any LF/LP
or Alpha gate.

Policy verification: four Node policy tests pass. The headless
`ALPHA_RUN=background-policy-check make test-ui` run has 13 passes and three
explicit desktop-only skips. A background AP-04 attempt is rejected by the
desktop guard before opening the test server/browser; it is not an AP-04 pass.
The first headless workflow run exposed an AL-05 assertion that read row-source
mapping before the UI window finished loading. The assertion now polls the same
expected mapping; no product code or acceptance threshold changed.

## Initial Baseline

The clean `246ceff` run (`ALPHA_RUN=large-baseline`) finished with three passing
100 MB first-screen cases and three failed 1 GB cases. Each 1 GB case failed
while the harness read `/api/open`: Chromium reported that the response body
had been evicted from the inspector cache. No valid 1 GB timing/peak-memory
acceptance evidence was produced. Raw artifacts remain under `.cache/alpha/`.
The three 100 MB first-screen measurements were 1,109.4 / 1,069.5 / 1,066.4 ms.
Each open response was 6,513,464 bytes and contained 720,001 row offsets, already
exceeding the new 1 MiB transport budget. Before/after memory snapshots are not
peak-memory evidence.

A local Chrome for Testing crash report matches the third worker's browser and
parent process, with `EXC_BREAKPOINT` / `SIGTRAP` on the browser main thread.
This confirms the screenshot concerns the test browser, but does not establish
the crash's root cause or prove that response eviction caused it. The run has
ended; do not repeatedly relaunch headed browsers to reproduce it while the user
is using the desktop.

## Incremental Core Checkpoint

The new [core contract](large-file-read-contract.md) uses the Go standard CSV
reader for context-aware incremental parsing. Published offset blocks are shared
without full-index copies, never JSON-serialized, and capped at 128 MiB. It has
explicit 1 MiB parser-step and 4 MiB / 4,096-row window boundaries. Existing
small-file/CLI functions remain unchanged; the new path is not yet wired into
production sessions or browser responses.

Evidence gathered on 2026-11-11, based on `7813b3a` plus this checkpoint's changes:

- `make test`: all Go packages passed.
- `GOCACHE="$PWD/.cache/go-build" go test -race ./pkg/csvcore -count=1`: passed.
- Core tests verify partial prefixes across all small-fixture chunk lengths,
  independent CSV oracle values, pending ranges without I/O, safe snapshots under
  concurrent appends, explicit format/resource errors, source-length mismatches,
  closed real file descriptors and blocked-reader termination on cancellation.
- Four policy checks and the prior 13-case headless workflow regression remain
  the latest browser-run evidence; this checkpoint changes no browser code.

Core diagnostic fixture: generated UTF-8 comma CSV, 5,000,000 data rows,
16 columns, **1,090,774,595 bytes**. Full-index count was exactly 5,000,001.
Each run verified all 16 columns and source coordinates in first/middle/last
160-row data windows. Allocated offset payload: **40,042,496 bytes**.

The isolated benchmark command in the contract ran after Go/race tests finished:

| Run | Index Duration | Maximum of Three Window Reads |
| --- | --- | --- |
| Benchmark calibration | 2.9511 s | 0.1118 ms |
| Measured 1 | 2.7090 s | 0.1111 ms |
| Measured 2 | 2.7210 s | 0.1165 ms |
| Measured 3 | 2.7237 s | 0.1362 ms |

Environment: Apple M2 Max, darwin/arm64, existing Go 1.24.5 installation. OS
cache was not flushed, and no browser was launched. An earlier exploratory
invocation overlapped the end of a race-test run; its calibration was 3.3109 s
and its three measured indexes were 2.7160 / 2.7056 / 2.7179 s. The isolated
invocation above is the clearer diagnostic. Neither invocation samples peak
RSS, includes metadata sniffing/session lifecycle, or proves LF/LP browser gates.

That checkpoint left bounded preview/session integration and compact APIs next.
The following checkpoint records the preview/session portion; acceptance IDs
remain open until their complete scopes are tested.

## Bounded Preview and Session Checkpoint

Implemented after `32a1501`: bounded metadata/preview with complete records and
256 KiB document-JSON budget; session-owned indexing, one active index reader,
eight-large-session admission limit, compact status snapshots, generation-aware
windows, cancellation/retry/close and file-version invalidation. The ordinary
HTTP open route is deliberately not switched yet: API-wide whole-document
guards and disconnect handling must ship with that switch. This is an internal
entry point, not a claim that the browser feature is delivered.

New deterministic tests use generated fixtures (approximately 11.9 MB for
session cases) and private reader wrappers, never production performance runs.
They establish:

- The returned preview and its first/last rows are real while the index reader
  is held before any file data is consumed; another large session stays queued.
- Existing small-session editing works while that index is blocked.
- Cancel retains valid preview/published rows, closes the actual file descriptor
  and rejects late generation-1 controls after a generation-2 restart.
- Three cancellations after at least 512 KiB of reads terminate below one second;
  an outstanding window is also cancelled and its descriptor closed.
- Replacement, truncation, deletion and same-size metadata changes invalidate
  offsets. A change during a held window discards the result after I/O.
- A malformed final record fails without a false final count, and a repaired
  source can retry successfully even while concurrent status polling invalidates
  the old generation.
- Five open/cancel/close cycles leave no sessions, occupied worker slots or owned
  index descriptors; source SHA-256 remains unchanged. Read-only/materialization
  guards are checked directly on the new session entry point.

Verification: `make test`, `make test-large-read`, and
`GOCACHE="$PWD/.cache/go-build" go test -race ./pkg/csvcore ./pkg/document -count=1`
passed. No visible browser or system clipboard operation is needed for these
tests. New API/browser cases, actual 1 GB cancellation/RSS measurements and the
remaining Alpha desktop cases are still pending.

`OPENCSV_TEST_MODE=background ALPHA_RUN=large-session-core make test-ui` also
passed 13 workflow cases with the three desktop-only cases explicitly skipped.
Artifacts are under `.cache/alpha/large-session-core-*`. This protects the shared
metadata-helper refactor but is not full Alpha reacceptance.

## HTTP Integration Checkpoint

Implemented after `079bc6a`: server-owned size routing, compact browser document
DTOs, generation-aware windows, status/cancel/retry routes and explicit mode
guards on whole-document and raw-path operations. Open-response failure closes
the new session and waits for owned work; retry-response failure stops new work
but retains the existing tab. Server shutdown now drains sessions/jobs. Ordinary
CLI/core serialization remains unchanged.

This is an API checkpoint, not a usable large-file UI release. The existing
browser still needs status polling, generation-aware window calls, capability
controls, pending-range presentation and multi-tab ownership handling.

Generated handler fixtures contain 100,000 data records, approximately 11.9 MB.
Tests verify bounded real preview despite oversized client preview/index
requests; no offset fields in open/session/progress; envelope budgets; monotonic
progress; cancel/retry/old-generation rejection; exact source coordinates and
all values in first/middle/last 160-row windows. They also cover unsupported
formats, source-label bypass attempts, large upload rejection, source changes,
SQL/profile stream errors, mutation/materialization APIs and raw-path aliases.
Source SHA-256 is unchanged after attempted writes. Fault-injected response
writers cover write errors, short writes, flush errors and request cancellation;
these are handler-level evidence, not real socket-disconnect browser evidence.

The new explicit CSV import boundary is 10,000,000 bytes: larger upload/stdin/
SQL-result imports fail before CSV materialization and point to local read-only
open. Tests preserve exact-10-MB editability, the existing near-10-MB Alpha draft
workflow, workbook paths and Save As recovery of a small cached draft whose
source was deleted. No large-import support is claimed.

Verification on 2026-11-11:

- `make test` and `make test-large-read`: passed.
- `GOCACHE="$PWD/.cache/go-build" go test -race ./pkg/csvcore ./pkg/document ./pkg/appserver -count=1`: passed.
- Four Node desktop-policy tests: passed.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-read-api make test-ui`: 13 passed,
  three desktop-only cases explicitly skipped; artifacts under
  `.cache/alpha/large-read-api-*`.
- No visible browser, screen movement or system clipboard operation was used.

All acceptance IDs remain open until their complete scope is proven. The following
checkpoint adds browser behavior; real-display/clipboard and performance acceptance
still require fresh coordination.

## Browser Integration Checkpoint

Implemented after `3889706`: truthful partial/final row labels, compact bilingual
progress/control strip, generation-aware windows, explicit range availability,
capability guards and bounded async copy. Activation ownership also covers new,
uploaded, SQL-result and switched documents so abandoned opens cannot take over
the active tab. Large sessions opened from the same path remain separate owned
tabs. Terminal source invalidation clears cache/mapping and invalidates outstanding
requests; valid cancelled prefixes remain readable.

Nine headless cases in `tests/ui/large-read.spec.mjs` cover:

- English/Chinese read-only controls, real selectable grid pixels, ready-index
  far-row values/source coordinates, explicit out-of-range rejection, bounded copy
  errors and 1440x900 / 390x844 layouts. Desktop and mobile screenshots were visually
  inspected; no overlapping controls were observed in the new progress strip.
- Whole-row copy headers and a 2,001-row / 4,002-cell selection spanning missing
  cache rows. Actual copy actions fetch bounded windows; a test-only in-memory
  clipboard receives the complete expected text. Neither this nor the synthetic
  copy-event checks accesses or validates the system clipboard.
- Source overwrite clears cache and retry increments the generation with new
  values; a successful old window held in transit cannot restore stale data.
- Held real open/session/progress/copy responses cannot replace a newer small
  editable tab. Superseded new sessions are closed. Clicking the already-active
  tab cancels a pending switch; closing a pending switch target resumes monitoring
  the active large tab and still detects a subsequent source change.
- Five natural open/cancel/close cycles on the existing **1,090,774,595-byte** file.
  Each cycle reaches populated/selectable grid data and more than 1 MiB processed
  before cancellation. After cancellation, `lsof` on the test server finds no
  source-file descriptor; after close, the session is unavailable and browser
  poll/control/copy ownership is empty. These are functional checks, not LP-01,
  LP-03 latency, peak-memory or real-display frame measurements.

The first smoke run (`large-ui-smoke`) had two incorrect select-all assertions and
one real active-tab race. The race was fixed by invalidating pending activation
when the active tab is clicked. `large-ui-smoke-fix` then exposed the test's wrong
one-based expectation for zero-based serialized selection; the actual grid-corner
gesture and expected `0:0-99999:1` now agree. Failed artifacts are retained. Review
also found and fixed stale-window resurrection and monitor loss after closing a
pending switch; both have focused regressions. Full Go regression initially found
two obsolete literal wiring assertions for the guarded preset/new-file paths;
those assertions now check the new entry points while retaining their other checks.

Verification on 2026-11-11:

- `make test`, `make test-large-read`: passed.
- `GOCACHE="$PWD/.cache/go-build" go test -race ./pkg/csvcore ./pkg/document ./pkg/appserver -count=1`: passed.
- Four Node desktop-policy checks and `node --check web/src/app.js`: passed.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-ui-checkpoint make test-large-read-ui`:
  nine passed. Raw results/screenshots under `.cache/alpha/large-ui-checkpoint-*`.
- Background Alpha workflow regression: 13 passed, three desktop-only cases
  explicitly skipped; the final checkpoint artifact prefix is
  `.cache/alpha/large-ui-checkpoint-alpha-*`.
- No visible test browser, Yomado screen creation/window movement, physical
  mouse/keyboard input or system clipboard operation was used.

Next: deterministic held-reader browser fixtures and complete lifecycle/error
matrix; actual socket/disconnected-client cleanup; natural performance and peak
memory instrumentation; authorized Alpha desktop/60 Hz reacceptance. The final
acceptance report and trial guide are not complete, and no full LF/LP gate is
closed by this checkpoint.
