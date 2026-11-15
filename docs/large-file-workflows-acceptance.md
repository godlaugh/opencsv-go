# Large-File Acceptance Summary

Updated 2026-11-15. **Accepted: LQ-01 through LQ-12 and LQP-01 through LQP-08
pass on the reference environment.** This is the compact reconciliation for the
completed CSV/TSV/XLSX goal, not a
replacement for its fixed thresholds or the historical verification ledger.
No new goal, dependency, desktop shell, MyGo or M7 work is introduced.

## Candidate and Evidence

Post-delivery retention update (2026-11-15): at the user's request, historical
generated inputs, unused experiment binaries and project build caches are removed.
Raw JSON/log/trace/image evidence and scripts are compressed under
`.cache/retained-evidence-20261115/raw-acceptance-evidence.tar.gz`; original paths
inside the archive are relative to the repository root. The 17,196-entry inventory
and gzip integrity pass; archive SHA-256 is
`af0310cfa5cfcfe5c92f87cb55f9210437f45d5fddcdb30ac527d9aa538aef8a`.
Key final audit indexes remain expanded. Reproducible temporary fixture files and
old binaries are not part of this raw-evidence archive. All six trial samples are
retained at their original paths with full hashes reverified. This retention change
does not rerun tests or rewrite their historical outcome. Running previews and
shared tool caches are left untouched; see the trial guide and local cleanup log.
In a subsequent explicitly approved cleanup, all 46 historical preview services
are gracefully stopped and their unused binaries removed, recovering another
3.008 GiB. Their ports are no longer listening. Only the current port-62508
preview is retained and passes its health check; all six samples remain present.
The scoped process identities and results are in
`.cache/retained-evidence-20261115/old-previews-cleanup.json`.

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
| Clean `808e880` formal desktop | 33/33, one attempt each, no failures/skips/retries: six query-scroll, two large native-copy, three Alpha clipboard, nine AP and thirteen LP cases; independent audit covers 100 hashed inputs |
| Clean `808e880` delivery check | All six full source hashes unchanged, 39 served assets byte-exact, owned preview identity/health and uninstrumented headless welcome verified again |

The browser suite's outer collector failed on leaf-title matching after
Playwright exited successfully. The independent ancestry-aware audit verifies
all results and the exact skips; the original collector is not relabelled green.
Earlier product/measurement failures likewise remain failed. The approved
kernel-peak method retains 25-ms samples and gaps, original budgets and the
complete post-drain endpoint. Headless cadence does not establish actual 60 Hz.

## Behavioral Reconciliation

