# Large-File Acceptance Summary

Updated 2026-11-15. **Draft: final acceptance is not complete.** This is the
compact per-requirement reconciliation for the active CSV/TSV/XLSX goal, not a
replacement for its fixed thresholds or the historical verification ledger.
No new goal, dependency, desktop shell, MyGo or M7 work is introduced.

## Candidate and Evidence

The production trees remain identical to frozen `c29b383`. The current preview
is built from clean `069ddea`; intervening commits only change tests/docs. Exact
tree identities, runtime, workload boundaries and the compatibility decision are
in the [Phase 2 exit](large-file-workflows-phase2.md). Evidence is not assumed
compatible merely because its commit is an ancestor.

| Evidence | Qualified Scope |
| --- | --- |
| [Frozen functional composition](large-file-workflows-verification.md#frozen-functional-candidate-and-phase-1-exit) | Eight path/chooser routes across C1/C10/X1/all XM sheets, 72 full result sets; later changed sort/ownership paths receive separate revalidation |
| [Phase 2 matrix](large-file-workflows-phase2.md#canonical-evidence) | 594 timing cases in 198 three-run groups, 72 cancellations, eight resource routes, 18 full-source bounded routes, 84 lifecycle cycles including 14 restarts |
| Clean `e4b8888` backend | 17 Go packages, 660 top-level tests / 1907 including subtests; `.cache/alpha/final-backend-e4b8888-*` |
| Clean `158e682` browser | 209 passes, three explicitly reserved desktop cases; `.cache/alpha/phase3-browser-158e682-functional-audit.json` |
| Clean `83bbc95` Node | 152/152 in 23 files; `.cache/alpha/phase3-node-83bbc95.json` |
| Query-scroll / native-copy diagnostics | Two clean headless cases each; validate the harness and page behavior, not native display/clipboard acceptance |
| Clean `069ddea` ordinary startup | `make serve`, unmodified served modules, CSV path/XLSX chooser opening, actual grid pixels and selection, unchanged sources, owned shutdown |

The browser suite's outer collector failed on leaf-title matching after
Playwright exited successfully. The independent ancestry-aware audit verifies
all results and the exact skips; the original collector is not relabelled green.
Earlier product/measurement failures likewise remain failed. The approved
kernel-peak method retains 25-ms samples and gaps, original budgets and the
complete post-drain endpoint. Headless cadence does not establish actual 60 Hz.

## Behavioral Reconciliation

**Ready** means the required background evidence has been reconciled with the
frozen implementation. It is not final sign-off for the goal or permission to
skip cross-cutting legacy gates. **Pending** identifies remaining formal evidence.
Executable coverage is indexed in the
[functional checklist](large-file-workflows-functional-checklist.md#pre-freeze-coverage-audit).

| ID | State | Evidence and Remaining Boundary |
| --- | --- | --- |
| LQ-01 | Ready | Exact below/at/above-threshold routing and ownership, CSV/TSV encoding/dialect cases, both large opening routes, bounded chooser blocks; all 18 natural opening routes. No 10 MB product cap. |
| LQ-02 | Ready | Held reader/range and selected-sheet preview tests, correct far windows/EOF/source coordinates, natural populated pixels plus selection before full preparation. |
| LQ-03 | Ready | Full CSV/XLSX options, highlights, source/view scopes and navigation beyond 10,000 matches; 270 natural search cases and full match/coordinate oracles. |
| LQ-04 | Ready | Complete-value checklist/Builder, nested numeric/date/blank predicates, high cardinality and replacement; 216 natural cases at 0/1/50/100%, with exact full results. |
| LQ-05 | Ready | Stable 1/2/3-key typed/tie/precision semantics and source mapping, 108 post-key-packing full-source sorts, actual native spill and recovery, current failure/replay UI regressions. |
| LQ-06 | Pending | Eight composed routes and 72 complete sets cover open/filter/sort/tail navigation/change/clear/replay. Page-only bounded-copy checks pass; the two actual CSV/XLSX native-copy bridge cases remain unrun. |
| LQ-07 | Ready | Selected-sheet/lazy-part behavior, shared/inline/rich strings, sparse cells, styles/epochs/regions, cached/missing formulas and sheet isolation; X250/X1/every XM/XS timing and bounded-storage evidence. |
| LQ-08 | Pending | Blocked/queued/late/disconnected jobs, retry, cancellation, prior-view retention and close ownership pass; 72 actual cancellation measurements qualify. Six real-display query-load interactions remain. |
| LQ-09 | Ready | Replace/truncate/delete/same-size version changes, sealed uploads, generation/replay guards and immutable sources; retained hashes in full performance/resource/lifecycle workflows. |
| LQ-10 | Ready | Original bounded cache/message/RSS/temp budgets, real quota/permission/recovery paths, 18 bounded routes and five-cycle/restart ownership evidence. No user sources or unrelated caches are removed. |
| LQ-11 | Pending | English/Chinese, system/light/dark and narrow/desktop-size background UI flows, focus/progress/error states and inspected populated screenshots pass. Required native focus/clipboard flows are still reserved. |
| LQ-12 | Pending | Current small-file/workbench/progressive-read correctness and lifecycle regressions pass. Three Alpha clipboard cases and original nine AP / thirteen LP cases remain. LF-06 query-disable assertions are deliberately replaced; mutation/source guards are retained. |

## Performance Reconciliation

The non-display results meet the reviewed Phase 2 exit criteria. The original
three-run, first-use clocks, independent complete-result oracles and all fixture
routes are retained. The latest startup smoke is not another timing trial.

| ID | State | Reconciled Result |
| --- | --- | --- |
| LQP-01 | Ready | All 18 path/chooser routes, three natural interactive first screens each; transfer remains inside the chooser clock. |
| LQP-02 | Ready | 90 groups / 270 search cases; prefix timing only for known prefix hits, exact full scans/counts for middle/tail/absent/many cases. |
| LQP-03 | Ready | 72 groups / 216 filters and 48 applicable first-page groups; empty/tail-only queries retain full-scan requirements and honest progress. |
| LQP-04 | Ready | 36 groups / 108 global sorts, 54 one-key and 54 three-key; full values/order/multiset/source mappings, with first-use preparation included. |
| LQP-05 | Ready | 36 prepared filter/sort window groups, 200 nonadjacent 160-row requests per trial; 54 reuse groups plus parameter/source invalidation checks. Maximum P95 22.201 ms, reuse 67.2 ms. |
| LQP-06 | Pending | 72 cancellation trials, maximum actual release 853.831 ms. C10 sort and X1 preparation/query each still require three real ten-second 60 Hz trials, P95 <=33.4 ms and no app main-thread task >100 ms. |
| LQP-07 | Ready | Eight resource routes, unchanged C1 512-MiB server / combined 1-GiB server and 256-MiB page budgets; bounded rows/payloads, valid process identity and post-drain kernel endpoint. |
| LQP-08 | Ready | 18 full-source bounded routes, affected cancellation coverage and 84 lifecycle cycles including 14 restarts; complete sidecar/staging accounting and unchanged source hashes. |

Exact per-workload maxima and retained exclusions remain in the Phase 2 report
and canonical hashed indexes, not a single blended performance number. These
results do not promise the same latency for every arbitrary CSV/XLSX file.

## Launch and Delivery

Ordinary `make serve` was verified on clean `069ddea` at the default loopback
port 43255. The uninstrumented headless page opened C100 by path and X250 through
file input, displayed expected first-cell values, moved selection down/up and
rendered populated canvases (146 / 141 sampled colors). Browser errors were empty;
source hashes stayed unchanged. Both documents were closed. The owned process
group was intentionally terminated, the server exited and its scratch was removed.
That smoke's temporary service is **not** the persistent preview below.

The intentional preview is [http://127.0.0.1:62508/](http://127.0.0.1:62508/),
PID 51747, binary `.cache/alpha/opencsv-preview-069ddea`, SHA-256
`8dc3896e03f443f3cd5d2ca5083021c66516095e16115eb4865ea6ce668b36cc`.
After its launcher exited, its process/binary identity, health, all 39 tracked
web assets and an unmodified headless welcome screen were verified. Its owned
scratch was empty. This is an intentional user preview, not a running test job;
the three older listeners were left untouched. Availability is point-in-time.

All six trial-guide samples exist. C10/X250/X1/XM full source hashes match their
manifests; C100/C1 full hashes are recorded, with C100 also matching the opening
smoke before/after. No fixtures were regenerated. This read warms filesystem
caches and supplies no new cold-cache performance evidence.

Local records:

- `.cache/alpha/phase3-launch-069ddea.json`, SHA-256 `1cc98400a19cb6779473ee1c2ef8fcc4a91ceda5824e24f8f8a1995ba3e54bba`.
- `.cache/alpha/phase3-delivery-069ddea.json`, SHA-256 `c3b687462abaa262e9f9ce73144c89deca7df050afb636259d0628b6aab4141d`.
- `.cache/alpha/preview-069ddea.json`, preview process/build/ownership record.

## Remaining Exit Work

1. Fresh authorized preflight: task-owned Yomado display, actual target screenshot,
   reversible native input and measured browser 60 Hz. The latest 15:31:31 attempt
   establishes native screenshots and reversible dialog input on the prior task
   profile, but automatically stops before the real 120-frame measurement. Its
   configured 60 Hz is not measured browser cadence; the expired/interrupted
   attempt is not a passing preflight. The empty task screen remains running.
2. Separately agreed formal interval: six query-scroll, three Alpha clipboard,
   two native-copy, nine AP and thirteen LP cases, **33 total**. Do not replace
   these with headless results, stale consent or a screen name alone.
3. Reconcile those artifacts against unchanged gates, confirm owned test cleanup,
   refresh this report and the [trial guide](large-file-workflows-trial.md), verify
   the live URL again and commit delivery. Then complete the goal and stop for
   user feedback. Whole M1/M4/M6 and M7 are not completed by this scoped goal.
