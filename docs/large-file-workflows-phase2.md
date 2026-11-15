# Large-File Phase 2 Exit

Decision: **Performance Stabilization exits on 2026-11-15** against frozen
candidate `c29b383236a5b9348c73de77bba94a77e953b49c`. No unresolved non-display
performance gate remains in the defined matrix. This is not final LQ/LQP
acceptance: Phase 3 retains the complete functional/legacy audit, freshly
authorized real-display/system-clipboard runs and delivery artifacts.

## Frozen Implementation

Production sources in `cmd`, `pkg`, `web`, `go.mod` and `go.sum` are unchanged
since `52e92bb`. The latest measured ordinary binary SHA-256 is
`5938dd49487eea0d3fe818f9f8ca8c32ad05bf79b6ecbb11c8fca9787e0b9948`.
Git tree/blob identities, in that order:

```text
cmd     cb8e67bb1ff3721016f8500296f5f2c840c58eef
pkg     49db8dabe845e467d5d9c55fb5f8c9962b46670b
web     62cc581c6fc6cacc39b1b5f4df70ffee942fb15f
go.mod  013994ca8fb0d7c18daab782c229d70d71057119
go.sum  21756c0635071b3379d2f501a2d24645877bbc70
```

Runtime: M2 Max/64 GiB, macOS 26.6.2 (25G83), Go 1.24.5, CGO, default PGO,
GOGC 400, headless Chromium 158.0.8127.18, 1440x900. Every retained timing
record agrees on these identities, fresh-context/server policy and first-use
clock. Per-run power/storage observations remain in the raw records; battery
and AC observations are not relabelled as identical power conditions. OS caches
were not flushed or claimed cold. The `xlsxnativebench` prototype is excluded
from the ordinary build and is not an adopted dependency.

## Canonical Evidence

The timing index fixes **198 complete three-run groups / 594 cases**. It selects
groups by fixture, route, workload and prior qualification, not their fastest
number. Original reports equal their runner attachments, have one passing
attempt and retain clean build/source identities. It rechecks **936285** native
RSS observations and 372 metric-to-group assignments. Full-result oracles were
executed in the original trials and independently audited at their checkpoints;
this reconciliation is not another billion-cell oracle execution.

| Requirement | Non-display exit evidence |
| --- | --- |
| LQP-01 | All 18 fixture/path-or-chooser routes, three correct interactive first screens per route; file-input transfer is inside the original clock |
| LQP-02 | 90 search groups / 270 cases; prefix, middle, tail, absent and many-match workloads; prefix timing only applies to known prefix hits |
| LQP-03 | 72 filter groups / 216 cases at 0%, 1%, 50%, 100%; 48 applicable first-page groups; empty and CSV 1%-tail cases require full scanning rather than an impossible prefix page |
| LQP-04 | 36 sort groups / 108 cases, evenly split between one and three keys; all post-key-packing, full global values/order/source-coordinate checks |
| LQP-05 | 36 filter/sort window groups with 200 nonadjacent 160-row requests per trial; 54 search/filter/sort reuse groups; 12 focused reuse/invalidation race tests |
| LQP-06 | 24 natural cancellation groups / 72 cases; maximum actual cancel-to-release 853.831 ms. Real-display scrolling is explicitly not accepted here |
| LQP-07 | Eight resource routes: C1 reading-only both routes, C10/X1/XS combined workflows both routes. Original 512-MiB C1 and 1-GiB/256-MiB other budgets, 4096 clean cached rows and bounded metadata remain unchanged |
| LQP-08 | 18 full-source bounded routes; 14 affected lifecycle routes with 84 cycles including 14 restarts; eight affected bounded sort-cancellation routes plus retained earlier preparation/search/filter storage evidence |

Worst ordinary-host first-use durations across both routes and all selected
workloads, in seconds (every individual run also passes its own gate):

| Fixture | Search | Filter | Sort |
| --- | ---: | ---: | ---: |
| C100 | 0.708 | 0.738 | 1.523 |
| C1 | 5.539 | 4.988 | 11.255 |
| C10 | 56.052 | 52.851 | 140.295 |
| X250 | 9.620 | 9.587 | 9.838 |
| X1 | 49.322 | 51.105 | 51.418 |
| XS | 9.524 | 9.506 | 10.421 |
| XM North | 24.621 | 25.634 | 26.051 |
| XM Central | 25.402 | 25.820 | 25.804 |
| XM South | 25.023 | 25.421 | 26.004 |

Across selected records, maximum prepared-window P95 is 22.201 ms and reuse is
67.2 ms. The combined resource matrix peaks at idle + 738.344 MiB server and
idle + 230.672 MiB page; C1 reading-only server peaks at idle + 28.5 MiB.
These are separate workloads, not a claim that their peaks occurred together.
Bounded-volume timings are never substituted for ordinary-host repetitions.

