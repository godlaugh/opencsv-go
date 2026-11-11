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
