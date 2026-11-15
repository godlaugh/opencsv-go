# Large-File Performance Closure Checklist

Status: Phase 2 exited against frozen candidate `c29b383`, 2026-11-15.
This compact index supersedes historical pending lists for navigation, not their
raw records or failures. The full [verification report](large-file-workflows-verification.md)
retains every checkpoint. The [reviewed exit decision](large-file-workflows-phase2.md)
closes the non-display performance matrix, not final formal LQ/LQP acceptance.

## Candidate Identity

The latest measured clean candidate is `c29b383236a5b9348c73de77bba94a77e953b49c`.
Its production binary SHA-256 is
`5938dd49487eea0d3fe818f9f8ca8c32ad05bf79b6ecbb11c8fca9787e0b9948`.
The exit-report commit changes documentation only.

Read-only Git comparisons at `c29b383` establish:

- `cmd`, `pkg`, `web`, `go.mod` and `go.sum` are unchanged since `52e92bb`.
- Performance/resource specs, memory helper and native/kernel observers are
  unchanged since the verified post-drain endpoint candidate `d0d4cdd`.
- `552ea85..c29b383` changes only documentation.

The actual measured environment is M2 Max/64 GiB, macOS 26.6.2, Go 1.24.5,
default PGO, CGO, GOGC 400 and headless Chromium 158.0.8127.18 at 1440x900.
Per-run raw power/storage observations remain with their records. They are not
retroactively copied into older records or claims of filesystem-cold caching.
The libxml2 decoder remains an opt-in experiment, not a production dependency.

## Evidence Map

Counts describe scoped observations, not independent formal acceptance items.
Use original valid current-RSS records as such; only fresh approved-method
records may use kernel peaks. Old failures never receive retrospective credit.

| Gate | Available non-display evidence | Reconciliation boundary |
| --- | --- | --- |
| LQP-01 | Correct interactive first screens in all 18 fixture/open routes, including three-run sort coverage and fresh search supplementation | Select compatible complete groups; preserve event-to-pixels/selection timing, including chooser transfer |
| LQP-02 | Original-view five-search/1%-filter matrix 324/324; fresh search-many supplementation 30/30 | Reconcile search-specific groups and prefix/tail/absent/count boundaries; do not count filter trials as searches |
| LQP-03 | Canonical 216 filter cases, including 15 fresh XLSX first-page trials; 48 applicable first-page groups | Earlier records without page timing do not supply that metric; see the explicit legacy EOF boundary in the exit decision |
| LQP-04 | 108/108 complete repeated sorts, 54 single-key + 54 three-key; immutable chain inventory `complete-sort-inventory-c14c0f3.json` | Key-packing revalidation is complete; filter-status changes must not be mistaken for changes to sorting logic |
| LQP-05 | 200 verified 160-row prepared windows per applicable filter/sort case; explicit three-run search reuse across 18 routes; fresh 12-test reuse/invalidation race coverage | Reconcile earlier CSV/XLSX prefix/no-hit and XM branches with the new ten-route supplement; preserve empty-view non-applicability and changed-source/parameter rejection |
| LQP-06 | Original 72 natural cancellation trials; all 24 key-packing-affected sort trials revalidated; bounded cancellation routes and actual descriptor release | Reconcile unchanged search/filter/preparation paths separately from affected sorts. Real 60 Hz scrolling is reserved for Phase 3 |
| LQP-07 | Eight resource routes: two C1 reading-only, five qualified packed-query routes, one fresh C10 chooser route | Preserve C1's 512-MiB server limit, other 1-GiB/256-MiB limits, metadata bounds and clean-cache versus transient counts |
| LQP-08 | Eighteen complete bounded full-source sort routes; 14 revalidated lifecycle routes, 84 cycles and 14 restarts; cancellation/recovery storage matrices | Enforced logical/allocated bounds are upper bounds; sampled peaks are not exact high water. Reconcile all owned staging/sidecars and cleanup, not only sorter files |

Primary report entry points:

- [Original core search](large-file-workflows-verification.md#core-search-three-run-checkpoint),
  [C10](large-file-workflows-verification.md#c10-three-run-search-checkpoint),
  [XS](large-file-workflows-verification.md#shared-string-three-run-search-checkpoint),
  [X1](large-file-workflows-verification.md#million-row-three-run-search-checkpoint);
  XM records are reconciled in `.cache/alpha/xm-three-run-audit.json`.
- [Filter publication](large-file-workflows-verification.md#completed-filter-publication-checkpoint)
  and [post-drain empty-filter follow-up](large-file-workflows-verification.md#post-drain-kernel-rss-checkpoint).
- [Sort inventory](large-file-workflows-verification.md#phase-2-sort-evidence-inventory),
  [complete inventory and bounded follow-up](large-file-workflows-verification.md#approved-kernel-bounded-completion),
  [search reuse supplement](large-file-workflows-verification.md#search-reuse-route-supplement).
- [Natural cancellation](large-file-workflows-verification.md#complete-natural-cancellation-matrix)
  and [packed-key revalidation](large-file-workflows-verification.md#packed-natural-cancellation-revalidation).
- [Reading-only resources](large-file-workflows-verification.md#current-reading-resource-revalidation),
  [packed query resources](large-file-workflows-verification.md#packed-query-resource-revalidation),
  [fresh C10 chooser resources](large-file-workflows-verification.md#approved-kernel-c10-chooser-checkpoint).
- [Packed bounded sorts](large-file-workflows-verification.md#packed-three-key-storage-revalidation),
  [C10 path completion](large-file-workflows-verification.md#approved-c10-full-validation-completion),
  [C10 chooser completion](large-file-workflows-verification.md#approved-kernel-bounded-completion),
  [lifecycle/restart](large-file-workflows-verification.md#packed-lifecycle-storage-revalidation)
  and [recovery](large-file-workflows-verification.md#bounded-native-permission-recovery).

## Exit and Remaining Work

No new product failure was found in either the 30-case reuse supplement or the
15-case filter-page supplement. Canonical timing and resource indexes now fix
the exact valid groups and exclusions. Reviewed compatibility closes Phase 2;
see [the decision and artifact hashes](large-file-workflows-phase2.md).

The decision separates early first-use-only observations from later page/reuse
measurements, original cleanup observations from fresh post-drain kernel evidence,
and ordinary-host repeats from bounded-volume checks. Do not reopen optimization
or rerun qualified groups merely to improve already passing numbers. Only a
concrete uncovered requirement or demonstrated regression justifies a new run.

Phase 3 now retains the full LQ/legacy regression audit, fresh user consent and
verified Yomado/60 Hz for actual-display/system-clipboard checks, final report,
trial guide, milestone updates, verified launch and owned-resource cleanup.
Do not reuse old desktop consent, mark the goal complete or claim final delivery.