## Compatibility Decision

Evidence reuse is based on the measured path, not only commit ancestry:

- Early first-use search/filter scans use the same default parsers, predicates,
  source coordinates and fixture contracts. Later search/filter reuse guards
  add ready-result checks but do not reuse anything in a fresh session. Their
  separate reuse/invalidation behavior is proven by the later complete groups
  and focused race tests, not attributed to the early records.
- Partial-window refill, selection reveal and delayed scrollbar fixes affect
  presentation/navigation. Later populated-screen, full window/reuse and
  many-match navigation evidence covers these paths. Earlier full-result
  checks remain full-result checks, not new presentation observations.
- Range-source changes preserve the successful immutable block-transfer path;
  retry/error branches and joined closes are covered by later recovery,
  lifecycle and resource checkpoints. Owned working-copy changes apply to
  import/materialization and cleanup, not the large-source scan oracle.
- Typed key packing changes sorting materially. No pre-packing sort, affected
  sort cancellation/resource or lifecycle result receives automatic credit:
  use the revalidated 108 sorts, 24 sort cancellations, six query-resource
  routes and affected bounded/lifecycle matrices.
- The final `d308708`/`52e92bb` change is bounded filter-status waiting, with an
  immediate first prefix response. It does not change scanning, sort execution,
  row maps, payload schemas, scratch ownership or worker cancellation. The
  61-case backend/sort/lifecycle regression, 26 controller tests, ten filter UI
  cases, 18 ordinary filter trials and current 15 low-selectivity XLSX trials
  cover publication and cancellation interaction. No storage/RSS expansion or
  sort implementation change is inferred from a timer-only status wait.
- For the older 48 retained non-sort cancellation trials, search/filter worker
  termination is unchanged. The index-control join has no outstanding search
  in the preparation workload; source retry is not invoked for cancel. Response
  draining and late-start guards concern overlapping work, covered by later
  functional tests. All eight materially changed sort groups use new repeats.
- Subsequent native XML work is build-tagged experimentation; ordinary binary
  measurements have neither `-tags` nor `-race`. Later commits change only
  tests/docs, not the frozen production implementation.

Fifteen retained CSV 1%-filter records prove exact final count and every output
value/source row, but did not issue an extra request starting at exact EOF.
They supply only that measured scope. Later current filter/window/lifecycle
tests cover EOF behavior; no unmeasured first-page, EOF or reuse field is added
to these historical records. Their tail-only first-page gate is inapplicable.

The approved kernel method applies only to fresh audited workflows with final
renderer identity and confirmed empty scratch before the last kernel read.
Four current-sampler gaps (maximum 777.366 ms) in the fresh C10 single-key third
run are retained. Old interval-valid evidence keeps its original method; old
failed, endpoint-incomplete and isolated passing observations remain excluded.
Enforced storage limits are upper bounds, not claims of exact sampled peaks.

## Reproducible Indexes

All paths below are under `.cache/alpha/`; exact inputs and candidate changes
are recorded in the JSON indexes. Scripts are local evidence tools, not product
dependencies. Their output files use exclusive creation to preserve history.

| Artifact | SHA-256 |
| --- | --- |
| `performance-candidate-c29b383-timing.json` | `1a6668c9b7b2ac2cb389723bc804da5b8410978aaea272a3ac5591c15e1631e1` |
| `performance-candidate-c29b383-resources.json` | `7c9359baed223f32a56d5f57bc31f6571b5e4a0d7d49fff8b9526c81ab75ced0` |
| `filter-page-supplement-c29b383-audit.json` | `4da7deff02364ccb79284ab28809ca563bf27bc932d1bb9dbfd184d2431a40c6` |

The first two indexes reconcile 630 and 297 hashed inputs respectively. Their
`phase2Complete: false` records describe their scoped mechanical audits before
this reviewed compatibility decision, not a newly discovered failed gate.
Five timing-coverage and three storage-bound mutation controls are rejected.
Entry points: `reconcile-performance-candidate.mjs`,
`reconcile-resource-candidate.mjs`, `audit-filter-page-supplement.mjs`.

## Phase 3 Boundary

Do not rerun this valid performance matrix or reopen optimization without a
concrete regression or uncovered requirement. Audit LQ-01 through LQ-12 and
applicable Alpha/workbench/progressive-read evidence against this implementation.
Arrange fresh consent and verified Yomado/60 Hz for real scrolling and system
clipboard checks. Deliver the final report, trial guide, milestones and verified
launch, then stop for feedback. The goal remains active until that delivery.
