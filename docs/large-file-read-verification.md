# Progressive Large-File Read Verification

Status: in progress, started 2026-11-11.
Scope: [next-goal-large-file-read.md](next-goal-large-file-read.md).
Product baseline: `10e00a5`. No new gate is passed by prior Alpha evidence alone.

## Execution Checkpoints

- Baseline and incremental core: in progress.
- Session lifecycle and API: not started.
- Browser integration: not started.
- Acceptance and handoff: not started.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| LF-01 | Not run | Preview independent of full scanning |
| LF-02 | Not run | Correct bounded partial-index windows |
| LF-03 | Not run | Honest progress and lifecycle |
| LF-04 | Not run | Cancellation, retry, close and tab isolation |
| LF-05 | Not run | Source version protection |
| LF-06 | Not run | Read-only/capability and format boundaries |
| LF-07 | Not run | Job, handle, timer and transport bounds |
| LF-08 | Not rerun | Full Alpha regression |
| LP-01 | Not run | 100 MB / 1 GB interactive first screen |
| LP-02 | Not run | Complete index and verified far windows |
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
