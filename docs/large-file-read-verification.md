# Progressive Large-File Read Verification

Status: accepted 2026-11-11; stopped for user feedback after final handoff.
Scope: [next-goal-large-file-read.md](next-goal-large-file-read.md).
Product baseline: `10e00a5`. Final tested implementation: `0954430` (clean worktree).
All LF-01 through LF-08 and LP-01 through LP-04 pass in the scoped environment
below, including a fresh complete Alpha rerun. Later handoff edits are docs-only.

## Execution Checkpoints

- Baseline and incremental core: index/window contract and bounded complete-record
  preview implemented and verified, including natural interactive first screens.
- Session lifecycle and API: bounded automatic routing, progress/control/window
  APIs, whole-document guards and delivery-failure cleanup implemented and
  verified at core/session/handler level; browser integration is recorded below.
- Browser integration: implemented; nine natural/headless behavior cases and
  thirteen deterministic lifecycle cases pass, including held-reader grid proof.
- Acceptance and handoff: behavioral and real-disconnect evidence gathered below;
  production-path LP and complete Alpha desktop acceptance passed. The trial guide
  and original milestone scope are updated; owned verification processes and the
  temporary work screen are closed.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| LF-01 | Passed | Held-zero-byte index with real populated/selectable grid, bounded preview I/O and compact JSON; six natural LP-01 measurements |
| LF-02 | Passed | Core chunk oracle plus browser-linked partial first/middle/boundary windows, pending-without-I/O, header/no-header and LF/CRLF EOF cases |
| LF-03 | Passed | All six states, two generations, monotonic status history, partial labels and final EOF count checked |
| LF-04 | Passed | Natural and held cancel/close, blocked-window cancellation, retry, old-generation rejection and late open/session/progress/window/copy isolation |
| LF-05 | Passed | Replace/truncate/delete/same-size metadata changes during indexing and after window I/O, plus delayed-response discard; cache cleared and readers closed |
| LF-06 | Passed | Direct API guards, disabled UI and forced action attempts, unchanged hashes, bilingual failure/cancel/error and unsupported-format checks |
| LF-07 | Passed | Compact transport, bounded jobs, five natural 1 GB FD/poller cleanup cycles, and real TCP open/retry disconnect cleanup before/partway through delivery |
| LF-08 | Passed | Fresh 16-case desktop Alpha workflow suite and all nine AP cases, including actual system clipboard and 60 Hz scrolling |
| LP-01 | Passed | Three 100 MB and three 1 GB opens, timed through successful selection and populated pixels |
| LP-02 | Passed | Three natural 1 GB session-path indexes; exact 5,000,001 source rows and all values/source coordinates in three 160-row windows per run |
| LP-03 | Passed | Three natural mid-scan cancellations below 1 s with closed source descriptors, plus deterministic blocked-reader evidence |
| LP-04 | Passed | Dedicated production server/page, one 1 GB plus one small tab, continuous native RSS, 100 nonadjacent windows and bounded transport/cache |

## Final Acceptance

The clean `0954430` desktop run finished **38 passed, zero skipped, zero failed,
zero flaky** in 137.6 seconds: 16 Alpha workflows, nine Alpha performance cases
and 13 LP cases. All 74 pre/post page-window checks stayed inside the verified
work screen. No unexpected browser error was recorded. The first-screen and
390-pixel viewport screenshots were inspected; real grid content, selection and
the progress strip rendered correctly.

Reference environment: Apple M2 Max, 64 GiB RAM, macOS 26.6.2 (25G83), Go 1.24.5,
Node 22.21, Playwright 1.65.0, Chromium 158.0.8127.18. The user authorized desktop
testing after manual unlock. Yomado 0.3.7 provided a dedicated 1920x1080, **60 Hz**
work screen at **device pixel ratio 1**, with 1440x900 test viewport. Native
screenshots and a reversible Settings/Grid interaction were verified before the
run; preflight measured 16.7 ms median frame intervals. This is not the physical
Retina display's scale-2 environment; the change is explicit, not hidden in the
baseline comparison. User windows and the physical main-display layout were not
changed. Yomado does not isolate input; the user coordinated the short interval.

