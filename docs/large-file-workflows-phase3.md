# Large-File Phase 3 Checklist

Updated 2026-11-15. **Acceptance and delivery complete.** The product
implementation is frozen at `c29b383`; later work changes tests and documentation.
The [Phase 2 exit](large-file-workflows-phase2.md) supplies the canonical timing,
memory, storage and lifecycle evidence. Historical failures remain failures.

## Background Evidence

- Complete: full Go regression on clean `e4b8888`, 17 packages / 660 top-level
  tests / 1907 including subtests. The standalone-C build constraint repair is
  test-only; compiled native observation controls remain byte-identical.
- Complete: clean `158e682` browser regression, 209 passes and exactly three
  desktop skips across 15 projects. All passing console attachments are empty;
  five race-enabled worker logs pass. A collector title error is independently
  reconciled without rerunning or changing the original results.
- Complete: query-load scroll harness and two clean headless diagnostics. C10
  sorting and X1 preparation/sorting remain live and progressing throughout ten
  real seconds, with working tab/selection interactions. This is not 60 Hz proof.
- Complete at diagnostic scope: CSV/XLSX large native-copy bridge scripts with
  page-only complete-value and oversized-copy-preservation checks. Clean `83bbc95`
  passes both cases in 8.9 s; no system clipboard operation was performed.
- Complete: clean `83bbc95` final Node consolidation, **152/152** across 23 files,
  with no failures, skips, cancellations, TODOs or stderr. Product trees remain
  unchanged; do not repeat the closed performance matrix for these test additions.
- Complete at startup scope: clean `069ddea` ordinary `make serve` and unmodified
  headless CSV-path/XLSX-chooser opening, selection/pixel/source checks and owned
  shutdown. Six trial fixtures and the separate intentional preview are verified.
- Added after a reproduced test-only failure: desktop preflight now waits for the
  initialized welcome page instead of its intentionally hidden grid. One focused
  headless UI regression and 33 existing desktop/scroll guard tests pass; the
  native release and real-cadence requirements are unchanged.

## Requirement Reconciliation

All 12 behavioral and eight performance requirements pass within the fixed local
scope. Exact histories and artifacts remain in the
[verification ledger](large-file-workflows-verification.md).
The [per-ID acceptance report](large-file-workflows-acceptance.md) records final
sign-off, formal desktop metrics, legacy gates and current launch evidence.

| Requirements | Current Evidence / Final Boundary |
| --- | --- |
| LQ-01/02 | Threshold/routing, encoding/dialect, ownership, progressive/far windows and all 18 naturally measured opening routes; applicable legacy display checks also pass separately |
| LQ-03/04 | Full search/options/navigation and filter/value/Builder semantics; canonical 270 search / 216 filter cases and current UI regressions |
| LQ-05 | Complete typed/tie/precision semantics, current mode/replay/failure UI tests, 108 revalidated full-source sorts and actual native spill |
| LQ-06 | Eight frozen composition routes / 72 complete result sets, later affected key/ownership lifecycle revalidation, current save/replay tests and two actual large-copy bridge passes |
| LQ-07 | Current path/chooser/sheet/date/region/formula/blank/value UI matrix plus X250/X1/XM/XS natural performance and bounded shared-string evidence |
| LQ-08 | Blocked/queued/late/disconnect/retry UI/backend tests, 72 measured cancellations and six formal load-time desktop interaction passes |
| LQ-09/10 | Source/version checks, current real permission/quota/recovery regressions, eight resource routes, 18 full-source bounded routes and 84 lifecycle cycles including restarts |
| LQ-11/12 | Current locales/themes/desktop-size/narrow-size background flows; AL-02/AL-10 and original applicable nine AP / thirteen LP cases pass. LF-06 query-disable policy is replaced, not its mutation/source guards |
| LQP-01/02/03/04/05/07/08 | Canonical Phase 2 evidence meets non-display exit criteria on the frozen implementation; retain exact workload/method/compatibility scope |
| LQP-06 | 72 cancellations and six actual ten-second 60 Hz query-load trials pass; P95 17.3-17.6 ms, no page task >100 ms |

## Desktop Queue

- Complete: `native-preflight-20261115-continuous` on clean `4e59485` passes
  native task-window screenshots, reversible dialog input and 120 real frames:
  P50 16.7 ms, P95 17.6 ms. The browser stays at [1768,40,1442,980] inside the
  1920x1080 task display; browser/server exit and release-file removal are verified.
  The user permits ongoing use of this task screen and subsequently explicitly
  approves all formal tests/clipboard; the preflight alone is not an LQ/LQP pass. The earlier
  three-minute attempt only verified physical 60 Hz and the Yomado panel capture;
  it expired without a virtual screen or test-browser/native-input proof.
  The separately authorized 15:23:41-15:26:30 attempt verifies Yomado menu open/
  dismiss screenshots, but still creates no work screen and starts no headed
  browser. Physical display layout remains unchanged; that interval has ended.
  A later authorized attempt starting 15:31:31 finds the prior task's saved
  profile already running at 1920x1080/60 Hz. Native target screenshots and a
  reversible browser-dialog operation succeed. The owned runner automatically
  stops at 15:34:15 before release/cadence measurement, so preflight still does
  not pass. Browser/server exit is verified; the pre-existing task screen remains
  running, with the physical main display unchanged. Those interrupted attempts
  remain unqualified; they are not retrospectively promoted by the later pass.
- Complete: the explicitly approved formal interval on clean `808e880` passes
  **33/33**, no retries/skips/failures: six query-scroll, three Alpha clipboard,
  two large-copy bridge, nine AP and thirteen LP cases. All 32 page cases retain
  matching work-screen bounds and empty console errors; AP-02 runs through CLI.
- Complete: independent audit reconciles 100 hashed inputs, original thresholds,
  raw frame/cadence/progress/trace evidence, complete native-copy results, source
  protection, same-renderer RSS and owned cleanup. Original LP-04 passes without
  amending its sampler gates. The old failed/interrupted records remain unchanged.

## Delivery Queue

Complete: the [trial guide](large-file-workflows-trial.md),
[acceptance report](large-file-workflows-acceptance.md) and [milestones](milestones.md)
record the accepted scoped goal without declaring whole M1/M4/M6 complete.
Ordinary launch is verified; final clean `808e880` verification reconfirms
`http://127.0.0.1:62508/`, owned preview identity, all 39 web assets, empty owned
scratch and six unchanged full source hashes. The preview is intentionally left
running; formal test processes have exited. Pre-existing previews and the task
display are not closed. No further test or feature work is queued.
Delivery is finalized in the commit containing this report. Complete the goal
and stop for user feedback.
No MyGo, desktop shell, M7, native XML adoption or new optimization track is added.
