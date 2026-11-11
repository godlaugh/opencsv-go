# Progressive Large-File Read Verification

Status: in progress, started 2026-11-11.
Scope: [next-goal-large-file-read.md](next-goal-large-file-read.md).
Product baseline: `10e00a5`. No new gate is passed by prior Alpha evidence alone.

## Execution Checkpoints

- Baseline and incremental core: core index/window contract implemented and
  verified; bounded metadata/preview integration remains for the session path.
- Session lifecycle and API: not started.
- Browser integration: not started.
- Acceptance and handoff: not started.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| LF-01 | Not run | Preview independent of full scanning |
| LF-02 | Core evidence only | Correct bounded partial-index windows; API/UI checks pending |
| LF-03 | Not run | Honest progress and lifecycle |
| LF-04 | Not run | Cancellation, retry, close and tab isolation |
| LF-05 | Not run | Source version protection |
| LF-06 | Not run | Read-only/capability and format boundaries |
| LF-07 | Core evidence only | Shared append-only offset blocks and compact index JSON; session/job/transport checks pending |
| LF-08 | Not rerun | Full Alpha regression |
| LP-01 | Not run | 100 MB / 1 GB interactive first screen |
| LP-02 | Core diagnostic only | 1 GB core benchmark below; final session-path measurement pending |
| LP-03 | Not run | Actual worker cancellation within one second |
| LP-04 | Not run | Peak process memory, cache and response budgets |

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

Next: bounded preview metadata, session generations and source-version checks,
cancellation/retry/close, bounded scheduling, capability guards and compact API
responses. Keep all acceptance IDs open until their complete scopes are tested.