Fixtures: generated UTF-8, comma, LF, standard quoting and header. The 100 MB file
is **112,857,510 bytes**, 720,000 data rows x 12 columns; the 1 GB file is
**1,090,774,595 bytes**, 5,000,000 data rows x 16 columns. Each LP test starts a
fresh browser context and dedicated server. OS caches were **not** flushed; the
first run is reported separately and is not called a cold-cache result.

| Metric | First Run | Run 2 | Run 3 | Gate |
| --- | --- | --- | --- | --- |
| LP-01 100 MB interactive screen | 131.2 ms | 135.6 ms | 122.5 ms | < 2,000 ms each |
| LP-01 1 GB interactive screen | 156.8 ms | 277.6 ms | 118.9 ms | < 5,000 ms each |
| LP-02 1 GB full index | 3,029.8 ms | 2,895.4 ms | 2,925.9 ms | < 15,000 ms each |
| LP-02 maximum of three windows | 1.974 ms | 2.167 ms | 2.144 ms | < 100 ms each |
| LP-03 cancel through closed FD | 130.97 ms | 139.52 ms | 133.58 ms | < 1,000 ms each |

Every open returned an incomplete index and real preview, not an offset array.
Each LP-02 run verified all 7,680 cell values plus 480 source coordinates across
first/middle/last windows; final source count was exactly 5,000,001. LP-03 began
with 3.67-4.20 MB processed and one actual source descriptor, then verified zero
descriptors after the cancel handler joined its job. The small tab remained editable.

LP-04 covered loaded-empty-app idle, open, natural indexing, switching to/editing
a small tab and 100 nonadjacent large-file windows. There were **493 native RSS
samples**, requested every 25 ms; maximum actual gap was **31.360 ms**, maximum
sample duration 0.142 ms. No GC was forced. The page renderer was identified by
its own trace marker, independently cross-checked and unchanged after measurement.

| LP-04 Measurement | Observed | Limit |
| --- | --- | --- |
| Go-server peak RSS / increase from idle | 95.30 MiB / **76.47 MiB** | Increase <= 512 MiB |
| Page-renderer peak RSS / increase from idle | 215.05 MiB / **60.59 MiB** | Increase <= 256 MiB |
| Peak Go / JS heap | 68.46 / 9.16 MiB | Reported separately from RSS |
| Clean cached rows | **4,096** | <= 4,096 |
| Open / session response | 35,478 / 71,145 bytes | Each <= 1 MiB, no offsets |
| Largest measured status response | 208 bytes | <= 16 KiB, no offsets |

The existing Alpha thresholds also passed unchanged in meaning:

- AP-01 populated first paint: 55.8 / 50.0 / 52.0 ms, each < 2 s.
- AP-02 100 MB synchronous index: 402.520 / 403.835 / 405.560 ms;
  window: 0.174 / 0.197 / 0.153 ms, within the original 2 s / 100 ms limits.
- AP-03: cache maximum 4,096 rows across 100 windows; an edited small-file row
  survived eviction and reload.
- AP-04: three real 10-second scrolls, 599 / 600 / 601 frame intervals,
  P50 16.7 ms each, P95 **17.6 / 17.6 / 17.5 ms**, no main-thread long task > 100 ms.
- AL-01 through AL-10: all 16 tests passed, including Chinese multiline editing,
  actual macOS clipboard copy/paste in both locales, fidelity, recovery and SQL.

Baseline versus final: the old 100 MB open transported 6,513,464 bytes and 720,001
offsets; the new LP-01 open transports **26,665 bytes** and zero offsets. Baseline
first paint was 1,109.4 / 1,069.5 / 1,066.4 ms; final LP-01 first paint was
53.6 / 48.3 / 52.9 ms, followed by the selection-inclusive times above. Display
scale and cache conditions differ, so no hardware-independent speedup factor is
claimed. The old 1 GB run produced no valid timing because response-body capture
failed; the final three 1 GB runs pass. The earlier browser crash remains in the
failure history with unknown root cause; it did not recur in final acceptance.