**Pass** means the evidence has been reconciled with the frozen implementation,
including applicable legacy and formally authorized desktop gates. This is local
acceptance of the specified scope, not completion of whole M1/M4/M6.
Executable coverage is indexed in the
[functional checklist](large-file-workflows-functional-checklist.md#pre-freeze-coverage-audit).

| ID | State | Evidence and Remaining Boundary |
| --- | --- | --- |
| LQ-01 | Pass | Exact below/at/above-threshold routing and ownership, CSV/TSV encoding/dialect cases, both large opening routes, bounded chooser blocks; all 18 natural opening routes. No 10 MB product cap. |
| LQ-02 | Pass | Held reader/range and selected-sheet preview tests, correct far windows/EOF/source coordinates, natural populated pixels plus selection before full preparation. |
| LQ-03 | Pass | Full CSV/XLSX options, highlights, source/view scopes and navigation beyond 10,000 matches; 270 natural search cases and full match/coordinate oracles. |
| LQ-04 | Pass | Complete-value checklist/Builder, nested numeric/date/blank predicates, high cardinality and replacement; 216 natural cases at 0/1/50/100%, with exact full results. |
| LQ-05 | Pass | Stable 1/2/3-key typed/tie/precision semantics and source mapping, 108 post-key-packing full-source sorts, actual native spill and recovery, current failure/replay UI regressions. |
| LQ-06 | Pass | Eight composed routes and 72 complete sets cover open/filter/sort/tail navigation/change/clear/replay. Both CSV/XLSX actual native-copy bridge cases now verify full mapped values, CSV rows and oversized-write preservation. |
| LQ-07 | Pass | Selected-sheet/lazy-part behavior, shared/inline/rich strings, sparse cells, styles/epochs/regions, cached/missing formulas and sheet isolation; X250/X1/every XM/XS timing and bounded-storage evidence. |
| LQ-08 | Pass | Blocked/queued/late/disconnected jobs, retry, cancellation, prior-view retention and close ownership pass; 72 actual cancellations plus six live-query desktop tab/selection/scroll interactions qualify. |
| LQ-09 | Pass | Replace/truncate/delete/same-size version changes, sealed uploads, generation/replay guards and immutable sources; retained hashes in full performance/resource/lifecycle workflows. |
| LQ-10 | Pass | Original bounded cache/message/RSS/temp budgets, real quota/permission/recovery paths, 18 bounded routes and five-cycle/restart ownership evidence. No user sources or unrelated caches are removed. |
| LQ-11 | Pass | English/Chinese, system/light/dark and narrow/desktop-size background UI flows, focus/progress/error states and inspected populated screenshots; required native focus/clipboard flows now pass. |
| LQ-12 | Pass | Current small-file/workbench/progressive-read correctness and lifecycle regressions, three Alpha clipboard cases and original nine AP / thirteen LP cases all pass. LF-06 query-disable assertions are deliberately replaced; mutation/source guards are retained. |

## Performance Reconciliation

The non-display results meet the reviewed Phase 2 exit criteria. The original
three-run, first-use clocks, independent complete-result oracles and all fixture
routes are retained. The latest startup smoke is not another timing trial.

| ID | State | Reconciled Result |
| --- | --- | --- |
| LQP-01 | Pass | All 18 path/chooser routes, three natural interactive first screens each; transfer remains inside the chooser clock. |
| LQP-02 | Pass | 90 groups / 270 search cases; prefix timing only for known prefix hits, exact full scans/counts for middle/tail/absent/many cases. |
| LQP-03 | Pass | 72 groups / 216 filters and 48 applicable first-page groups; empty/tail-only queries retain full-scan requirements and honest progress. |
| LQP-04 | Pass | 36 groups / 108 global sorts, 54 one-key and 54 three-key; full values/order/multiset/source mappings, with first-use preparation included. |
| LQP-05 | Pass | 36 prepared filter/sort window groups, 200 nonadjacent 160-row requests per trial; 54 reuse groups plus parameter/source invalidation checks. Maximum P95 22.201 ms, reuse 67.2 ms. |
| LQP-06 | Pass | 72 cancellation trials, maximum actual release 853.831 ms. Six actual ten-second 60 Hz query-load trials have P95 17.3-17.6 ms, no page task >100 ms, live progress and correct tab/selection interactions. |
| LQP-07 | Pass | Eight resource routes, unchanged C1 512-MiB server / combined 1-GiB server and 256-MiB page budgets; bounded rows/payloads, valid process identity and post-drain kernel endpoint. |
| LQP-08 | Pass | 18 full-source bounded routes, affected cancellation coverage and 84 lifecycle cycles including 14 restarts; complete sidecar/staging accounting and unchanged source hashes. |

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
smoke before/after. The final AP-02 test regenerated only its owned deterministic
C100 fixture; its final hash matches the earlier inventory. This read warms filesystem
caches and supplies no new cold-cache performance evidence.

Local records:

- `.cache/alpha/phase3-launch-069ddea.json`, SHA-256 `1cc98400a19cb6779473ee1c2ef8fcc4a91ceda5824e24f8f8a1995ba3e54bba`.
- `.cache/alpha/phase3-delivery-069ddea.json`, SHA-256 `c3b687462abaa262e9f9ce73144c89deca7df050afb636259d0628b6aab4141d`.
- `.cache/alpha/preview-069ddea.json`, preview process/build/ownership record.

## Formal Desktop and Delivery

After native screenshot/input and actual 60 Hz qualification on clean `4e59485`,
the user explicitly approved all 33 formal tests and system clipboard use.
Clean `808e880` passes all four serial stages between 15:59:04 and 16:03:04
Asia/Shanghai. All 32 browser-interaction cases retain matching before/after
bounds inside the task display and empty console errors; AP-02 is the CLI case.
The physical main display remains unchanged. No retry, skip or flaky result is
accepted. All six live-query traces and three AP traces are retained.

| Original Gate | Fresh Result |
| --- | --- |
| AP-01 / AP-02 | First grid 50.8-55.2 ms; full C100 index <=402.492 ms, far window <=0.166 ms |
| AP-03 / AP-04 | Cache <=4096 rows and edited-value retention; scrolling P95 17.6 / 17.8 / 18.6 ms, no >100-ms page task |
| LP-01 / LP-02 | C100 interactive <=167.1 ms, C1 <=129 ms; C1 full index <=3335.533 ms, verified windows <=2.186 ms |
| LP-03 / LP-04 | Cancellation with closed source <=167.170 ms; 464 actual RSS samples, max interval 55.085 ms / sample cost 0.326 ms; server +26.859 MiB / page +65.125 MiB, same renderer and <=4096 rows |
| Native copy | CSV/XLSX full mapped cell 12038 bytes and CSV row 12052 bytes; oversized write leaves the prior clipboard intact; sources unchanged and owned scratch removed |

LP-04 passes its original sampler contract without borrowing the separate
Phase 2 kernel amendment. The native-copy records intentionally retain
`acceptance:false` at whole-LQ scope and `nativeClipboardVerified:true` for the
actual bridge; full LQ-06 acceptance combines them with the composition matrix.
All test stages have exited, owned query/copy scratch is removed and the memory
sampler/server/renderer PIDs are gone. Pre-existing preview services and the
pre-existing Yomado task screen are left alone; no further desktop test is queued.

Final background delivery verification at 16:06:39 confirms the live URL above,
its owned process/build, all 39 assets, empty owned scratch and six unchanged full
sample hashes. The headless check is closed, not a new display performance run.
Local evidence:

- `.cache/alpha/phase3-desktop-808e880.json`: `24b16afeeacb5899a5853af5e38c14b5fb56c9a367fb9483a6406c4e6c9d10c2`.
- `.cache/alpha/phase3-desktop-808e880-audit.json`: `3671c35fe85f72561477b42f22ca3bccf00dc18bd0bd3c72564ef38503dc3e1b`.
- `.cache/alpha/phase3-delivery-808e880.json`: `326c83f08b2420d1e498746fd458c4d4125b70488aac5485b034f0905e7b39be`.

The [trial guide](large-file-workflows-trial.md) is the handoff. This closes the
scoped local goal, with no remaining acceptance item. General large-file editing,
`.xls`/`.xlsb`, desktop packaging, whole M1/M4/M6 and M7 remain outside this goal.
DuckDB is the approved native dependency; the libxml2 experiment is not adopted.
Stop after the delivery commit and wait for user feedback; start no new goal.