## Reproduction and Handoff

After fresh desktop authorization and native preflight, this was the actual
formal command (the bounds are specific to this verified layout):

```sh
OPENCSV_TEST_MODE=desktop OPENCSV_TEST_DISPLAY='Codex - OpenCSV' OPENCSV_TEST_DISPLAY_BOUNDS='[1728,0,1920,1080]' ALPHA_RUN=large-accepted-60hz npx playwright test --project=large-read-perf --project=performance --project=workflows
```

Artifacts remain under ignored `.cache/alpha/`:

- `large-accepted-60hz-ui-results.json`: all cases, console checks and 74 actual
  window-bound attachments; screenshots in `large-accepted-60hz-ui-results/`.
- `large-accepted-60hz-LP-01-{100mb,1gb}-{1,2,3}.json`, `LP-02-{1,2,3}.json`,
  `LP-03-{1,2,3}.json` and `LP-04.json` with the same prefix: raw fixture,
  timing, oracle, FD, PID, heap and RSS data, clean commit and environment.
- `large-accepted-60hz-AP-*.json` and `large-accepted-60hz-AP-04-{1,2,3}-trace.json`:
  Alpha results and scroll traces. LP-04 renderer-before/after traces are in its
  result directory. `large-desktop-preflight-retry.*` records actual cadence.
- Lifecycle/oracle, resource-limit, disconnect and failure evidence is detailed
  in the chronological checkpoints below. None was replaced by performance data.

Final `make test`, `make test-large-read` and
`GOCACHE="$PWD/.cache/go-build" go test -race -tags=opencsv_browser_test ./pkg/csvcore ./pkg/document ./pkg/appserver -count=1`
passed. `OPENCSV_TEST_MODE=background ALPHA_RUN=large-final-lifecycle make test-large-read-lifecycle-ui`
also passed all 13 deterministic browser cases on the final implementation, with
the race-enabled harness exiting cleanly. Five desktop-policy and three native
RSS-sampler tests passed. `git diff --check` passed. Source mutation
guards, bounded formats and actual socket-disconnect cleanup remain required even
though the narrow reference fixture is fast.

The [trial guide](large-file-read-trial.md) states launch steps, read-only controls,
copy/record/window/session limits and recovery behavior. The [milestone status](milestones.md)
keeps M0-M7 intact: this completes the M1 background-reading and a bounded M6
reading slice, not full M1/M6. Large-file editing/SQL, MyGo, desktop shells,
arbitrary file shapes, packaging/cross-platform certification and M7 remain out
of scope. Successfully delivered sessions live until explicit close/server stop;
no lease or instant page-close cleanup is claimed.

The guide's literal `make serve` command was smoke-tested on
`http://127.0.0.1:43255/`: health, HTML and app module returned HTTP 200; default
diagnostics returned 404; the generated trial sample opened with 80 preview rows
and its session closed successfully. The service was intentionally interrupted
after verification, and the listening port was confirmed released.

After the run, the task-created work screen was confirmed empty and closed.
Fresh Yomado diagnostics confirmed the original physical main display at its
prior bounds and 60 Hz; process checks found no owned browser, server or sampler.
No further desktop input is scheduled. Work stops here for user feedback.

The sections below preserve chronological checkpoint evidence and their
then-current pending statuses; the acceptance ledger above is the final status.

## Environment and Data

- Disk space before fixture generation: approximately 42 GiB available.
- Only generated fixtures under ignored `.cache/` are used.
- Record machine/browser/commit and cache conditions with each performance run.
- Do not relax a failing gate or claim completion while any ID is unverified.

## Desktop Testing Constraint

The user requested non-interfering tests on 2026-11-11. See
[browser-testing.md](browser-testing.md): ordinary workflows now default to
headless mode, system clipboard cases remain pending, and performance acceptance
requires a separately authorized, verified work screen. The first authorized
Yomado setup was safely closed after the native-observation preflight expired.
A subsequent user-authorized retry verified target capture/input and actual
60 Hz cadence; this does not itself pass any LF/LP or Alpha performance gate.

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

At that checkpoint the held-reader browser matrix, actual disconnected-client
cleanup, natural performance and authorized desktop reacceptance remained next.
The following checkpoint adds the deterministic behavioral matrix. The final
acceptance report and trial guide are still incomplete.

## Deterministic Browser Checkpoint

Implemented after `3bb3f96`: a separate `opencsv_browser_test` Go test executable
with real-file index/window barriers and read-only I/O probes. The normal Go
source lists exclude its adapter/harness; a regression verifies that production
`New` registers none of the three test-control routes. The harness is built with
`-race`, and its clean shutdown/exit and absence of race diagnostics are checked.
It cannot contribute performance acceptance measurements.

Thirteen cases in `tests/ui/large-read-lifecycle.spec.mjs` passed on 2026-11-11:

| Scenario | Evidence |
| --- | --- |
| Held preview, English | Comma/LF/header/trailing newline, 100,000 data rows, 14,471,622 bytes; selected real cell while index reads remained exactly zero |
| Held preview, Simplified Chinese | BOM/tab/CRLF/no header/no trailing newline, 100,000 rows, 14,671,611 bytes; same zero-index-read grid proof |
| Partial-index oracle, both fixtures | Index held at 1,048,576 real input bytes with 257-byte read chunks; first/middle/published-boundary values and source coordinates match independently generated records; unpublished range performs zero data reads and remains pending |
| Lifecycle and ownership | Queued second large tab, small-tab edits while first reader is held, close releasing the worker slot, cancellation of a held window, valid-prefix read after cancel, retry generation and late-window/tab isolation |
| Failure/mode boundaries, both locales | Real oversized record and malformed EOF fail without final totals; valid prefix remains readable, repair/retry reaches ready; disabled controls and dispatched actions issue no mutation requests; source SHA-256 remains unchanged before explicit fixture repair |
| Unsupported input, both locales | Semicolon large input is rejected with localized error before any index source opens; source hash remains unchanged |
| Eight source-change cases | Replacement, truncation, deletion and in-place same-size modification with changed metadata, each during held indexing and after a real window read; all clear cache/mapping and close affected readers without releasing the test barriers |

Both oracle fixtures contain quoted delimiters, embedded newlines, doubled quotes,
Chinese text and ragged records. Final windows assert the last record and exact
100,000 data-row total (100,001 source records with the header). Actual status
responses are retained and checked for nondecreasing processed bytes/indexed rows
within each generation. Cancellation labels, pending messages and error messages
are checked in both languages. Screenshot/pixel/selection assertions use the real
Canvas grid, not a placeholder or copied screenshot.

Before either index was released, preview I/O was:

| Fixture | Cumulative Read Bytes | Maximum Source Offset | Preview FD |
| --- | --- | --- | --- |
| English/header | 177,636 | 131,072 | Closed |
| Chinese/no-header | 178,227 | 131,072 | Closed |

Sampling, preview indexing and window extraction can reread the bounded prefix,
so cumulative bytes are intentionally distinct from maximum offset. Open output
is checked against 1 MiB and has no offset/block fields. Together with the core
record-boundary/budget tests and production routing, this proves bounded preview
work without waiting for full indexing. It does not replace the natural first-
screen timing still required by LF-01/LP-01.

The matrix found a real error-classification race: status polling invalidated the
source and cancelled a window epoch, but the window could return generic HTTP 499
instead of `source-stale`. A focused Go test now waits for that exact cancellation
ordering; it failed with `context canceled` before the fix. Window cancellation
now preserves source-stale when its owning session has already been invalidated.
The focused test passed ten repetitions, and the complete matrix passed without
loosening console-error checks. Ordinary user/request cancellation stays cancelled.

Failure history remains under `.cache/alpha/`:

- `large-lifecycle-first`: initial three scenarios passed.
- `large-lifecycle-matrix`: two tests wrongly tried to fill an already-disabled
  editor, timed out, and the run was explicitly interrupted after six passes.
  The assertion now verifies disablement and rejects keyboard/dispatched actions.
- `large-lifecycle-corrected`: eleven passed; two reported the source-invalidation
  HTTP 499 race above. Those errors were not added to an ignore list.
- `large-lifecycle-regression`: 21 passed, one AL-05 failure and three desktop
  skips. The two-key sort assertion read UI source mapping before its window
  arrived. It now polls the unchanged expected `[2, 3, 1]` mapping, just as the
  existing checklist assertion does; no product behavior or threshold changed.

Final checkpoint verification:

- `make test` and focused large-read tests: passed.
- `GOCACHE="$PWD/.cache/go-build" go test -race -tags=opencsv_browser_test ./pkg/csvcore ./pkg/document ./pkg/appserver -count=1`: passed.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-lifecycle-final make test-large-read-lifecycle-ui`:
  13 passed; read probes, progress history and screenshots are in the JSON/artifact
  results. The harness log contains `PASS` and exited cleanly.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-lifecycle-repeat npx playwright test --project=large-read-lifecycle --repeat-each=2`:
  26 passed with both race-enabled harness workers exiting cleanly.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-lifecycle-regression-final npx playwright test --project=large-read --project=workflows`:
  22 passed, three desktop cases skipped.
- Four desktop-policy checks and `git diff --check`: passed. Installed Playwright
  is 1.65.0; its used headless-shell revision 1254 is Chromium 158.0.8127.18.
- No visible browser, display changes, physical input or system clipboard use.

LF-02 through LF-06 now have combined core/session/API/browser behavioral evidence.
Goal completion is still unproven: real disconnected-open cleanup, LP-01 through
LP-04 production-path measurements, the remaining Alpha desktop/performance cases,
final report/trial guide and milestone scope update remain required. Do not use
the race-enabled/throttled harness timings as natural performance results.

## Real Disconnect Checkpoint

Added after `38312da`: `TestLargeReadSocketDisconnectOwnsOpenAndRetry` uses an actual
loopback HTTP server and raw TCP clients. It tests open and retry, each before body
delivery and after the client has received a real partial JSON response. A test
barrier delays the remaining write; it forwards to the real response writer and
does not fabricate errors or manually cancel request contexts. The client resets
the TCP connection, the test observes the server request's cancellation, and only
then allows delivery/cleanup to finish.

At disconnect the session exists and its actual index descriptor is held open.
After the handler returns, the owned descriptor is closed with zero index bytes
consumed and without releasing the reader barrier. A new open has no remaining
session; a failed retry retains the original document ID, generation 2, cancelled
state and readable valid preview. Normal successful delivery keeps its independent
index alive. The next cycle starts another held worker, exercising slot reuse.
All source hashes remain unchanged.

Four scenarios each run three cycles. The focused command passed, then
`GOCACHE="$PWD/.cache/go-build" go test -race -tags=opencsv_browser_test ./pkg/appserver -run '^TestLargeReadSocket' -count=10`
passed all 120 disconnect cycles. `make test-large-read` now includes these tagged
socket tests after the ordinary core/session/API tests. No product implementation,
browser focus, desktop setting or system clipboard was changed by this checkpoint.
`make test`, the updated `make test-large-read`, and a final race run with explicit
retained cell-value/source-coordinate assertions also passed.

Combined with the prior API and five-cycle browser evidence, this closes LF-07's
behavioral scope. It does not claim a lease or automatic deletion of a session
whose complete open response was already delivered; that session remains owned
until explicit close or server shutdown. Formal LP/Alpha performance and desktop
acceptance, final report/trial guide and milestone updates remain pending.

## Performance Instrumentation Checkpoint

Prepared after `6f0c569`, without using a visible browser, physical input, display
changes or the system clipboard. This checkpoint does not pass LP/AP gates.

The production `serve -diagnostics` opt-in exposes compact read-only Go runtime
memory counters, disabled by default. It does not force GC or alter the index
scheduler. Unit tests verify default absence, data validity, uncached output and
rejection of writes. The browser test uses the same production binary, not the
race-enabled/barrier harness.

`make test-large-read-perf` now contains all 13 formal scenarios: six LP-01 runs,
three LP-02 full-index/oracle runs, three LP-03 natural cancel/FD runs and one
LP-04 memory run. LP-01's interval includes successful selection and real pixel
checks, not only first paint. LP-02 verifies all 16 values and source coordinates
in first/middle/last 160-row windows; its timing includes response delivery.
LP-03 checks a real mid-scan descriptor before cancellation and its absence after
the handler has joined owned work. Each case restarts its dedicated server and
closes known sessions afterward. The existing Alpha million-row scroll/cache
tests now wait for the full index, preserving their original workload rather
than measuring the preview prefix. Their thresholds are unchanged.

For memory, a unique page trace marker identifies its actual renderer PID and is
cross-checked against Chromium's process inventory. The same page PID is verified
after the workload. A test-only macOS C helper reads `proc_pidinfo` resident bytes
for that renderer and the Go server every 25 ms, with native monotonic timestamps.
This avoids subprocess launch and Node/renderer event-loop stalls in RSS timing.
Go/JS heap samples are collected separately. Raw samples, actual gaps, PID/exit
evidence and trace files are retained; no forced GC, mocked data or altered clocks
are used. Sampling ends by joining the native process. Node tests also prove it
continues during an intentionally busy Node event loop, rejects nonexistent PIDs
and rejects intervals greater than 100 ms.

The **headless calibration only** project `large-read-telemetry` uses a 20,377,620-
byte smoke fixture and the existing 1,090,774,595-byte reference file. It checks
actual detected metadata, one large plus one editable small tab, 100 nonadjacent
reference windows, compact transport and cache bounds. It explicitly records
`acceptance: false`. Final calibration artifact prefix: `large-telemetry-final`.

| Diagnostic Run | RSS Samples | Maximum Gap | Server RSS Increase | Page RSS Increase | Peak Go Heap | Peak JS Heap |
| --- | --- | --- | --- | --- | --- | --- |
| 1 GB, first | 498 | 31.124 ms | 76.36 MiB | 121.09 MiB | 76.06 MiB | 12.35 MiB |
| 1 GB, repeat | 491 | 35.184 ms | 77.48 MiB | 116.52 MiB | 77.12 MiB | 9.16 MiB |

Both observed 4,096 maximum cached rows. Maximum recorded open/session/status
responses were 35,478 / 71,145 / 208 bytes without offsets. The samples cover
loaded-empty-app idle through natural indexing and all 100 window interactions;
the OS cache was not flushed. These are useful diagnostics, **not formal LP-04
acceptance or evidence of 60 Hz frame cadence**.

Calibration failures remain available, rather than being discarded:

- `large-telemetry-smoke`: the initial window oracle forgot the source header
  offset; the combined RSS/heap loop also had a 110.45 ms gap. The oracle now
  requests source row `dataStart + 1`, and RSS no longer waits for heap queries.
- `large-telemetry-corrected` and `large-telemetry-reference`: initial passes after
  that correction, including a 1 GB / 100-window diagnostic.
- `large-telemetry-repeat`: five passed, one failed at 108.89 ms because one `ps`
  invocation took 84.43 ms. This motivated the persistent native sampler; the
  100 ms limit was not relaxed.
- `large-telemetry-native`: all four memory cases passed; two oracle cases passed
  a shape descriptor without its measured byte count into a newly added metadata
  assertion. Passing the measured fixture object fixes that test error.
- `large-telemetry-final`: six passed across two complete repetitions.

Verification at this checkpoint:

- `make test`: passed.
- `GOCACHE="$PWD/.cache/go-build" go test -race -tags=opencsv_browser_test ./pkg/csvcore ./pkg/document ./pkg/appserver -count=1`: passed.
- `node --test tests/ui/rss-sampler.test.mjs`: three passed; four desktop-policy
  tests also passed. `git diff --check` passed.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-telemetry-final npx playwright test --project=large-read-telemetry --repeat-each=2`: six passed.
- `OPENCSV_TEST_MODE=background ALPHA_RUN=large-telemetry-regression npx playwright test --project=workflows --project=large-read`:
  22 passed, three desktop-only cases explicitly skipped.

The [large-file trial guide](large-file-read-trial.md) is prepared but explicitly
marked pre-acceptance. The original milestone scope is unchanged. Still required:
fresh authorized desktop coordination, verified Yomado placement/capture and
actual 60 Hz, LP-01 through LP-04, all Alpha desktop/performance cases, then the
final accepted report and handoff. No work screen has been created or user
windows moved, and no input-isolation claim is made.

## Authorized Desktop Preflight Attempt

The user authorized a short desktop interval and subsequently confirmed manual
unlock. Before that unlock, the native tool reported a locked Mac; no test input
was attempted on the lock screen. This attempt used Yomado 0.3.7 (build 13).

Yomado's read-only diagnostic showed the existing physical main display at 60 Hz.
A new task-owned `Codex - OpenCSV` virtual display was created at 1920x1080 and
60 Hz. The physical display's bounds, scale and main-display designation stayed
unchanged. Existing saved screens belonging to other tasks were not reused.
Recovery details are private artifacts under ignored `.cache/alpha/`.

The runner now requires actual display bounds and launches inside them. A new
pre-interaction guard records the Chromium window bounds and rejects windows
outside the authorized screen. It checks again at teardown. The preflight's
1442x980 window was reported wholly inside the intended virtual display, and
both placement assertions passed. This is placement evidence only, not native
visual input or frame-cadence acceptance.

The native `getApp` call for Chrome for Testing took approximately 900 seconds.
The preflight's three-minute native-verification wait expired in that interval,
so the test ended as a failure and shut down its browser/server. The eventual
native response showed a new blank browser window, not the live OpenCSV target.
No release file was written and no LP, AP or clipboard tests were run. The
failure remains under `.cache/alpha/large-desktop-preflight-*`. It does not prove
a product failure or establish the cause of the native tool delay.

Recovery: the blank task browser was quit using its own Quit menu, the empty
task-created virtual screen was closed through Yomado, and a fresh diagnostic
confirmed only the original physical main display at its prior bounds and 60 Hz.
Process inspection found no remaining task test-browser or verification-server
process. No personal windows were moved and no system clipboard operation ran.

Five desktop-policy tests pass, including malformed/small display-bound rejection
and off-screen/minimized-window checks. The native observation must still be
re-established before another timed preflight; do not extend or bypass the gate
merely to obtain a green result. All formal LP and current Alpha desktop gates
remain pending.

### Authorized Preflight Retry

The user explicitly authorized another preflight. Fresh diagnostics found the
task-owned screen running at the same verified bounds and 60 Hz, with the
physical main display unchanged. Reusing the initialized native app binding
returned the actual OpenCSV window in seconds. Native screenshots showed its
real page on the virtual screen; clicking Settings and returning to Grid changed
and restored the visible page correctly. Only then was the preflight released.

`large-desktop-preflight-retry` passed. Its 120 real animation-frame intervals
had P50 **16.7 ms** and P95 **17.3 ms**. Device pixel ratio was **1**, unlike the
physical Retina display's scale 2; the virtual-display environment must be named
in the final results. The browser was Chromium 158.0.8127.18 and the 1442x980
window stayed wholly inside the task screen. No clock overrides were used.
The preflight browser/server exited normally; formal tests are still separate.

After adding the placement guard, `desktop-placement-regression` passed 22
background cases with the same three desktop-only skips. Five policy tests and
`git diff --check` also passed.

The subsequent complete formal run is reported in [Final Acceptance](#final-acceptance)
above; these preflight paragraphs preserve the earlier sequence of events.
