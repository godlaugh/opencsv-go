# Next Goal: Fast Large-File CSV and Excel Workflows

Status: Accepted on 2026-11-15. All LQ-01 through LQ-12 and LQP-01 through
LQP-08 pass; Phase 3 acceptance and delivery is complete. Product trees remain
frozen at `c29b383`. Clean `808e880` passes all 33 final desktop cases with no
retries/skips, following native/actual-60-Hz preflight and explicit user clipboard
approval. Independent artifact audit, source/cleanup checks and a fresh live
preview verification pass. See the [acceptance report](large-file-workflows-acceptance.md)
and [trial guide](large-file-workflows-trial.md). Stop for user feedback; do not
automatically start another goal or broaden this scope.

The checkpoint notes below are historical and retain their original boundaries.
Started by the user on 2026-11-11. Phase 1 (Functional Completion) exited on
2026-11-13 against frozen product candidate `419bb2c`; Phase 2 (Performance
Stabilization) met its non-display exit criteria before final Phase 3 sign-off.
The user explicitly approved kernel lifetime RSS
peaks against the original budgets, retaining 25-ms sampling and every interval
gap but not failing solely for a gap when complete kernel evidence is valid.
Old failures remain failed. The earlier 12-case batch's late scratch-file release
remains unqualified. Fresh pilots on clean `d0d4cdd` verify the repaired endpoint
after confirmed empty owned scratch; a subsequent fresh 12-case batch passes
independent full-workflow audits. See the [corrected pilot and checkpoint](large-file-workflows-verification.md#post-drain-kernel-rss-checkpoint).
Execution update approved by the user on 2026-11-12: remaining work proceeds
sequentially through Functional Completion, Performance Stabilization, then
Acceptance and Delivery. The phase exit criteria below govern advancement.
Original scope, fixtures, LQ/LQP thresholds and applicable legacy gates are
unchanged; local optimization is not an independent workstream.

Historical Phase 3 delivery preparation (`069ddea`, 2026-11-15): ordinary `make serve`
passes an uninstrumented background CSV/XLSX opening smoke, including values,
selection, populated pixels, unchanged sources and owned shutdown. All six trial
fixtures are present; manifest-backed full hashes agree. A separate owned preview
at `http://127.0.0.1:62508/` has verified build/health/static assets. The
preparation draft reconciled the then-existing evidence and reserved all 33
formal desktop cases. That checkpoint did not supply additional display consent
or final acceptance; the linked report above now records the later final decision.

Historical Phase 3 checkpoint (`83bbc95`, 2026-11-15): background coverage was
17 Go packages, 152 Node tests and 209 browser cases, with exactly three Alpha
clipboard cases reserved. Clean query-load scroll and large-copy bridge
diagnostics each pass two cases; neither supplies real-display/system-clipboard
acceptance. Production trees remain unchanged. The three-minute desktop preflight
only verifies physical 60 Hz and a Yomado panel screenshot; virtual-screen/native
input/browser cadence still need a fresh authorized attempt. See the
[Phase 3 checklist](large-file-workflows-phase3.md) for the precise remaining
formal/legacy and delivery queue. No final acceptance or goal completion is claimed.

Phase 2 checkpoint (`c29b383`, 2026-11-15): the five missing XLSX first-filter-page
groups pass **15/15** fresh trials. Canonical reconciliation fixes **594** timing
records (270 search / 216 filter / 108 sort), 72 cancellation trials, eight
resource routes, 18 full-source bounded routes and 84 lifecycle cycles. Reviewed
code compatibility and unchanged production identity support **Phase 2 exit**;
see the [frozen-candidate decision](large-file-workflows-phase2.md). No desktop
use or final formal acceptance is implied. Phase 3 now audits the full LQ/legacy
matrix and obtains fresh desktop consent before real-display/clipboard checks.

Earlier Phase 2 checkpoint (`552ea85`, 2026-11-15): all **30/30** targeted
`search-many` trials qualify, covering the ten missing fixture/open-route reuse
groups with three natural runs each. Same-query first-page reuse is at most
**49.8 ms** (<200 ms); every first-use gate, full match/coordinate oracle,
post-drain kernel budget and cleanup check also passes. Focused search/filter
reuse race tests pass all 12 top-level tests (47 including subtests). Explicit
three-run search reuse observations are now available across all 18 fixture/routes,
with earlier branch/sheet evidence retained for compatibility reconciliation.
See the [reuse supplement](large-file-workflows-verification.md#search-reuse-route-supplement).
This closes the identified missing measurement, not the final frozen-candidate
audit or Phase 2 exit. Do not rerun completed groups merely to increase counts.
Next reconcile the existing non-display matrix against one frozen candidate,
then perform the separately authorized Phase 3 acceptance and delivery work.
Use the [compact performance closure checklist](large-file-workflows-performance-checklist.md)
for the current evidence map and precise remaining compatibility decision.

Earlier Phase 2 checkpoint (`c14c0f3`, 2026-11-15): the fresh C10 chooser
three-key bounded-volume workflow qualifies, including all 50000000 rows /
800000000 cells and post-drain kernel peaks. First sorted screen is 167.7797 s
(<180 s); complete bounded coverage is now **18/18**. A hashed evidence-chain
inventory reconciles all **108/108** repeated sort records, without promoting
historical failures. Metadata discovery separately finds ten fixture/open-route
combinations without three explicit identical-search reuse timings. Supplement
those with three natural `search-many` trials per route using the existing
harness, then reconcile exact frozen-candidate compatibility. Existing first-use
search coverage remains valid; it does not supply an unmeasured reuse metric.
See the [bounded completion and reuse gap](large-file-workflows-verification.md#approved-kernel-bounded-completion).
Phase 2 remains open; no desktop authorization or phase exit is implied.

Earlier Phase 2 checkpoint (`dbc6cd2`, 2026-11-15): all three fresh C10 chooser
single-key trials qualify at 89.1957 / 88.6172 / 86.7671 s, with all 50000000 rows
and 800000000 cells verified per run. The separate C10 chooser combined-resource
flow also qualifies. Single-key and three-key coverage are now **54/54 each**,
additional filters **162/162**, resource routes **8/8**. Complete bounded workflows
remain **17/18**, leaving one fresh C10 chooser three-key bounded-volume workflow.
The third sort retains four current-RSS gaps (maximum 777.366 ms); complete
post-drain kernel peaks meet unchanged budgets under the approved method. No old
failure is promoted. See the [C10 kernel checkpoint](large-file-workflows-verification.md#approved-kernel-c10-chooser-checkpoint).
Finish the bounded workflow, then reconcile the frozen candidate/non-display
matrix before Phase 3. No phase exit or desktop authorization is implied.

Earlier Phase 2 checkpoint (`d0d4cdd`, 2026-11-15): fresh three-run groups qualify
C1 path/chooser single-key sorting, X1 chooser empty filtering and XM North path
three-key sorting. Current single-key coverage is **51/54**, three-key **54/54**
and additional filters **162/162**. Resource routes remain **7/8**, complete
bounded workflows **17/18**. All remaining slots in these matrices are C10
chooser: single-key three-run, combined resource flow and bounded three-key
workflow. Run them with the approved peak method and verified post-drain endpoint;
retain their old failures. Phase 2 exit/frozen-candidate compatibility and the
separately authorized Phase 3 desktop/final-delivery gates remain open.

Earlier evidence inventory at `35bc3be` (2026-11-15) reconciles all **96/108** qualified
current-key-packing sort records with their runner attachments and native RSS
samples. The twelve remaining slots comprise **4 failed, 7 unrun and 1 isolated
pass**, across four incomplete groups; none is credited as a completed group.
The retained X1 chooser-empty filter failure is also rechecked. This is a
read-only record audit, not a new performance result or phase exit. See the
[sort evidence inventory](large-file-workflows-verification.md#phase-2-sort-evidence-inventory).
No wholly unattempted ordinary sort group remains. The subsequent method approval
above resolves the recorded decision blocker; failed groups need new evidence.

Earlier Phase 2 checkpoint (`a8a5071`, 2026-11-14/15): C10 chooser three-key
sorting passes all three fresh-session repetitions at 140.2946 / 132.1981 /
131.9148 s (<180 s), with complete source transfer, all 50000000 rows /
800000000 cells per run and valid original RSS evidence. Three-key coverage
advances to **51/54**, leaving XM North path's retained sampling failure.
C10 chooser single-key run 1 publishes its first sorted screen in 92.1428 s but
fails the unchanged RSS interval gate at 161.709 ms; its two remaining trials
are not run. Single-key stays **45/54**, additional filters **159/162**, resource
routes **7/8** and complete bounded workflows **17/18**. See the
[C10 chooser checkpoint](large-file-workflows-verification.md#packed-c10-chooser-sort-checkpoint).
The kernel-peak proposal has been presented again with this new failure and
still awaits approval. No old failure is reclassified, no complete LQ/LQP item
or phase exit is claimed, and no failed group is retried unchanged. Resolve
remaining RSS evidence and verify any approved replacement through the whole
workflow before affected repetitions and Phase 3.

Earlier Phase 2 checkpoint (`1bcabf7`): C10 path three-key sorting passes all
three ordinary-host fresh-session repetitions at 129.4811 / 130.5003 / 129.4511 s
(<180 s). Each verifies all 50000000 rows / 800000000 cells and exact EOF; all
original RSS, window, reuse and cleanup gates pass. Current three-key coverage
advances to **48/54**, leaving XM North path and C10 chooser (three each).
Single-key **45/54**, additional filters **159/162**, resource routes **7/8**
and complete bounded workflows **17/18** remain unchanged. See the
[C10 three-key revalidation](large-file-workflows-verification.md#packed-c10-path-three-key-revalidation).
No kernel-peak method change, historical-failure reclassification, LQ/LQP
acceptance or phase exit is claimed. Continue the unrun C10 chooser sort groups
and address retained sampling failures before Phase 3.

Earlier Phase 2 checkpoint (`eae59c0`): the previously unrun current-key-packing
C10 path single-key group passes all three fresh-session repetitions. First
sorted screens take 85.6317 / 85.2508 / 84.4166 s against <180 s; every run
verifies all 50000000 rows / 800000000 cells and exact EOF. All original native
RSS interval/read/budget gates pass. Single-key coverage advances to **45/54**;
three-key **45/54**, additional filters **159/162**, resource routes **7/8** and
complete bounded workflows **17/18** are unchanged. This uses neither the
proposed kernel-peak method nor retrospective credit for old failures. See the
[C10 single-key revalidation](large-file-workflows-verification.md#packed-c10-path-single-key-revalidation).
The [trial guide](large-file-workflows-trial.md) is now a Phase 2 working draft,
not final delivery or permission to enter Phase 3. The goal remains active.

Earlier Phase 2 checkpoint (`52e92bb`): completed filters now wake a bounded
status request immediately, while the first prefix status remains nonblocking.
The backend/sort/lifecycle regression passes 61/61 cases; the final first-prefix
follow-up passes 26 controller tests and 10/10 filter UI cases. A normal clean
build passes all 18 selected filter performance trials, including three X250
path-50% runs at 9.420-9.537 s (<10 s), with complete results and valid native
RSS samples. Additional-filter coverage rises to **159/162**; single-key
**42/54**, three-key **45/54**, resource routes **7/8** and complete bounded
workflows **17/18** remain unchanged. Historical failures and both test-tooling
interruptions are retained. No complete LQ/LQP item or phase exit is claimed.
See [filter publication checkpoint](large-file-workflows-verification.md#completed-filter-publication-checkpoint).
Next address remaining sampling failures and sort groups before Phase 3;
background testing, original product thresholds and the desktop-consent boundary
remain unchanged. The libxml2 experiment is still independent prototype evidence,
not a production dependency.

A subsequent isolated kernel-RSS diagnostic on base `1fccc90` passes 19 native
controls, three schema tests and one full C1 chooser workflow. It captures
64/128-MiB transient allocations missed by deliberately paused current-RSS
sampling, and reads the same kernel high-water counter for the actual Go server
and Chromium renderer. This is evidence for a proposed measurement-method change,
not adoption or formal acceptance credit. The existing <=100-ms interval gate
remains in force until the user approves a different peak-memory evidence rule;
all raw samples, old failures and original numerical budgets remain. See
[kernel RSS diagnostic](large-file-workflows-verification.md#kernel-rss-high-water-diagnostic).

Earlier Phase 2 checkpoint (`b62bbd7`): typed multi-column keys now share one
physical sort key while logical keys/replay and the generic byte-key store remain
unchanged. A complete C1 Manager diagnostic improves from 14.696 to 10.742 s;
the six-case engine comparison and eight background UI regressions also pass.
The C10 bounded path reaches its first sorted page in 159.5301 s (<180 s), but
the full-result oracle times out at the unchanged 30-minute deadline after
32 million of 50 million rows. This is **not** a completed C10 acceptance case:
the final report/RSS evidence is missing. Cleanup is independently verified.
See [typed key packing](large-file-workflows-verification.md#typed-multi-key-packing).
Bounded wall-time diagnostics on clean `caf39ba` localize a slow C10 segment to
source `ReadAt` calls (76.205 ms of 86.233 ms per 1,024-row window), not the offset
index or test oracle. Four source reads and four validator requests give only
limited improvements; neither experimental change is retained. This does not
establish the cause of the earlier complete-run slowdown or pass its missing gates.
See [traversal attribution](large-file-workflows-verification.md#bounded-mapped-traversal-attribution).
The subsequent same-window replay localizes strong repeat-access sensitivity:
one region's source reads take 78.827 ms initially and 0.747 ms immediately
afterward, with the same requests, coordinates and byte-range summaries. This
does not identify a specific kernel/cache mechanism or repair the prior timeout.
On 2026-11-14 the user approves extending only the C10 whole-test validation
budget from 30 to 60 minutes; the 180-second sort and all other product gates stay
unchanged. The prior timeout remains failed evidence. See [replay evidence](large-file-workflows-verification.md#same-window-source-read-replay)
and [approved next steps](large-file-workflows-verification.md#approved-c10-budget-and-xlsx-prototype).
Do not keep tuning concurrency, flush OS caches, rerun the full failure unchanged
or relax a gate without the required approval.
Revalidate affected multi-key CSV/XLSX and storage groups on this implementation;
historical sort coverage is baseline evidence, not automatic new-candidate credit.

Four previously unrun X250 additional-filter groups pass on clean `2869c83`:
path 100% and chooser 0%/50%/100%, three fresh sessions each. Every full output,
EOF, transport, prepared window/reuse and valid native RSS record is reconciled;
maximum first use is 9.5226 s against <10 s. Additional-selectivity coverage is
now **156/162**, leaving the retained X250 path-50% and X1 chooser-empty failures
(three observations each). This is not a parser optimization or closure of those
failures. See [remaining X250 groups](large-file-workflows-verification.md#previously-unrun-x250-filter-groups).
Clean `01b552e` now passes all 18 C100/C1/X250 three-key revalidation cases:
both routes, three fresh sessions each, with complete row/value/EOF checks.
Maximum first use is 1.523 / 11.255 / 9.640 s respectively, within the original
5 / 20 / 15 s limits. Current-key-packing three-key coverage is **18/54**, not
new credit for the entire historical 108-case matrix. See the
[core three-key checkpoint](large-file-workflows-verification.md#packed-core-three-key-revalidation).
The subsequent clean `6d248e5` checkpoint qualifies another 27 XLSX three-key
cases: X1/XS and XM Central/South both routes, plus XM North chooser. Coverage
is now **45/54** affected three-key cases. XM North path run 1 has correct full
output but four native sampling gaps (maximum 192.453 ms); its group remains
unqualified and is not retried unchanged. See the
[workbook checkpoint](large-file-workflows-verification.md#packed-workbook-three-key-revalidation).
Continue affected storage revalidation and evidence-backed sampling diagnosis.
The remaining ordinary-host three-key groups are XM North path (three) and C10
both routes (six). Do not duplicate qualified groups, change unapproved gates or
claim that later valid sampling fixes old gaps.
Clean `09195f9` now revalidates all **16 non-C10 three-key storage routes** after
key packing, with complete independent row/value/EOF checks inside enforced
logical/allocated budgets. All owned volumes return to baseline and are removed.
This adds storage evidence, not ordinary-host repetitions: three-key coverage
stays **45/54**, filters **156/162**, and C10's two storage routes remain pending.
See [packed storage revalidation](large-file-workflows-verification.md#packed-three-key-storage-revalidation).
The latest directly available host-space sample is about 95 GiB, above the
60-GiB reserve; the earlier request to clear 21 GiB remains withdrawn.
Clean `27b5612` additionally revalidates all **eight affected cancellation storage
routes**: C10/X1, scanning/ordering phases and path/chooser opening. Actual UI
cancellation through worker/handle release takes at most 815.574 ms (<1 s),
retained data remains readable, and all eight volumes return to baseline.
See [packed cancellation storage](large-file-workflows-verification.md#packed-cancellation-storage-revalidation).
These single bounded-volume observations do not replace the 24 affected
ordinary-host cancellation repetitions or multi-key lifecycle revalidation.
Search/filter/preparation cancellation is not rerun merely because sorting changed.
Clean `983c964` now passes all **24 affected ordinary-host cancellation
repetitions**, three consecutive trials for every C10/X1 route and sort phase.
Maximum actual cancel-to-release is 853.831 ms, including response/UI/descriptor
checks; all retained-data and cleanup checks pass. See the
[natural cancellation revalidation](large-file-workflows-verification.md#packed-natural-cancellation-revalidation).
The eight bounded-storage routes and these repeated host observations are
separate evidence. Multi-key lifecycle groups, C10 complete-sort validation,
retained timing/sampling failures and the remaining phase-exit gates stay open.
Clean `911fdea` subsequently revalidates all **14 affected filtered-query lifecycle
storage routes**: 84 cycles, including 14 actual server restarts, with complete
filter/sort/replacement output checks totaling 347760000 cells. All 312 native
engine closures and all owned volume/process cleanup checks pass. See the
[packed lifecycle checkpoint](large-file-workflows-verification.md#packed-lifecycle-storage-revalidation).
These are complete 1%-result workflows inside enforced storage budgets, not
full-source first-use sort or RSS trials. Three-key first-use coverage stays
**45/54**, additional filters **156/162**. The six affected C10/X1/XS resource
routes, C10 complete-sort/storage validation, retained failures and the remaining
phase-exit gates still need closure; no full LQ/LQP item is accepted.
Clean `48edb8f` now qualifies **5/6 affected query-resource routes**: C10 path
and X1/XS both routes. Valid native samples give maximum server/page increments
of 736.750/230.672 MiB, below the unchanged 1-GiB/256-MiB budgets. C10 chooser
completes its functional/cache/transport/cleanup checks but fails native sampling
validity with a 126.303-ms gap (>100 ms); its peak-memory gate stays unproven.
Only the four previously unrun XLSX cases are subsequently executed, all passing;
the failed C10 route is not retried. See the
[packed resource checkpoint](large-file-workflows-verification.md#packed-query-resource-revalidation).
The gap is dominated by 125.966 ms of native waiting, not its 0.307-ms RSS reads;
the cause is not established. Preserve this failure alongside the older sampling
gaps. C10 chooser resource evidence, full-sort validation, retained latency
failures, single-key reconciliation and formal acceptance remain open.

Clean `a5a0b05` begins current-candidate single-key revalidation. C100 path and
chooser each pass three fresh sessions, with first use at most 1.1196 s and
complete 720000-row/8640000-cell results per run. Current single-key repeated
coverage is **6/54**, separate from the **45/54** three-key cases. C1 path run 1
and chooser run 2 retain native sampling gaps of 143.788 and 111.139 ms; both
full outputs are correct but neither route has a qualifying three-run group.
Chooser run 1 is only an isolated pass. The second runner selects only previously
unrun cases and stops at its first failure; neither failed case is retried.
Across the non-C10 selection, 39 unique cases remain unrun (36 XLSX and three
remaining C1 repetitions). See the
[single-key checkpoint](large-file-workflows-verification.md#packed-single-key-checkpoint).
Both new gaps are dominated by native waiting, in different workflow phases;
the underlying cause remains unproven. No sampler, timing budget, scheduler or
power setting is changed. Do not use isolated successes or prior-candidate
single-key results to fill these groups. This checkpoint does not close phase 2.

Clean `011c0e4` now passes all **36 previously unrun XLSX single-key cases**:
X250/X1/XS and all three XM worksheets, both routes, three fresh sessions each.
All 18 million result rows / 552 million cells and exact EOF are verified;
44489 native samples remain within 100 ms (maximum 95.646 ms), and nine independent
ZIP checks confirm selected-sheet transfer coverage. Current implementation's
single-key repeated coverage is now **42/54**, retaining C100's six prior cases;
product/harness sources are unchanged between these two documentation commits.
Both C1 and both C10 single-key route groups remain unqualified. Three-key
coverage stays **45/54** and additional filters **156/162**. See the
[XLSX single-key checkpoint](large-file-workflows-verification.md#packed-xlsx-single-key-revalidation).
Power switches from AC to battery during North path run 2, with unchanged
settings; all actual before/after states are retained. These passing observations
do not repair prior sampling failures or authorize a timer/priority change.

Clean `6ddf7cb` now revalidates both **C1 reading-only resource routes** after
source staging/retry/cleanup changes since their historical `f633cdf` evidence.
Each performs 100 actual grid jumps plus small-tab editing and cleanup; all 1045
native samples validate, with at most 28.500/136.906 MiB server/page increments
under the unchanged 512/256-MiB legacy budgets. This brings current background
resource coverage to **7/8 routes**, retaining the five qualified query routes;
C10 chooser remains failed. This is neither first-use/query timing nor formal
desktop LP-04 acceptance. See the
[reading resource checkpoint](large-file-workflows-verification.md#current-reading-resource-revalidation).
No failed workload is retried or repaired by these two passes. Repeated sort and
filter coverage stays unchanged; phase 2 remains active.

The sampler now records its own requested QoS, relative priority and nice value
without setting them. One instrumented C1 chooser single-key diagnostic records
1811 samples at requested QoS 33 / relative priority 0 / nice 0; its maximum
gap is 38.719 ms and the complete result is correct. This is not a reproduction
of the old gap, an effective-priority measurement or a qualifying repeated group.
Do not infer a priority repair or retry failures unchanged from it. See the
[live sampler diagnostic](large-file-workflows-verification.md#live-sampler-requested-policy-diagnostic).
The user approves both the C10 whole-test-budget extension and an independent
libxml2 XLSX decoder prototype on 2026-11-14. Only the total C10 sort-test timeout
changes now. The prototype must remain outside normal application builds until
its complete semantics, bounded resources, cancellation and speed are measured
and a separate production-integration decision is approved.

Clean `653b5f6` now completes the previously timed-out **C10 path three-key
bounded-storage workflow** under that approved 60-minute total budget. First
sorted result takes **169.2386 s**, still below the unchanged 180-second gate.
All 50000000 rows / 800000000 cells and exact EOF pass; the whole test takes
36.149 minutes. All 68705 native samples validate (maximum interval 54.460 ms),
memory remains within the original budgets, and the owned volume/processes
are fully cleaned up. Current full-source three-key storage coverage is **17/18**;
C10 chooser remains pending. See the
[approved C10 completion](large-file-workflows-verification.md#approved-c10-full-validation-completion).
This enforced-volume observation does not fill ordinary-host repeated groups:
single-key coverage remains **42/54**, three-key **45/54**, additional filters
**156/162**, and resource routes **7/8**. Old failures stay in the ledger, no full
LQ/LQP item is accepted, and the isolated XLSX prototype is the next active work.

The isolated native XLSX foundation is now committed as `ca44338`; tagged unit
and focused race tests pass, and normal builds exclude it. One full-decoder
Go/native pair for each X250/X1/XS/XM verifies all six worksheets, totaling
184000352 cell checks across both engines. Observed decode-time reductions are
10.2-12.6%, with native process RSS high water at most 29.594 MiB. These are
single, OS-cache-warm diagnostic observations, not three-run groups, product
latencies or formal incremental-memory evidence. See the
[full prototype comparison](large-file-workflows-verification.md#native-xlsx-full-fixture-comparison).
Three frozen-binary observations per engine/fixture now qualify the isolated
comparison (24 processes, 552001056 cell checks). Median decode improvement is
7.87-12.55%, not an application speedup. The dependency review identifies an
upstream untrusted-input warning and a process-global loader unsuitable for
production; recommendation is **not to adopt the prototype as-is**. See the
[repeated comparison and adoption review](large-file-workflows-verification.md#native-xlsx-repeated-comparison).
Clean `126a684` also completes six real X1/XS cancellation/retry cycles with
114000168 fully verified cells, all 24 captured cache handles closed and no
owned cache remaining. Maximum standalone cancel/cleanup is 7.317 ms and
process RSS high water is 33.203 MiB. This concludes the scoped independent
experiment with a do-not-adopt-as-is recommendation; see the
[lifecycle results](large-file-workflows-verification.md#native-xlsx-frozen-lifecycle-results).
Continue original phase-2 work, starting with the unrun C10 chooser full-source
storage route and evidence-backed Go-path latency/sampling diagnosis. Native
integration remains unapproved and is not a new requirement of this goal.
Do not reuse application acceptance credit on the experiment's behalf.

Clean `7cf2be3` now completes all C10 chooser full-result/storage checks in
41.6034 minutes under the approved total budget. First sorted screen is
**167.9749 s**, still below 180 s; all 50 million rows / 800 million cells,
bounded upload, enforced logical/allocated storage and cleanup pass. Two native
RSS gaps (**106.763/101.693 ms**) retain a failed complete workflow. Full-result/
storage evidence now covers 18/18 routes, while complete passes stay **17/18**.
Repeated-sort, filter and resource counts are unchanged. Preserve the failure
and investigate the measured wait-phase gaps without an unchanged retry; continue
the original Go-path latency work. See the
[C10 chooser checkpoint](large-file-workflows-verification.md#c10-chooser-complete-result-and-retained-sampling-failure).

Two bounded diagnostics on `426d12a` leave the implementation unchanged. A fixed
ten-minute comparison finds no >100-ms gap in any of the original/ordinary/
critical timer modes, so it does not reproduce or repair the retained failures;
no sampler change is adopted. A three-pair Go worksheet-byte-input experiment
checks all 36000144 cells but improves the median only 1.43% and worsens the
maximum 0.29%; reject that adapter. See the
[timer comparison](large-file-workflows-verification.md#bounded-timer-comparison)
and [byte-input decision](large-file-workflows-verification.md#rejected-go-byte-input-adapter).
Next measure X250 backend completion versus status/grid publication before
changing the polling path. No acceptance count or gate changes.

The `3e712a2` three-run X250 path-50% diagnostic now attributes 153/182 ms
of two completion delays to the next client poll, with approximately 1 ms HTTP
delivery. Full identities are correlated with disjoint run clock windows because
restarted servers reuse IDs. The bounded fix moves the existing 200-ms progress
interval into a cancellable status wait that wakes on filter termination; sort,
parser, sampler, fixtures and acceptance clocks stay unchanged. Unit/lifecycle
coverage accompanies the change. Post-change diagnostics, affected clean-run
performance groups and regressions remain necessary; no coverage count changes
yet. See [publication evidence](large-file-workflows-verification.md#filter-completion-publication-diagnostic).
The first post-change diagnostic on `d308708` confirms sub-millisecond observed
completion-to-headers delivery, but exposes an extra 200-ms first-prefix wait.
Restore the immediate initial query, retaining bounded subsequent waits; 26
controller tests and 10 filter browser cases pass for that frontend-only follow-up.
The earlier 61-case regression passes after removing duplicated full oracle
values from Playwright's step metadata; its initial runner OOM stays recorded.

FC-01 through FC-05 have functional checkpoint coverage. One clean candidate
passes all eight C1/C10/X1/every-XM path/chooser compositions, including 72 complete
result sets. Reconciled regression covers 156 unique background cases, all 17 Go
packages, focused race/socket checks and 42 Node tests. A saved-view test now waits
for persistence completion; the initial failure and corrected runs are retained.
No product sources changed during FC-05. See the current
[functional checklist](large-file-workflows-functional-checklist.md) and
[phase-exit evidence](large-file-workflows-verification.md#frozen-functional-candidate-and-phase-1-exit).

The first actual-server/browser performance slice now has a repeatable
`test-large-workflows-perf` target: C1/X250, path/chooser, tail search and 1% filter,
three fresh-session runs each. The original frozen binary passed C1 but retained
12 genuine X250 first-use failures. Default Go PGO build `4391ffb` now passes all
24 cases: X250 first use is 9.303-9.605 s against the unchanged 10 s limit, and
C1 remains within its 8 s limit. An all-request Playwright interception inflated
earlier chooser timings; it is removed before measurement. No read-ahead or
dictionary-page-size experiment was retained. The profile changes compiler
optimization, not parsing semantics, cache limits or runtime dependencies.
See the [first-use evidence](large-file-workflows-verification.md#phase-2-first-use-harness)
and [PGO checkpoint](large-file-workflows-verification.md#profile-guided-build-checkpoint).

The expanded harness enumerates 324 original-view search/1%-filter cases across
all required main fixtures and worksheets. Clean candidate `05b0fd0` now passes
the 108-case C100/C1/X250 slice: both ordinary opening routes, beginning/middle/
tail/absent/many searches and 1% filters, three fresh sessions per workload.
Maximum first use is 0.722 / 5.539 / 9.620 s respectively, under unchanged limits.
This run exposed and repaired search navigation ahead of delivered index progress;
six deterministic cases, 45 affected UI cases and the natural three-run matrix
revalidate that repair. The earlier interrupted run remains in the ledger.
See the [core search checkpoint](large-file-workflows-verification.md#core-search-three-run-checkpoint).

Clean `71aef47` also passes all 36 C10 path/chooser cases, with the same product
and harness sources as `05b0fd0`. The 11.3 GB / 50-million-row fixture reaches an
interactive first screen in at most 106.1 ms; full first use is at most 56.051 s.
All 4,166,667 many-match locators and 500,000 filtered rows / 8,000,000 cells are
checked per applicable run. Thus 144 of the 324 enumerated cases have repeated
checkpoint evidence. See the [C10 checkpoint](large-file-workflows-verification.md#c10-three-run-search-checkpoint).
A separate deterministic test confirmed that `CloseAll` could return before
another already-removing session finished reader cleanup. A lifetime-count repair
now passes repeated manager/real-HTTP tests, both full Go build modes and focused
race checks. Clean repair `208c1be` also passes all 51 affected background UI
cases and two natural chooser checks (C10 prefix search, X250 1% filter). This
restores the affected functional closure, not the natural shutdown/cancellation
timing or original resource gates. Its interim preview is
**http://127.0.0.1:59266**; existing previews remain untouched.

Clean `07056df`, with the same product/harness sources as `208c1be`, additionally
passes all 36 XS cases: the 250,000 x 24 workbook with two million shared strings.
Maximum first screen is 2.306 s, prefix hit 404.4 ms and full first use 9.523 s.
All 250,000 many-match locators and every filtered row/cell are checked per run.
Three-run evidence now covers 180/324 cases; see the
[shared-string checkpoint](large-file-workflows-verification.md#shared-string-three-run-search-checkpoint).

Clean `7617a35` also passes all 36 X1 cases, with unchanged product/harness
sources: the 1,000,000 x 32 workbook opens interactively in at most 1.205 s,
finds its prefix in at most 301.8 ms and completes first use in at most 49.321 s.
All 199,998 many-match coordinates and 10,000 filtered rows / 320,000 cells are
checked per applicable run. Repeated evidence now covers 216/324 cases; see the
[million-row checkpoint](large-file-workflows-verification.md#million-row-three-run-search-checkpoint).

The harness now records read-only power/settings and filesystem snapshots before
measurement and after cleanup. Thirteen helper tests and two short clean-candidate
UI checks pass; this does not expand the 216-case repeated slice. See the
[environment checkpoint](large-file-workflows-verification.md#per-run-host-environment-observations).

Prepared-window/reuse checks expose and repair ordinary filtering's repeated
full scan. Clean `72f2451` passes three fresh-session runs each of C100 path 1%,
C100 chooser 0% and X250 chooser 1% filtering: identical-query first pages take
47.0-66.2 ms, versus the original <200 ms gate, and nonempty prepared-window P95
is at most 2.064 ms. Initial first-use limits remain unchanged and pass separately.
Focused Go/HTTP/race tests, 22 Node tests and 40 affected UI regressions pass.
This is a bounded current-view reuse checkpoint, not all of LQP-05. The current
independent preview is **http://127.0.0.1:50506**; earlier previews are untouched.
See the [filter reuse checkpoint](large-file-workflows-verification.md#completed-filter-reuse-three-run-checkpoint).

Clean `e2e78b8` also passes 18 three-run C100/X250 prefix/absent/many search
trials: identical-query first pages take 45.0-48.7 ms with the exact completed
identity, while initial first-use gates still pass independently. All complete
match coordinates/ranges/EOF and beyond-10,000 navigation are verified, and 22
affected search UI regressions pass. This is not all-fixture reuse acceptance.
The newest independent preview is **http://127.0.0.1:55713**; earlier previews
remain untouched. See the [search reuse checkpoint](large-file-workflows-verification.md#completed-search-reuse-three-run-checkpoint).

Clean `43557a3` completes all **108** XM original-view search/1%-filter cases:
three 500,000 x 32 sheets, both opening routes and three fresh sessions per
workload. Valid trials reach the selected interactive sheet within 3.415 s,
complete first use within 25.402 s, publish the first filter page within 956.7 ms
and repeat search/filter within 50.1/67.2 ms. One earlier 126.452 ms RSS gap is
retained as invalid sampling; its affected group is repeated without changing
the sampler or thresholds. All full-result/EOF oracles pass. Multi-sheet chooser
accounting now verifies exact partial blocks rather than incorrectly requiring
unselected sheets to upload. The original 324-case matrix has repeated checkpoint
coverage, not complete LQP acceptance. See the [multi-sheet checkpoint](large-file-workflows-verification.md#multi-sheet-three-run-search-checkpoint).

Clean `1868916` completes the two-route, one/three-key, three-run sort matrices
for C100, C1 and X250: **36/108** first-use sort cases now have checkpoint
coverage, with prepared windows and exact-identity reuse in all 36. C1 validates
all 5,000,000 rows / 80,000,000 cells per trial, reaches its sorted first page
within 15.304 s and repeats within 64.9 ms. Every C1 trial observes real spill;
valid RSS sampling remains within the original interval/budgets. A separate
145.163 ms sampling-gap failure during post-timing result verification is retained
and repeated unchanged; it is not accepted as peak-memory evidence. No production
or measurement configuration changes. See the [CSV/X250 sort checkpoint](large-file-workflows-verification.md#csv-and-x250-complete-sort-matrices).

Initial C10 path one-key and chooser three-key probes now verify all 50,000,000
rows / 800,000,000 cells and exact EOF, with first-use observations of 85.017 s
and 172.561 s. Neither is an accepted performance trial: native RSS gaps reach
108.185 / 190.033 ms. A separate three-key attempt hits the test's 15-minute
overall timeout after returning its sorted first page in 176.194 s. Harness-only
repair `d15311c` preserves pre-oracle evidence and million-row progress, and gives
C10 sorting 30 minutes for the whole test; the query gate remains 180 seconds.
Two smaller regression cases preserve their full-result digests. All failures
remain recorded, and valid sort coverage stays **36/108**. See the
[C10 probe evidence](large-file-workflows-verification.md#c10-sort-probes-and-oracle-progress).

Sampler diagnostic commit `46a6762` now attributes every interval to the preceding
output/wait, the next read's scheduling gap and its two native reads. Sequence
and phase-sum checks retain rather than hide missed intervals. Ten self/helper
tests and five short application regressions pass. A 600-second low-load probe
records 20,594 samples with maximum gap 43.013 ms, without reproducing the natural
C10 failures. This adds diagnosis, not a sampler fix or acceptance coverage.
See the [interval diagnostic record](large-file-workflows-verification.md#native-rss-interval-diagnostics).

Clean `74a0af7` now passes one instrumented C10 chooser three-key trial: first
screen 114.2 ms, first use 168.628 s, all 50,000,000 rows / 800,000,000 cells and
EOF verified, prepared-window P95 6.856 ms, and identical-sort reuse 64.7 ms.
All 20,586 native samples validate; maximum interval is 40.590 ms. This adds one
valid observation, bringing sort coverage to **37/108**, not a completed C10
three-run group. Previous failed trials remain invalid, and the intermittent
sampling problem is not declared fixed. See the
[instrumented C10 observation](large-file-workflows-verification.md#instrumented-c10-sort-observation).

Clean `f8bea77` completes all 12 XS one/three-key sort repetitions and 18 XS
0%/50%/100% filter repetitions across path and chooser opening. Maximum first
screen is 2.280 s, sort first use 9.638 s, filter first use 9.505 s and nonempty
filter first page 139.6 ms. Every result row/cell and EOF is checked; prepared
window P95 is at most 2.027 ms and actual same-query reuse at most 66.8 ms.
Sort observations now cover **49/108**, with 59 C10/X1/every-XM cases remaining.
Screenshot inspection found that empty filtered grids incorrectly said "No file
open". Rendering-only repair `6397186` distinguishes open empty grids, localizes
the message and removes empty selection/grid lines. All 23 affected UI tests and
six clean XS empty-filter repeats pass; earlier timings retain their measured
commit identities. See the [XS matrix and repair record](large-file-workflows-verification.md#shared-string-sort-and-selectivity-matrices).

Clean `342b639` adds all 12 X1 path/chooser one/three-key sort trials: first
screen at most 1.221 s, first use 51.967 s, identical-sort reuse 67.0 ms and
prepared-window P95 3.758 ms. Each verifies all 1,000,000 rows / 32,000,000 cells
and EOF; all 29,296 native RSS samples validate with a maximum gap of 56.404 ms.
Sort observations now cover **61/108**, leaving 11 C10 and 36 every-XM cases.
Both runners use the same clean implementation and full-result digests agree.
See the [X1 sort matrix](large-file-workflows-verification.md#million-row-xlsx-sort-matrix).

Clean `5fc705f` adds all 36 XM North/Central/South path/chooser sort trials,
each validating 500,000 rows / 16,000,000 cells and EOF. Maximum first screen
(including required sheet switching) is 3.483 s, first use 26.237 s, reuse
69.5 ms and window P95 2.356 ms. All 45,128 native samples validate, with a
39.006 ms maximum gap. Independent ZIP-payload auditing verifies full required
parts and only partial unselected-sheet coverage for all 18 chooser trials.
Sort observations now cover **97/108**, leaving 11 C10 cases; other gates are
unchanged. See the [three-sheet matrix](large-file-workflows-verification.md#three-sheet-xlsx-sort-matrix).
An isolated pinned-engine probe also confirms an internal spill high-water
counter survives file release, while profiling-file output remains correctly
blocked by the existing security setting. Product integration and all other
owned-storage coverage remain pending; this is not resource acceptance.

Clean `e665e10` adds the first complete C10 direct-path one-key three-run group.
First screen is 84.8-93.8 ms, first use 83.418-85.033 s, identical-sort reuse
64.4-66.1 ms and prepared-window P95 at most 1.138 ms. Each trial validates all
50,000,000 rows / 800,000,000 cells and exact EOF. All 51,061 native samples
validate, with maximum gap 55.597 ms; server/page RSS increases are at most
701.797 / 37.188 MiB. Sort observations now cover **100/108**; eight observations
remain uncovered, and the other three C10 route/order groups still need complete
three-run evidence. See the [C10 repeated checkpoint](large-file-workflows-verification.md#c10-path-one-key-three-run-checkpoint).
An isolated native-driver probe now collects spill peaks through one explicitly
allowed owned file, with other tested file reads/writes still rejected. Disabling
profiling during work loses the peak and is rejected; keeping internal profiling
enabled with `no_output` preserves it for a final diagnostic write. These are
measurement probes, not product changes or LQP-08 acceptance. See the
[owned-profile investigation](large-file-workflows-verification.md#owned-native-profile-output).

Clean `9ec75ed` completes C10 direct-path three-key repeats: first use is
166.382-167.396 s, all 50,000,000 rows / 800,000,000 cells and EOF match, and
all 95,592 native samples validate (maximum gap 80.095 ms). Sort coverage advances
to **103/108**, with both C10 chooser groups still requiring complete three-run
evidence. The same runner then stops on a genuine 162.750 ms RSS interval in
chooser one-key run 1; five later cases do not run. That case's complete result
and 88.734 s first-use observation are retained, but it is not accepted as
peak-memory/performance evidence. The delay is attributed to the native wait
phase, not proven to any particular OS cause; no sampler, priority or power
change is made. See the [three-key group and retained failure](large-file-workflows-verification.md#c10-path-three-key-group-and-chooser-sampling-failure).

A production, headless natural-cancellation harness now covers C10 scanning/
ordering, X1/XS preparation and X1 scanning/ordering. Clean `8a8be3f` passes all
18 three-run cases: cancellation through the actual UI click, joined response
and observed descriptor/owned-directory release is at most 678.511 ms, below the
unchanged strict 1000 ms gate. All source hashes and post-close handle/storage
checks pass; all 24 recorded test PIDs exit. Retained indexed prefix storage is
distinguished from cancelled worker resources. The run records Battery Power
98% to 93%, not an AC-controlled environment. See the
[natural cancellation checkpoint](large-file-workflows-verification.md#natural-cancellation-three-run-checkpoint).
Chooser/search/filter cancellation, uncached retained-window checks, five cycles/
restart and exact temporary high-water remain required; these 18 cases do not
close all of LQP-06/LQ-10/LQP-08 or the authorized desktop gates.

The follow-up harness enumerates 72 cancellation repetitions across both ordinary
opening routes, including C10/X1/XS search/filter. It distinguishes closed query
writers from retained partial-result readers/shared browser staging and verifies
fresh windows beyond the browser cache. Four descriptor tests and the 12-case
query development pilot pass; clean repetitions are pending. See the
[expanded harness](large-file-workflows-verification.md#expanded-cancellation-harness).

The first expanded clean batch passes three complete C10 groups (**9/72** cases),
then stops on `ERR_NETWORK_CHANGED` in chooser ordering despite passing body
cancellation/window/cleanup assertions. The failed case and 62 unrun cases remain
explicit; no network cause is proven. Added request/console URL and lifecycle-phase
telemetry passes a short chooser preparation pilot without changing error policy
or application behavior. The remaining 21 groups / 63 cases require repetitions,
including the entire failed chooser ordering group. See the
[interruption and diagnostics](large-file-workflows-verification.md#cancellation-network-interruption-and-diagnostics).

The subsequent 63-case batch stops at 37 passed / 1 failed / 25 unrun: a chooser
source poll returns 404 during tab close. Twelve complete groups (36 cases) pass
their scoped audit, with maximum cancellation 687.463 ms; the failed case remains
invalid despite successful body assertions. A frontend pause/join repair now
passes 37 related Node tests and all 67 affected UI regressions, including four
deterministic close-order cases, preserving the source when a close is rejected.
A worksheet-switch test's stale-ready synchronization is corrected after trace
inspection; its initial failure remains recorded. A clean natural matrix is pending;
close-time 400/404 transport errors are now explicitly rejected. The previous
network-change failure is not attributed to this defect. See the
[close-order checkpoint](large-file-workflows-verification.md#chooser-close-ordering-repair).

Clean repair `8ff8411` now passes **all 72 natural cancellation repetitions** in
one 26.1-minute run: both ordinary opening routes, three fresh sessions each,
with maximum cancel-to-release 760.228 ms and no console/non-abort transport
errors. The independent audit checks 35,520 uncached cells, 360 retained search
locators, unchanged source files, all 78 recorded test PIDs exited and empty owned
storage after close. The separate maximum tab-close observation is 1951.584 ms,
not misreported as subsecond cancellation or close latency. Historical failures
remain recorded. This completes the enumerated cancellation matrix, not full
LQP-06/LQ-10/LQP-08: exact high-water, five cycles/restart, broader resource gates
and authorized desktop acceptance remain. See the
[complete matrix](large-file-workflows-verification.md#complete-natural-cancellation-matrix).

The next C100/C1/X250 filter-selectivity slice adds 21 valid repetitions across
seven complete 0%/50%/100% groups. C100 first use is at most 737.8 ms; C1 path
0%/50% at most 4987.5 ms. First matching pages, 200 prepared windows, identical
reuse and complete source/value oracles pass. The next C1 path 100% case is
invalidated by a browser `ERR_NETWORK_CHANGED`, despite valid body assertions;
29 cases remain unrun. Request URL/phase diagnostics are added without changing
product behavior, retry policy or thresholds. The remaining 30 repetitions and
all broader resource/acceptance obligations stay open. See the
[selectivity baseline](large-file-workflows-verification.md#core-filter-selectivity-baseline).

Clean `2f2cf3a` adds 15 more observations in complete three-run groups: C1 path
100%, every C1 chooser selectivity and X250 path empty. C100/C1 now cover both
routes and all additional selectivities; retained XS/C100 evidence brings this
coverage to **57/162** complete-group repetitions. The runner stops at 17 passed /
1 failed / 12 unrun: X250 path 50% run 3 takes 10.1212 s against <10 s and has a
107.912 ms native RSS gap. Its first two passing observations do not complete the
group. The gap is in the wait phase during the later full-result oracle, distinct
from the first-use overrun. No non-abort network errors recur. Both failed batches,
all source checks and cleanup evidence remain intact. A single 64-to-256 KiB
row-write-buffer diagnostic trial improves total profiled time by only 0.7% and
is reverted; no product change or sampler fix is retained. See the
[CSV checkpoint and XLSX failure](large-file-workflows-verification.md#core-csv-filter-checkpoint-and-xlsx-margin-failure).

A second X250 profiled API trial combines the larger write buffer with a 1 MiB
publication interval and improves total time by only 0.186%. Both edits are
reverted. Two successive trials lack material benefit, so buffer/publication
tuning stops; neither repairs the failed natural 50% case. See the
[closed batching direction](large-file-workflows-verification.md#xlsx-batching-direction-closed).

Default-off native spill accounting now follows real queryview sort, position-
map and mapped-search connections, retains peaks through cleanup/recovery and
rejects incomplete measurements instead of reporting zero. Full queryview,
focused race, complete mapped-result and upper document/HTTP regressions pass.
This is component groundwork only: Manager/HTTP/harness integration, non-native
files, allocated storage, five cycles/restart and whole LQP-08 remain pending.
See the [native accounting checkpoint](large-file-workflows-verification.md#opt-in-native-storage-accounting).

Native accounting now reaches the production Manager/HTTP/CLI through a separate
`-native-storage-diagnostics` flag; ordinary memory diagnostics remain unchanged.
Release counts publish only after native handle close. All four affected Go
packages, focused race/test-build suites and two headless CSV/XLSX production
workflows pass. The latter check every 8 KiB value, native-memory recovery,
mapped search, close/restart and retained metrics. This still excludes non-native
and allocated storage and the full five-cycle matrix. Screenshot geometry also
confirms a 23-pixel last-row clipping defect after the long-match preview opens;
query coordinates are correct, but complete UI acceptance is not established.
See the [end-to-end diagnostic checkpoint](large-file-workflows-verification.md#native-storage-end-to-end-diagnostics).

The long-match tail-reveal clipping is now repaired: final scrolling uses the
post-fragment canvas dimensions and preserves a manual selection made while the
fragment response is pending. All 23 related headless cases pass, with two further
CSV/XLSX checks confirming actual 1440x900 and 390x844 geometry, plus 30 Node tests.
A newly added test's missing tab cleanup is fixed without changing the product
session limit. This closes that demonstrated reveal regression, not full UI or
performance acceptance. See the [tail-reveal repair](large-file-workflows-verification.md#long-match-tail-reveal-repair).

Five same-server query cycles plus a fresh restarted cycle now pass for C1 path
and X1 chooser, checking 20,160,000 complete result cells and releasing all owned
large-file handles/caches each time. This exposes and fixes accumulating small-tab
edit/undo working copies; explicit ownership preserves originals and saved files.
Full Go regression (644 top-level/1202 subtests), 25 focused race tests, seven
related legacy UI cases and 15 Node checks pass. Other routes/fixtures, total
high-water bounds and importer-created legacy cache ownership are not certified.
See the [five-cycle checkpoint](large-file-workflows-verification.md#working-copy-reclamation-and-five-cycle-workflows).

The ordinary XLSX importer ownership audit is now complete for the reproduced
paths: a private single-file cache has explicit admission/refresh/save ownership,
and cancellation/failure/close release it without deleting user or borrowed files.
Five new tests cover 14 subcases, full Go regression passes 649 top-level/1216
subtests, focused race passes 24 top-level/19 subtests, and 12 related headless
browser cases pass. This is a correctness/resource-lifetime repair, not a new
large-file latency or total-storage certification. See the
[ordinary importer checkpoint](large-file-workflows-verification.md#ordinary-xlsx-working-file-ownership).

Four more complete lifecycle groups now pass: C1 chooser, C10 path/chooser and
X1 path, adding 308,160,000 checked result cells and 96 closed native engines.
Together with the earlier C1 path/X1 chooser evidence, both routes now have five
same-process cycles plus a fresh restarted cycle for C1, C10 and X1: six of the
12 existing composition-lifecycle cases. The initial intercepted C10 chooser
attempt times out and remains failed; removing the bootstrap request route during
workflows fixes the test overhead without changing product sources or thresholds.
All successful groups release owned large-file handles/caches and preserve their
sources. These are full filtered-result lifecycle checks, not full-source sort
latency, RSS or total-storage high-water acceptance. See the
[expanded lifecycle checkpoint](large-file-workflows-verification.md#expanded-csv-and-xlsx-query-lifecycles).

XM's three sheets now have complete groups on both routes, as does the separate
XS two-million-shared-string fixture. These eight groups add 19,440,000 checked
cells and 168 closed native engines. A reproducible observer-startup race and an
incorrect XS diagnostic count are repaired in the harness; all failures remain
recorded. The 14 enumerated fixture/route lifecycle groups now have scoped
evidence across the recorded checkpoints, not single-candidate or full resource
acceptance. Product sources and performance thresholds are unchanged. See the
[workbook lifecycle checkpoint](large-file-workflows-verification.md#multi-sheet-and-shared-string-lifecycles).

An opt-in bounded APFS test volume now establishes allocated-block upper bounds
for full XS and C10 chooser three-key workflows, including real C10 native spill.
All 806,000,000 result cells and exact EOF verify; both owned volumes and recorded
test processes are reclaimed. XS passes its single workflow. C10 retains a
108.799 ms RSS interval violation and is **not** a passed performance trial;
neither run adds a complete ordinary-host three-run group. Sparse logical lengths,
other workloads and whole LQP-08 remain unproven. Product sources are unchanged.
See the [allocated-storage checkpoint](large-file-workflows-verification.md#allocated-storage-envelope-checkpoint).

The subsequent ordinary-host workbook filter matrix adds 69 valid observations
in 23 complete groups: X1 path 0%/50%/100%, chooser 50%/100%, and every XM
sheet/route/additional-selectivity combination. Full result checks cover 720
million cells; 88,107 native RSS samples, 27 selected-sheet transfer maps and
recorded process/storage cleanup verify. Additional-selectivity coverage is now
**126/162**. X1 chooser-empty retains a 136.116 ms native sampling gap; its group
is not rerun or credited. C10 (18), X250 (15) and X1 chooser-empty (3) account
for the remaining 36 observations. A North chooser screenshot's horizontal
selection offset prompted the separate repair recorded below.
See the [workbook selectivity checkpoint](large-file-workflows-verification.md#million-row-and-multi-sheet-filter-selectivities).

The selection follow-up reproduces seeded-search navigation leaving the first
selected column offscreen after filtering. A narrow frontend repair now reveals
the new selection without moving already-visible selections or later manual
scrolling, and repaints ordinary empty-result filters. Final coverage is 53 unique
headless cases plus 35 Node checks, including the real 500,000-row North chooser
workflow at settled desktop/narrow sizes. Earlier test-data/configuration issues
and the initially stale narrow-width reading remain documented. No new performance
trial is credited, backend/query semantics are unchanged, and phase 2 remains
active. See the [selection repair](large-file-workflows-verification.md#filter-selection-visibility-repair).

Continuous resource instrumentation subsequently reproduced an old native-scroll
event overwriting a new large-row jump. The scrollbar now ignores its own
programmatic echo; the deterministic before/after regression and all 35 related
workbench/large-read cases pass after explicit cleanup of the new test's session.
The C100 resource workflow initially completed 300 window jumps but its metadata
observer awaited a cancel-response completion. A real-transport reproducer then
identified ignored acknowledgement bodies in both background search retirement
paths. Consuming them passes all 22 large-read regressions and both C100 resource
smokes. The continuous cache/metadata/RSS observer has 16 passing focused Node
checks; the required matrix was still pending at that checkpoint.
See the [scroll echo repair](large-file-workflows-verification.md#delayed-native-scroll-echo-repair)
and [resource observer checkpoint](large-file-workflows-verification.md#cancel-acknowledgement-and-resource-observer).

The subsequent clean `f633cdf` candidate passes all **8/8** headless C1/C10/X1/XS
resource cases across both entry routes. All 29,518 native RSS samples, 2,000
window jumps and 3,762 metadata replies verify; server increases top out at
743.375 MiB and renderer increases at 229.313 MiB. Clean caches stay within 4096
entries, originals are unchanged, and owned sessions, scratch and recorded
processes are reclaimed. This completes the required headless LQP-07 matrix,
not the final frozen audit or any remaining first-use timing groups. Additional
23 search regressions and 46 Node checks pass. See the
[resource matrix](large-file-workflows-verification.md#continuous-query-resource-matrix).

Clean `644c626` then passes both ordinary C10 empty-filter three-run groups:
**6/6**, with 8556 valid native samples, complete-source/empty-EOF checks, exact
chooser transfer and final owned-resource cleanup. Additional-selectivity
coverage is **132/162**, leaving C10 50%/100% (12), X250 (15), and X1 chooser-empty
(3). One chooser run retains a search-cancel HTTP 400 tolerated by the existing
timing fixture; it is not error-free transport acceptance or an established root
cause. See the [C10 checkpoint](large-file-workflows-verification.md#c10-empty-filter-three-run-groups).

Next: continue remaining total/logical temporary high-water gates, extending
allocated-volume coverage only where needed. Preserve the passed RSS/cache/
transport candidate evidence; do not rerun the whole matrix without a relevant
change. Final frozen acceptance and applicable legacy resource gates remain.
The subsequent capacity recheck confirms that the 60 GiB reserve is available;
no user cleanup is needed. A small HFS+ non-sparse probe passes its file-extension
checks but does not establish a complete logical bound; ExFAT setup fails before
any workload. Retain those limitations and do not credit either as LQP-08. See
the [capacity/probe record](large-file-workflows-verification.md#capacity-recheck-and-non-sparse-volume-probe).
An independent XLSX decoder/storage pipeline experiment also yields only 0.939%
diagnostic improvement and is fully withdrawn. Do not resume batching/pipeline
tuning without new evidence; it does not repair the failed X250 browser group.
See the [pipeline decision](large-file-workflows-verification.md#xlsx-pipeline-experiment).
Before further chooser timing groups, reproduce and resolve the newly observed
search-cancel response if it exposes a product retirement race. Keep already
valid timing/resource evidence scoped to its exact candidate and retain the
original 400 observation; do not replace it with an unchanged green replay.
The subsequent [late-start repair](large-file-workflows-verification.md#late-search-start-retirement-repair)
reproduces a stale cancel after an accepted filter and suppresses that redundant
request without suppressing ordinary replacement cancellation. Filter/close and
replacement regressions pass, followed by 65 related browser regressions and
50 focused Node checks. Clean `407af74` then passes all three natural C10 chooser
empty-filter repeats with no console/non-abort errors, including 400. First-use
maximum is 43.5522 s, native gap maximum 39.261 ms, and owned resources are
reclaimed. See the [strict regression](large-file-workflows-verification.md#c10-chooser-retirement-regression).
This revalidates an existing group; coverage stays 132/162. Proceed to previously
unrun C10 50%/100% groups and bounded investigation of the retained X250 latency,
native sampling and storage gaps; do not rerun this passing slice without a
relevant change. Historical evidence and remaining gates stay unchanged.
Clean `515bf56` subsequently passes the three previously unrun C10 path 50%-filter
cases: each verifies 25 million result rows / 400 million cells, 200 prepared
windows and reuse. First-use maximum is 39.5175 s, first page 140.2 ms and window
P95 1.058 ms; native sampling and owned cleanup pass. Additional-selectivity
coverage is **135/162**, leaving C10 chooser 50% and both 100% routes (9), X250
(15) and X1 chooser-empty (3). See the
[half-filter group](large-file-workflows-verification.md#c10-path-half-filter-group).
The prior ExFAT setup issue is resolved by a documented-valid short volume label.
An opt-in test-only ExFAT envelope now verifies known absent sparse/compression/
cloning capabilities and a bounded owned volume; its unlinked-open/truncate/write
probes pass. Complete application workflows under this logical/allocated envelope
remain required before storage acceptance. The APFS default and production code
are unchanged. See the [logical envelope](large-file-workflows-verification.md#non-sparse-logical-storage-envelope).
Clean `e4e49af` then passes one complete XS chooser/three-key workflow inside the
verified ExFAT envelope: 250000 rows / 6 million values, 200 windows, reuse,
source transfer and cleanup. Its 1659600896-byte logical/allocated upper bound
is below the 1661341420-byte budget. A focused follow-up confirms that concurrent
directory allocation counters can be smaller than logical length; all 223 diagnostic logical
sums remain covered by volume-level used space. The bound relies on the finite
non-sparse/non-sharing volume, not those directory counters or an inferred exact
peak. This is one scoped storage proof, not ordinary-host timing credit or whole
LQP-08. Extend it next to C10/native spill and remaining relevant paths; do not
rerun the passed XS slice without a relevant change. See the
[XS storage workflow](large-file-workflows-verification.md#xs-logical-storage-workflow).
Clean `6fc5a3d` then completes the C10 chooser/three-key result and storage checks
under the same envelope: 50 million rows / 800 million values, 200 windows,
source transfer and owned cleanup, with 8809500672 bytes of observed native spill.
The 34992160768-byte logical/allocated upper bound is below the frozen
34996974721-byte budget. Its full runner **fails** the unchanged first-use gate
(203.2303 s versus <180 s); the failure remains recorded and receives no
ordinary-host timing credit. Native RSS sampling and nine-process/profile/image
cleanup validate. See the
[C10 logical spill workflow](large-file-workflows-verification.md#c10-logical-spill-storage-workflow).
XS and C10 now have scoped logical/allocated storage evidence; remaining relevant
lifecycle/recovery storage coverage and the ordinary-host performance failures
stay open. Do not repeat these completed storage slices without a relevant change,
or unchanged-rerun the constrained-volume latency failure to select a pass.
Clean `a5a190e` subsequently passes all three previously unrun C10 chooser
50%-filter repetitions: each verifies 25 million rows / 400 million cells,
complete 11.3 GB source staging, 200 windows, reuse and joined cleanup.
First-use maximum is 45.3386 s, first matching page 139.4 ms and window P95
1.496 ms; all 27309 native RSS samples and strict transport checks validate.
Additional-selectivity coverage is now **138/162**, leaving both C10 100% routes
(6), X250 (15) and X1 chooser-empty (3). See the
[chooser half-filter group](large-file-workflows-verification.md#c10-chooser-half-filter-group).
Continue the previously unrun C10 full-filter groups; preserve this completed
slice without rerunning it absent a relevant change. Other failed/pending gates
are not replaced by this group.
Clean `7597bef` then passes all three natural C10 direct-path 100%-filter cases:
each checks 50 million result rows / 800 million cells, 200 windows, reuse and
cleanup. First-use maximum is 40.3511 s, first page 138.6 ms and window P95
1.248 ms; all 45875 native RSS samples validate. Additional-selectivity coverage
is now **141/162**, leaving C10 chooser 100% (3), X250 (15) and X1 chooser-empty
(3). See the [path full-filter group](large-file-workflows-verification.md#c10-path-full-filter-group).
A separate bounded X250 ReaderAt diagnostic observes only 19.810 / 22.223 ms
of worksheet backing reads in 8.634 / 8.676 s isolated decodes, while the CPU
profile of the second case attributes 3.82 s to that wrapper. The discrepancy
is unreconciled; recorder controls and cleanup pass, but this supplies no product
repair or whole-query I/O fraction. See the
[attribution diagnostic](large-file-workflows-verification.md#x250-reader-timing-attribution).
Validate attribution in the relevant production first-use context before another
X250 optimization; do not resume rejected buffer/page tuning or choose a parser/
engine rewrite from these unresolved numbers. Continue the unrun C10 chooser
full-filter group independently, preserving all existing failures and thresholds.
Clean `998847d` subsequently passes all three C10 chooser 100%-filter cases:
each verifies 50 million rows / 800 million cells, the complete 11.3 GB browser
source transfer, 200 windows, reuse and joined cleanup. First-use maximum is
44.1173 s, first page 136.5 ms and window P95 1.265 ms; all 46134 native RSS
samples validate. Additional-selectivity coverage is **144/162**, leaving only
X250 (15) and X1 chooser-empty (3). See the
[chooser full-filter group](large-file-workflows-verification.md#c10-chooser-full-filter-group).
The subsequent production-manager X250 50% diagnostic verifies all 3 million
output cells but is not browser acceptance. Timed source/dictionary reads total
22.985 ms while the same CPU profile attributes 3.01 s to their wrapper; that
discrepancy remains unresolved. Cumulative allocation is about 4.48 GiB / 117
million objects, with 85.04% of sampled allocated bytes under XML Token handling.
See the [backend allocation evidence](large-file-workflows-verification.md#x250-manager-read-and-allocation-diagnostic).
A full independent libxml2 XLSX decoder prototype is proposed for approval;
the historical token-only `experiments/xmlstream` comparison is retained, not
rerun. The requested complete prototype has not run and no parser/dependency
change or formal integration is approved.
Continue other in-scope resource/sampling work while awaiting the decision. Do not
rerun the now-complete C10 filter groups without a relevant change, or promote
these diagnostic timings into the failed X250 browser gate.
A later local attribution diagnostic on `0dd8d05` reproduces syscall sampling
bias without XLSX: 3.928 ms of timed file reads receives 2020 ms of CPU-profile
attribution, while an identical-computation memory control attributes its time
to computation. An actual Manager overlay then measures 9203.957 ms across the
preview/background worksheet walks, only 220.894 ms in row-store/publication
callbacks, and 26.918 ms of backing reads including dictionary opening. The full
3-million-cell filter oracle still passes. See the
[attribution resolution](large-file-workflows-verification.md#local-cpu-attribution-and-worksheet-spans).
This establishes that sampled syscall dominance is not a reliable bottleneck
basis here, not the precise kernel mechanism or a repaired latency gate. Focus
X250 work on the remaining worksheet-processing path; do not resume the rejected
I/O-buffer trials. The independent native decoder proposal remains unapproved,
and the separate native RSS wait-gap failures remain unresolved.
Clean `bb1ff4f` now passes XS and C10 chooser five-cycle-plus-restart workflows
inside the verified ExFAT logical/allocated envelope, checking 1.08 / 144 million
cells and reclaiming all owned workload storage. Bounds remain 1659600896 /
34992160768 bytes, below the unchanged fixture budgets. The test-only companion
metadata correction counts observed AppleDouble sidecars explicitly, retaining
the initial setup failure and strict final empty-directory/handle checks.
Both independent audits and thirteen negative controls per case pass. See the
[lifecycle storage slices](large-file-workflows-verification.md#lifecycle-storage-envelopes).
This is not ordinary-host timing/RSS, full-source sorting or complete LQP-08;
remaining relevant fixture/recovery storage work and failed natural timing groups
stay open. Do not repeat these completed storage slices without a relevant change.
Clean `2e97441` adds the C1/X1 and all three XM chooser lifecycle envelopes,
checking another 28.8 million cells and reclaiming all five owned volumes.
Independent per-case audits and a four-control cross-case audit pass. The seven
enumerated chooser routes now have 42 cycles / 173.88 million checked cells /
156 closed native engines, with product and harness unchanged between candidates.
See the [chooser storage matrix](large-file-workflows-verification.md#chooser-lifecycle-storage-matrix).
At that checkpoint, seven direct-path lifecycle envelopes and applicable
cancellation/recovery/full-source storage paths remained.
Clean `5760510` subsequently passes all seven direct-path envelopes, adding
42 cycles / 173.88 million checked cells / 156 closed native engines. Automated
event-triggered ownership observations capture both live process trees in every
case; all 77 newly recorded workload/observer processes exit. Cross-route auditing
matches every complete filter/sort/replacement digest with its chooser counterpart
and rejects five corrupted-matrix controls. See the
[complete lifecycle storage matrix](large-file-workflows-verification.md#path-and-chooser-lifecycle-storage).
The fourteen enumerated routes now have scoped bounded/reclaimed storage evidence
across 84 cycles and 347.76 million cells.
Harness-only `7e19428` then adds opt-in envelope routing while preserving all 72
natural cancellation tests. Eleven focused helper tests and a default-directory
X1 preparation-cancellation regression pass. The clean candidate passes all 24
distinct cancellation storage routes, one run each: C10/X1 sort scanning/ordering,
X1/XS preparation, and C10/X1/XS search/filter, each via path and chooser. Maximum
cancel-to-release is 881.275 ms within these envelope runs; all frozen storage
bounds and used-byte reclamation checks pass. Independent auditing rechecks 11840
uncached cells and 120 search locators, fourteen controls per case and five matrix
controls. All 247 recorded matrix/default-regression PIDs exit. See the
[cancellation storage matrix](large-file-workflows-verification.md#natural-cancellation-storage-matrix).
The next check exposes and repairs a test-tool build regression in `21eed5f`:
the standalone C capability probe is now excluded from Go package discovery;
the full Go test-tool package and separate C build both pass. Harness-only
`eee1594` adds measured full-value manifests and optional bounded scratch routing
for the two existing production native-to-SQLite recovery cases. Four clean
default/envelope CSV/XLSX cases pass, with 240000 complete cells checked (120000
in the envelopes), identical result digests, twelve closed native engines and
38 recorded PIDs exited. Both total-storage bounds remain below `3 * D + 1 GiB`
and volumes return to their baseline. Four envelope screenshots preserve the tail
selection at desktop/narrow widths. See the
[production recovery storage evidence](large-file-workflows-verification.md#production-recovery-storage-envelopes).
Harness-only `be97b5e` preserves the two original CSV-path/XLSX-chooser native
fault cases and adds two explicitly scoped bounded-write cases. All four clean
cases pass: fourteen fault injections, 22 complete result sets / 1.32 million
cells, including 600000 cells inside two reclaimed ExFAT envelopes below the
unchanged budgets. Every failed attempt preserves the complete prior sorted view;
retry, reuse, mapped tail search, close and restart pass. All 38 recorded PIDs
exit. A direct probe establishes that this ExFAT volume does not enforce
`mkdir(0500)`, so the original OS-permission spill tests remain on the host and
are not silently skipped or credited with an ExFAT logical bound. See the
[fault storage checkpoint](large-file-workflows-verification.md#native-fault-storage-checkpoint).
Clean `f55c800` adds four previously uncovered full-source three-key chooser sort
envelopes: X1 and every XM worksheet. All 2.5 million rows / 80 million cells,
source coordinates and EOF pass, along with 800 prepared windows and exact-query
reuse. Independent ZIP payload checks verify complete selected worksheets/shared
strings but no complete unselected worksheet. All four logical/allocated bounds
remain below the frozen budgets and return to baseline; 44 recorded PIDs exit.
The 5871 native samples remain within the unchanged gap/budgets, but these
constrained-volume cases do not replace ordinary-host three-run timing evidence.
See the [full-sheet storage checkpoint](large-file-workflows-verification.md#full-sheet-xlsx-sort-storage).
Clean `23ffc85` adds all six C100/C1/X250 path/chooser full-source three-key
sort envelopes. Every result value/source coordinate and EOF is checked across
11.94 million rows / 189.28 million cells, with 1200 prepared windows and exact
query reuse. All six logical/allocated bounds remain below their frozen budgets;
the volumes return to baseline, and all 66 recorded PIDs exit. Independent
cross-route digests agree, with fourteen negative controls per case and six
matrix controls. The 5608 native samples validate, with maximum gap 36.289 ms.
These constrained-volume runs add storage coverage, not ordinary-host timing
repetitions or a repair for retained failures. See the
[core full-sort storage checkpoint](large-file-workflows-verification.md#core-full-source-sort-storage).
Clean `e8fea32` adds the five X1/every-XM/XS direct-path full-source three-key
sort envelopes: 2.75 million rows / 86 million cells, 1000 prepared windows and
exact-query reuse. All complete results match their previously audited chooser
counterparts with unchanged product/harness sources. The 6318 native RSS samples
validate, all five volumes return to baseline, and all 55 recorded PIDs exit.
See the [XLSX path storage checkpoint](large-file-workflows-verification.md#xlsx-direct-path-sort-storage).
At that checkpoint, the remaining full-source three-key envelope was C10 direct path;
the earlier C10 chooser timing failure remains recorded, not promoted to a pass.
Clean `f55a165` then completes that C10 path run: all 50 million rows / 800 million
cells and EOF agree, and the logical/allocated bound and joined cleanup pass.
Its 204810.5 ms first use exceeds the unchanged 180000 ms gate, so the full test
remains failed. All 22918 native samples validate and all eleven recorded PIDs
exit. The cross-route audit now reconciles all eighteen full-source three-key
storage routes: 117.44 million rows / 1.96128 billion cells and 3600 windows,
with both C10 constrained-volume latency failures explicitly retained. This is
not ordinary-host performance credit or complete LQP-08. See the
[complete sort-storage route audit](large-file-workflows-verification.md#complete-full-source-sort-storage-routes).
Clean `b350545` adds all six UTF-16/XLSX row-data, row-offset and XLSX shared-string
fault-recovery envelopes: 32 writer fault injections, 16 complete recovered data
sets, 256000 rows / 2208000 cells, exact source coordinates/EOF and query recovery.
All six isolated volumes return to baseline and detach; all 58 recorded test PIDs
exit. The stricter test-only 1 GiB envelope supplies logical/allocated bounds
without inventing a decoded size or adding a product file-size limit. This is
injected ENOSPC/EACCES coverage, not actual OS-permission enforcement or performance
credit. During this work, repair `8d748ca` prevents a queued old dialog-close event
from discarding a newer selected file; deterministic red/green and 28 related UI
regressions pass. The preview at that checkpoint was **http://127.0.0.1:64899**. See the
[preparation recovery checkpoint](large-file-workflows-verification.md#bounded-preparation-fault-recovery).
Repairs `4e58f8c` and `b595262` preserve source-staging errors through chooser retry
and join existing search cancellation before worksheet/index generation changes.
All four CSV/XLSX source-data/source-bitmap early-failure envelopes pass on clean
`b595262`: 8 injections, 96000 recovered rows / 288000 cells, complete value/source
coordinate/EOF checks and query recovery. All four 1 GiB test volumes return to
baseline and detach; all 36 recorded PIDs exit. The six preparation regressions
and 12 related UI cases pass after retaining and repairing an observed search
cancellation race. The preview at that checkpoint was **http://127.0.0.1:58245**. See the
[early staging checkpoint](large-file-workflows-verification.md#early-source-staging-fault-recovery).
Repair `449a843` now retains admitted range sources after storage failures and
retries the same immutable source. All 12 late CSV/XLSX writer/query combinations
pass full recovery oracles: 24 injections and 288000 rows / 864000 cells per
matrix. Nine bounded routes pass on clean `449a843`; three pass with unchanged
product code on `8a0db12`, which adds progress diagnostics and a separate
functional wait budget after retaining an initial 10-second assertion timeout.
All 12 test volumes return to baseline and detach; 108 successful-run PIDs exit.
The current preview is **http://127.0.0.1:51937**. See the
[late staging checkpoint](large-file-workflows-verification.md#late-source-staging-recovery).
Test checkpoint `2b9aad1` adds source-offset recovery and bounds for CSV direct-path
and chooser opening. The host and clean 1 GiB envelope each pass four injected
writes and 24000 recovered rows / 72000 cells; both failed generations retain
readable published rows, and generation 3 restores complete queries. All owned
storage returns to baseline and all nine bounded-run PIDs exit. The original two
English/Chinese failure regressions also pass. See the
[source-offset checkpoint](large-file-workflows-verification.md#csv-source-offset-storage-recovery).
Checkpoint `a3a07ce` adds constructor I/O-boundary failure coverage: CSV/XLSX
chooser creation errors preserve the previous tab and selected File through two
failed attempts, then recover complete queries. Both clean 1 GiB envelopes pass
8 injections and 48000 rows / 144000 cells in total, reclaim their baseline and
release all 18 recorded PIDs. Six constructor boundaries also pass both ENOSPC
and EACCES under the race detector. The current production preview is
**http://127.0.0.1:60215**. See the
[source-creation checkpoint](large-file-workflows-verification.md#source-cache-creation-recovery).
Test-only checkpoint `2d6a03e` closes the scoped OS-permission spill storage gap:
CSV path and XLSX chooser each pass ordinary-host and bounded-volume recovery,
including complete retained/recovered values and native-handle cleanup. The two
bounded runs use real OS path-search denial while query payload stays on isolated
ExFAT volumes. Host permission-control directories are separately tracked test
apparatus, not payload claimed to reside on those volumes. All 38 recorded test
PIDs exit and both volumes return to baseline and detach. See the
[permission-spill checkpoint](large-file-workflows-verification.md#bounded-native-permission-recovery).
These scoped storage/failure checks do not provide natural performance/RSS credit
or complete LQP-08; the earlier injected-error cases are not themselves actual
OS-permission enforcement.
Ordinary-host timing failures and phase exits are unchanged;
do not repeat the completed lifecycle/cancellation/native-recovery slices or promote
their scoped storage evidence to full LQP-08 or repeated ordinary-host performance
acceptance. Recovery cases prepare the source before sorting and supply no
immediate-first-use performance credit.
Do not repeat the now-passing ordinary importer repair
or completed filtered-view lifecycle groups as performance work; their storage
samples are lower bounds and do not certify standalone full-source sort peaks.
Choose a different bounded,
measured approach to the failed X250 50% margin; the two rejected batching trials
are not a demonstrated repair. Do not
repeat that unchanged group just to select a passing run. Complete the remaining
five core XLSX selectivity groups and the two C10 chooser sort groups when their
failure conditions are addressed, retaining phase evidence for every sample.
Preserve the separate native wait-phase overruns; no OS cause or sampler fix is
established. Continue other in-scope filter/page/window/resource/lifecycle checks
where feasible. Do not discard failures, weaken gates or pool incomplete groups
as valid three-run evidence.
The power hold is resolved by measured sustained AC charging through all 18
search trials (13% to 16%) and a later 27% charging observation; no settings were
changed. That resolved the earlier low-battery hold. Subsequent C10 and idle
diagnostics record Battery Power; separate default-shell snapshots report AC
Power while also reporting discharge. Paired absolute-path `pmset` checks now
show different source labels in default and benchmark execution contexts, with
identical battery details. Those cross-context labels do not establish a physical
source transition. Retain the raw observations and each trial's own environment;
do not infer stable AC or a charger fault. The new C10 trial records Battery Power,
77% to 74%, in the benchmark context, with unchanged settings. Stable external
supply was still unconfirmed at that checkpoint. The bounded XS groups record
Battery Power from 74% to 71%,
and the clean empty-filter replay from 70% to 69%, with unchanged settings.
The X1 path runner then observes Battery Power at 66% transitioning to AC
attached at 64%, then sustained charging through 71%; every subsequent chooser
snapshot reports AC/charging from 73% to 81%. This resolves the external-supply
hold for continued long batches, while retaining the first path trial's mixed
power observations. No power setting is changed.
All 72 later XM benchmark snapshots also report AC/charging, from 84% to 96%,
with the same settings.
The six C10 one-key snapshots continue on AC, from 97% charging to 100%
finishing charge, again with unchanged settings.
The later three-key group and failed chooser trial also retain AC/100% throughout,
with unchanged settings; the failed sampler interval is not excused by this.
The C1 chooser cleanup audit also shows why session
removal is not proof of worker/descriptor termination: 18 earliest snapshots
retain an index file before later checks find empty storage. Dedicated close/
cancellation timing was still required at that checkpoint; it was not an
established timeout failure or a passed subsecond cleanup gate. The newer
18-case path matrix supplies scoped joined-worker/descriptor timing, not the
remaining chooser/search/filter or full lifecycle evidence. No complete LQP gate closes.
The five-cycle/restart query-resource matrix, valid continuous RSS/temp sampling,
three natural repeats, applicable legacy performance gates and fresh authorized
60 Hz/system-clipboard acceptance remain mandatory. Do not add features or call
the goal complete at functional closure. Background-only testing remains default.

## Earlier Implementation Checkpoints (Historical)

The following notes retain earlier checkpoint states and diagnostics. Their
Phase-1/FC-05 pending statements describe those checkpoints, not current status.
The [functional closure checklist](large-file-workflows-functional-checklist.md)
maps each LQ requirement to existing coverage and concrete remaining work. The
complete selected-value query-cell backend is now connected to the UI, bounded
literal transport, IndexedDB saved conditions and restart/reopen replay for
UTF-8/UTF-16 CSV and XLSX. This closes FC-01's functional checkpoint, not any
LQ/LQP gate. FC-02 also has functional checkpoint coverage: ordinary small/large
XLSX opens now report unavailable formula caches without inventing zero/FALSE,
with localized partial/final counts and query/copy/sheet-generation tests.
The cross-format coverage audit and single-candidate composition remain open.
Ordinary small/large 1900/1904-date parity now has complete-value path/chooser
coverage, including sparse coordinates, rich strings, nested date/numeric
predicates, 0%/100% replacement and retained stable sorting. This closes that
specific parity gap. Explicit custom number-format sections now also have
month-only, elapsed-quantity and conditional-format query coverage. Remaining
format work now has functional checkpoint coverage: 23 locale-invariant regional
builtin IDs produce canonical dates/times, while six ambiguous IDs retain exact
numbers by default. An explicit file-level region option resolves those six IDs
across path/multipart/range opens, retry/refresh and worksheet changes. Both epochs,
small/large query values, source isolation and late responses have coverage.
This closes FC-04's functional audit, not LQ-07 or any formal acceptance gate.
FC-03's search-option audit now has functional
checkpoint coverage: the small/large CSV/XLSX matrix checks complete match
coordinates and UTF-16 highlights for all declared options across original,
filtered/sorted and whole-source scopes, including navigation across 10,000.
Small-file whole-column search no longer depends on loaded mapped rows, and
search/replace navigation preserves captured column and partial-cell scopes.
FC-05's frozen single-candidate composition remains open; this is not formal
search performance acceptance.
Phase 1 remains active.
Ordinary CSV paths/uploads now include streamed encoding/CR normalization with
full-result correctness tests. The ordinary open dialog now offers automatic or
explicit CSV encoding for paths, multipart and range uploads. Large CSV sessions
warn on uncertain detection and can re-read the same source with another encoding
or return to automatic detection, advancing generation and retiring old queries.
The legacy multipart/stdin routes also select bounded query sessions above the
internal editing threshold. Streamed normalization now accepts single-byte quote
characters and backslash escapes, with full-result CSV query regressions and
small-file literal-quote parity checks. These are functional checkpoints, not
completion of the full format matrix or any LQ/LQP acceptance gate.
Legacy lifecycle coverage now treats valid records above 1 MiB as successful
opens. Source-specific test-only offset-write faults cover disk-full/permission
errors, preserved published prefixes and retry into filter/sort/search/clear;
storage failures have actionable localized messages. Normalized CSV/XLSX row
data and offset caches now have partial-write failure/retry tests, including a
failed second preview and failed sheet switch preserving the previous data/view.
XLSX shared-string cache writes also have partial-write/cleanup tests and ordinary
open recovery, with failed retry/sheet switching preserving a complete sorted
view. Cache creation failures now carry actionable localized messages. Native
spill permission/quota and partial row-map writes now also have recovery tests,
preserving the prior sorted view. A demonstrated complete-key native sort OOM
can migrate committed keys to the existing bounded SQLite sorter, preserving
stable ordinals; permission, quota and cancellation failures do not trigger that
path. Ordinary DuckDB memory/thread limits and frozen acceptance workloads are
unchanged. This is not phase-1 exit or completion of the full failure matrix.
Long records now have bounded initial previews and opt-in grid display windows;
the complete format/performance/resource matrix remains pending.
Backend indexing/decoding no longer imposes the
old default 1 MiB record cap. Full-value source and mapped queries consume an
oversized record individually without increasing browser transport budgets.
UTF-8/UTF-16 fields over 5 MiB and a 256-column XLSX row over 4 MiB now have
search/filter/sort/copy correctness coverage. Working memory still depends on
the largest individual record; this is not record-size-independent memory or
formal resource acceptance.
A generation-aware bounded cell-fragment API now serves whole-source search
previews. Grid matches beyond a displayed prefix also use this fragment path.
Complete UI and resource acceptance remain pending.
Copy commands now fetch only selected source columns through a current-view-bound
endpoint, rather than trusting cached display values or transferring whole rows.
Normalized CSV/XLSX storage skips unselected fields; a real 256-column XLSX row
larger than the whole-row window budget now permits complete small selections.
Original copy limits, source protection and late-response rejection remain.
Native copy events now use that same complete-value transport, with gesture-time
promise-backed writes and rejection of superseded, changed or oversized payloads.
Initial long-record previews and bounded grid display are implemented. The complete
long-record/resource matrix remains pending; real system clipboard behavior
awaits authorized desktop acceptance. No long-record or formal LQ/LQP acceptance
is implied.
All five ordering modes are now selectable in the column menu, including stable
multi-key and saved-view composition. Workbook previews adapt displayed row counts
and cell prefixes to the existing response budget, including oversized rows.
Actual C10 three-key sorting now completes with a bounded 128 MiB native buffer.
The sequential-source/native-position-map search strategy is integrated into the
production parser, matcher, sorted-view lifecycle and UI. A real first 1,024-row
view prefix remains searchable before the source scan; sparse filtered views
retain the existing mapped scanner. Native searches share the sort concurrency
slot, and source-scan/reorder progress cannot regress on late page responses.
Fresh retained-code backend runs took 14.836 s for C1 and 166.306 s for C10
three-key sorting, including search-map construction. All 5/50 million rows and
cells were verified. Sorted tail/absent search fell from 8.445/8.484 s to
2.691/2.685 s on C1 and from 87.198/87.078 s to 27.358/27.292 s on C10.
Default all-column text tail/absent searches took 5.026/5.211 s and
51.230/52.628 s respectively; every many-match locator was also verified.
C10 peak process RSS was 700.984 MiB and owned scratch was removed after close.
CSV/XLSX matching and cancellation tests, race checks, and 27 headless browser
regressions pass. These are not three-repeat, real-server/small-tab/renderer or
60 Hz acceptance trials; all LQ/LQP gates remain pending. The verification ledger
retains the isolated experiment, earlier failures and complete timing boundaries.
Fresh CSV source-search/filter diagnostics also exist for C1/C10, including
default all-column text search. Sorted-view scans, repeated browser/resource
acceptance and the full XLSX matrix remain pending; no gate is accepted here.
The original XS now has an independent full ZIP/XML oracle and frozen operation
digests. Production XLSX preparation now reuses the preview's source reader and
shared-string cache, with explicit request/job cancellation and cleanup ownership.
Nine fresh backend workloads pass complete result checks: previews 2.501-2.566 s,
actions after preview 10.664-10.985 s, peak process RSS at most 130.813 MiB.
Total backend open/preparation falls from 15.360 to 13.189 s; no parser dependency
changed. Full Go regression, focused race checks and seven headless XLSX workflows
pass. These handoff-only measurements are historical, not formal acceptance.
The following runtime checkpoint uses a server-only default GOGC of 400, respects
explicit environment settings and imposes no fixed Go memory limit. Twenty-three
fresh XLSX backend runs pass result oracles. XS total open/preparation is now
11.847 s; X1 tail search/three-key sorting take 52.189/52.595 s. XM's three sheets
take 25.963-27.550 s for tail search and 26.196-28.180 s for three-key sorting.
X250 tail repeats are 9.958/10.110/9.935 s and filters 9.983/10.065/10.276 s:
the 10 s targets still fail, including absent/many searches at 10.003/10.021 s.
The final-default C10 run sorts in 171.740 s and checks all 50 million rows/cells;
sorted tail/absent searches take 26.775/26.677 s. Peak process RSS is 757.313 MiB.
Full Go regression, focused race checks and 69 background browser tests pass.
Actual headless 1 GB reading uses server/renderer increases of 17.063/143.203 MiB;
this is telemetry calibration, not formal performance acceptance. Two XLSX RSS
runs have sampling gaps above 100 ms and cannot certify continuous memory gates.
The ledger retains unsuccessful tuning, all timing boundaries and earlier
failures. All LQ/LQP gates and the remaining browser/resource matrix are pending.
Engine decision: after isolated C1/precision/spill/cancellation measurements,
the user authorized internal DuckDB integration on 2026-11-11. See the verification
ledger for timings, resource tradeoffs and still-pending product acceptance.
An opt-in XML parser comparison now exists outside production; permission for a
complete native-decoder prototype has been requested. This is not authorization
to replace `encoding/xml` or adopt another production dependency.
Planned: 2026-11-11 against `bbac755`.
Product direction: the user's 2026-11-11 clarification makes fast large-file
opening, search, filtering and sorting the core product, not optional follow-up
features. This plan supersedes the previous reading-only goal's restrictions on
those operations for future work; it does not rewrite its historical results.

## Objective

Make large CSV/TSV and Excel `.xlsx` files genuinely useful through the normal
Open action: quickly display real data, search the whole dataset, compose
filters, sort the complete result, and navigate matches without freezing the UI
or loading the entire dataset into memory. Both formats must complete the same
end-to-end workflow before this goal is complete.

The 10 MB threshold may select an internal strategy, but must not reject an
otherwise supported file, disable search/filter/sort, or ask the user to choose
a special large-file mode. Benchmark sizes are test workloads, not product caps.
Resource budgets constrain memory, concurrency and temporary storage, not which
file sizes the product is allowed to attempt.

This is a substantial engine/workflow goal, not an error-message fix or a
framework replacement. Its original six checkpoints remain a requirements and
evidence index; remaining execution follows the three sequential phases below.
It advances the original M1, M4 and M6; M0-M7 numbering remains unchanged.
It does not declare all those
milestones complete or start M7.

## Baseline and Gaps

| Area | Actual baseline | Required outcome |
| --- | --- | --- |
| CSV opening | Local-path progressive preview/index/window support; uploads over 10 MB rejected in `pkg/appserver/server.go` and `pkg/document/access.go` | Ordinary file selection and local paths both work; automatic bounded ingestion, no size-policy rejection |
| Search | `FindDetailedContext` has a streaming clean-file branch, but `canStreamFind` excludes large sessions; the response waits for the full scan | Progressive results, complete-dataset semantics, pageable matches and navigation |
| Filters | Contains/value/SQL-predicate scans exist, but large sessions are excluded and `ViewRows []int` retains all matching source rows | Disk-backed or paged view mapping and interactive full-dataset filters |
| Sort | `Sort` calls `recordsForSession`, then sorts an in-memory row mapping against all decoded records | Bounded-memory, cancellable global sorting with correct typed/stable ordering |
| Index/window | Large offsets are server-side, but the 128 MiB offset ceiling can stop dense or larger files | Paging/spilling/sparse indexing instead of a fixed row-count stop; correct far windows |
| XLSX | `DecodeFileWithOptions` reads the whole ZIP; `zipEntries` inflates every entry; decoded records/shared strings are retained | Stream only needed package parts; bounded shared-string lookup and sheet storage |
| SQL dependency | Existing `modernc.org/sqlite`; SQL Console currently uses `:memory:` and `temp_store=MEMORY` | Reuse a proven disk-capable execution component where appropriate, not the current in-memory console path |
| Frontend | Canvas/windowed rendering and system/light/dark themes already exist | Keep them; enable core query workflows through explicit capabilities, not a blanket large-file lock |

Historical reading evidence at `0954430`: a 1,090,774,595-byte CSV reached a
selectable screen in 118.9-277.6 ms and completed indexing in 2.90-3.03 s on the
recorded M2 Max/64 GiB machine. This is not search/filter/sort or Excel evidence,
nor a fresh performance result for the current UI. See
[large-file-read-verification.md](large-file-read-verification.md).

## Scope and Semantics

- Required formats: CSV/TSV and `.xlsx`, including multiple worksheets. The user
  explicitly confirmed `.xlsx` first on 2026-11-11. Legacy `.xls`/`.xlsb` are not
  in this goal and must not be implied by the word Excel.
- CSV correctness includes existing supported encodings/dialects on representative
  files above 10 MB: UTF-8/BOM, UTF-16 LE/BE, GBK, Shift-JIS, Windows-1252;
  comma/tab, LF/CRLF/CR, embedded delimiters/newlines, escaped quotes, ragged rows,
  header/no-header and missing trailing newline. Use streaming normalization
  when direct byte indexing is inappropriate. Never silently skip bad records.
- Query operations do not modify the original file. Read-only source protection
  must not disable search, filtering or sorting. Preserve existing small-file
  editing; general large-file mutation/save/undo is a separate goal.
- Search defaults to the current visible view, with an explicit whole-file scope;
  before filters this is the whole dataset. Support column scope, case sensitivity,
  whole-cell matching, regex, Chinese text and previous/next navigation.
  Results beyond a first page remain reachable. Partial counts are labelled;
  only EOF permits a final count or a definitive no-match result.
- Filtering includes contains, exact values, blanks, numeric/date ranges, nested
  AND/OR Builder conditions, and the existing supported row-predicate subset.
  Distinct-value lists need pagination/search and honest counts at high cardinality.
  General SQL joins/aggregation/console expansion is not required by this goal.
- Sorting includes ascending/descending, stable multi-key ordering, and text,
  number, date, length and automatic modes. Declare one deterministic column-level
  policy for blanks, missing/invalid values and mixed types. Do not select a
  comparator separately for each pair. Preserve numeric precision beyond 2^53
  and decimal distinctions; leading zeros remain intact in displayed/source values.
  Freeze and test this contract in checkpoint 1 for both small and large paths.
- A sort result is global, not a sorted loaded prefix or top-N masquerading as
  a complete view. Stable ties preserve the input view order. Sorting a filtered
  view sorts all matches; changing a filter reapplies active sort keys. Clearing
  both restores source order. Search highlights, selection and copy use the same
  source-row/column mapping after every operation.
- XLSX supports shared/inline/rich strings, sparse rows/cells, booleans, errors,
  number/date formats including 1900/1904 date systems, cached formula values and
  sheet selection. No formula recalculation, macro execution or linked-data fetch.
  A missing formula cache is reported as unavailable, not silently treated as zero.
  Merged cells retain actual stored values, not invented fill-down values.
- Broad UI redesign, MyGo, desktop shells, installers, extensions/AI/M7, general
  large-file editing and arbitrary SQL console parity remain out of scope.
  Neither Excel nor global search/filter/sort may be deferred to satisfy this goal.

## Implementation Direction

Keep the Go core, local server and Canvas UI. Introduce only the source, job and
view boundaries required by these workflows, rather than a repository-wide rewrite.

1. **Unified source ingestion.** Direct paths and browser-selected files must
   expose the same dataset capabilities. Browsers cannot supply an absolute
   filesystem path: do not guess one from a name or require manual path entry as
   the large-file workaround. Use bounded chunk/range transport and owned disk
   staging as needed. Prioritize CSV preview bytes and XLSX ZIP metadata/needed
   parts; a full browser upload must not be hidden outside the open timing.
   Distinguish transport progress, parsing and query progress. Source upload
   completion/sealing, cancellation and source identity need explicit ownership.
2. **Bounded parsing/storage.** Reuse the CSV parser/matchers/predicate evaluator
   where their contracts hold. Page or spill offsets, result row IDs, sort keys
   and shared strings. Stream XLSX XML from `archive/zip` entries with
   `encoding/xml`; do not pre-inflate unrelated sheets, images or all shared
   strings into RAM. Use a disk-backed normalized sheet/row store when needed.
3. **Progressive query jobs.** Own each operation by document, source generation,
   worksheet, view version and query parameters. Append verified search/filter
   batches with provisional counts, retain a valid prior view during sorting,
   and atomically publish the final ordered mapping. New parameters cancel or
   supersede old work; late batches cannot overwrite the current view.
4. **Proven out-of-core sort.** First evaluate the already installed SQLite in
   file-backed, bounded-cache mode for projected sort keys and row identifiers.
   Do not load every cell into the existing in-memory SQL Console or assume a
   pragma proves bounded RSS. In checkpoint 1, verify actual spill, comparator
   correctness, preparation cost, cancellation and 1 GB throughput. Keep the
   backend replaceable at the narrow query boundary. If it cannot meet the fixed
   gates, document measurements and propose a proven alternative engine before
   introducing a major dependency; do not hand-roll a database or weaken gates.
5. **Existing UI integration.** Open/search/filter/sort use normal menus, column
   controls and shortcuts. Progress/cancel/retry and incomplete-result states are
   visible; engine names and file-size modes are not choices the user must make.
   Capability checks separate source mutations from non-mutating queries.

The disk-backed and streaming directions are supported by
[SQLite temporary-index behavior](https://www.sqlite.org/tempfiles.html),
[SQLite temp-store configuration](https://www.sqlite.org/pragma.html#pragma_temp_store),
[Microsoft's large-spreadsheet streaming guidance](https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/how-to-parse-and-read-a-large-spreadsheet)
and [shared-string structure](https://learn.microsoft.com/en-us/office/open-xml/spreadsheet/working-with-the-shared-string-table).
These establish available mechanisms, not evidence that this implementation is
fast. Verify the installed engine/build and actual workload before committing to it.

## Required Fixture Matrix

Freeze generator seeds, workload definitions and oracle manifests before optimizing.
Record actual bytes, row/column counts and source hashes. Decimal MB/GB describe
file sizes; MiB/GiB describe memory. Sizes below are not input limits.

| Fixture | Required shape | Purpose |
| --- | --- | --- |
| C100 | Existing 112,857,510-byte, 720,000 x 12 CSV | Baseline and regression |
| C1 | Existing 1,090,774,595-byte, 5,000,000 x 16 CSV | Core interactive/query workload |
| C10 | Deterministic 10-12 GB CSV, approximately 50,000,000 x 16 | Required beyond-memory index/view/sort proof, not optional stress only |
| X250 | `.xlsx`, 250,000 data rows x 24 columns | Ordinary large workbook |
| X1 | `.xlsx`, 1,000,000 data rows x 32 columns | Required million-row sheet, mixed numeric/date/text and high-cardinality strings |
| XM | Three sheets, each 500,000 data rows x 32 columns | Isolation, lazy sheet loading and switching; run all four operations on every sheet |
| XS | 250,000 x 24 sheet plus >= 2,000,000 shared strings, including first visible cells referencing strings near the table's end | Prevent a tiny/repetitive-string workbook from hiding the shared-string bottleneck |
| Edge | Dense narrow rows, 256-column rows, > 1 MiB valid CSV records, Unicode, format matrix, sparse XLSX/formula/date fixtures | Correctness and spill paths; cross the old offset/record assumptions without silently truncating |

For XLSX, record compressed bytes, relevant uncompressed XML/shared-string bytes,
decoded value bytes, cell count and unique-string count. Repeated identical cells
in a tiny ZIP alone are insufficient. Generate deterministic varied data, and
validate with an independent reader/oracle, not the production decoder itself.
Do not generate oversized worksheets outside the format's valid dimensions.

Search workloads place known matches near the beginning, middle and end, plus
no-match and many-match cases; include results beyond 10,000 matches. Filters
select 0%, approximately 1%, 50% and 100%. Sort workloads include shuffled unique
keys, duplicate keys, reverse order, mixed types and 1/2/3 sort keys. Full source
coverage and all row counts are verified, not just the first screen.

## Behavioral Acceptance

All IDs start pending. API-only success or a populated grid alone cannot pass them.

| ID | Required result and evidence |
| --- | --- |
| LQ-01 | Normal Open/file chooser and direct paths open CSV/TSV/XLSX across the size boundary without a 10 MB rejection or mode choice. Verify below/at/above the old threshold, C1/C10 and X1. Correct source ownership; no giant browser `arrayBuffer` or server whole-file fallback. |
| LQ-02 | Real populated/selectable preview precedes complete source preparation for CSV and XLSX. Held-worker/range-read tests prove it; natural runs separately measure it. Far windows are correct after index/cache spill and incomplete ranges are not false EOF. |
| LQ-03 | Whole-dataset and current-view search support all declared options, progressive hits, previous/next and paginated navigation past 10,000 matches. Verify beginning/middle/last/no-match results, exact final counts, highlights and source coordinates on both formats. |
| LQ-04 | Value checklist and nested Builder filters work on the entire dataset, including high cardinality, blanks, numeric/date predicates, 0%/100% matches and repeated replacement of conditions. Provisional/final counts and every final row ID agree with the oracle. |
| LQ-05 | Global stable 1/2/3-key sorting passes both directions and all modes. Validate the complete output order, row multiset, tie order, numeric precision and source mapping. Exercise actual disk spill; sorting only cached rows fails. |
| LQ-06 | From the UI on C1, C10, X1 and every XM sheet: open, filter, sort, search a match near the end, navigate/copy a bounded selection, change a condition, clear the view and recover original order. Save/reapply a view preserves query semantics, not stale row IDs. |
| LQ-07 | XLSX sheet listing/selection, high shared-string cardinality, inline/rich strings, styles/dates, sparse cells and cached formulas are correct. Switching sheets cancels/isolates old work and never relabels old sheet values as new ones. No unrequested sheet/image inflation. |
| LQ-08 | Open/prepare/search/filter/sort can be cancelled and retried; new queries supersede old ones. Tabs remain usable, progress is honest, cancelling a sort retains the previous valid view, and closing a tab stops owned work. Test blocked reads, queued jobs, real transport disconnects and late replies. |
| LQ-09 | Replacement, truncation, deletion, same-size modification, cache invalidation and upload sealing cannot mix versions. Document/source/sheet/view generations guard results. Original hashes remain unchanged by every query workflow. |
| LQ-10 | Memory/cache/transport remain bounded; index/result/shared-string growth spills instead of failing at the old in-memory cap. Simulated disk-full/permission errors fail recoverably with usable prior data. Five lifecycle cycles and server restart leave no owned readers/jobs or unbounded temporary accumulation. Never remove user sources or other tasks' caches. |
| LQ-11 | Real UI flows pass in English/Chinese, system/light/dark, desktop and narrow layouts, with correct enabled controls, focus, progress and no unexpected console errors. Source read-only must not disable queries; edits remain protected. |
| LQ-12 | Existing small-file Alpha, workbench, progressive-read correctness/lifecycle and performance contracts remain covered. Record the deliberate replacement of LF-06's query-disable assertions by LQ-03 through LQ-06; retain its mutation/source-safety checks. No blanket deletion/skipping of old guards to get green tests. |

## Performance Gates

These are proposed, fixed acceptance targets for the next execution, **not measured
capabilities**. Record baseline failures first. Do not revise a target after a
failure without an explicit user-approved plan change. All first-use timings
include work required by that action, including ingestion, decoding, indexing,
key preparation, disk I/O and publication. No unreported pre-scan or prebuilt index.

| ID | Gate |
| --- | --- |
| LQP-01 | Interactive first screen: C100 < 1 s, C1 < 2 s, C10 < 3 s; X250 < 3 s, X1/XM selected sheet < 5 s, XS < 10 s. Run both direct paths and actual browser-file input. Start when the chosen file is available to the app, not after upload; end at correct pixels plus successful selection. |
| LQP-02 | Search submitted immediately after first screen: first known prefix hit < 500 ms for CSV, < 1 s for XLSX. Complete scan and exact counts: C100 < 2 s, C1 < 8 s, C10 < 60 s; X250 < 10 s, X1/XS < 60 s, each XM sheet < 30 s. Test absent and tail-only hits against full-scan gates, never the prefix-hit gate. |
| LQP-03 | Filter submitted immediately after first screen: first matching 160-row page < 500 ms CSV / < 1 s XLSX when matches exist in the prepared prefix. Exact final view: same full-scan limits as LQP-02 for every selectivity. Tail-only/empty results must scan fully and report honest progress. |
| LQP-04 | Full global sort submitted immediately after first screen, including first-use key preparation: C100 < 5 s, C1 < 20 s, C10 < 180 s; X250 < 15 s, X1/XS < 90 s, each XM sheet < 45 s. Apply to one-key and three-key workloads; validate the entire final order. Cached sorted results are measured separately. |
| LQP-05 | Prepared query-view windows: P95 < 100 ms over 200 nonadjacent 160-row requests, with asserted values and source coordinates. Same-generation identical-query reuse publishes its first page < 200 ms; different parameters/source versions must not reuse stale results. |
| LQP-06 | Query cancellation through actual worker termination/closed owned descriptors < 1 s. During CSV sort and XLSX preparation/query, three real 10-second 60 Hz scrolling runs each have P95 frame interval <= 33.4 ms and no app-attributable main-thread task > 100 ms. Tab/selection interactions remain usable. |
| LQP-07 | One active C10 or X1/XS workflow plus one small editable tab: Go-server peak RSS <= idle + 1 GiB, page-renderer <= idle + 256 MiB, clean row cache <= 4,096 rows. Query/status/session messages never serialize full offsets/match/view arrays; open/session <= 1 MiB and progress <= 16 KiB. Existing 1 GB reading-only LP-04's <= 512 MiB server budget remains unchanged. |
| LQP-08 | Temporary high-water usage <= 3 x D + 1 GiB for the active workflow, where D is CSV source bytes or decoded tabular-value plus relevant shared-string bytes for the selected XLSX sheet, measured in the fixture manifest. No original-file changes; cancellation/close releases owned jobs/handles, and five cycles plus restart prove bounded/reclaimed owned storage. Record all engine sidecars and staging, not only the main cache file. |

LQP-02/03/04 are separate fresh-session trials: each action is issued after its
own first screen, without another query secretly preparing the source. Also report
the complete combined LQ-06 elapsed time, cold application-cache versus repeated
query timings, all source bytes read/transferred and preparation phases. Partial
results cannot be labelled globally sorted or complete.

Use three natural runs per timing workload and report every run plus the maximum;
each must pass. The first run is separate from OS-cache-warm repeats. Do not claim
cold filesystem caching unless actually controlled. No forced GC, throttled test
readers, mocked values, fake animation clocks or race binaries in performance runs.
Use an independent oracle and source/output digests for full results; random-row
samples alone cannot prove ordering, completeness or absence of duplicates.

Reference environment starts with M2 Max/64 GiB, macOS, Go and Chromium from the
accepted report; record actual versions, power state, storage and changes at
execution. Under the 2026-11-15 approved amendment, retain 25-ms server/page RSS
sampling and all actual gaps, but use verified lifetime kernel RSS maxima minus
idle current RSS for the unchanged memory budgets. A gap alone does not fail the
memory gate; missing/invalid kernel identity, counter or whole-workflow endpoint
evidence does. Keep the original native read-duration check and record peak heap,
temp bytes and process ownership. Include browser/network buffers for file input.
Old failed results are not retrospectively promoted. See
[the observer contract](../tests/large-workflows/rss-highwater.md).

The initial `df` reading was approximately 39-41 GiB of immediately free space,
not macOS's full available capacity. After the user reported Finder's larger
value, read-only Foundation queries on the same volume returned 183.3 GB available
for important usage and 161.8 GB for opportunistic usage (2026-11-11). The earlier
request to clear another 21 GiB was withdrawn; storage is not currently blocked.
Before generating C10, inventory existing task-owned fixtures and estimate
source + peak scratch + oracle space with at least 5 GiB reserved. Plan for
approximately 60 GiB of usable capacity, or an explicitly chosen cache/test
volume. On APFS distinguish immediately free from system-reclaimable available
capacity; zero/unavailable results from a restricted process are not proof of
zero capacity. Retain runtime disk-full handling and never force-delete snapshots
or other files to manufacture space. Run large fixtures serially and reuse them.
Do not delete unrelated files or silently skip C10/XLSX for lack of disk space;
record an environment blocker and request the needed space/volume.

## Remaining Execution: Three Sequential Phases

This sequencing was explicitly approved by the user on 2026-11-12. Complete and
record a phase's exit criteria before entering the next phase. Do not add scope,
open a replacement goal, or reinterpret the goal as browsing-only acceptance.
The full CSV/TSV and XLSX opening/search/filter/global-sort workflow remains the
product outcome. Existing completed work and evidence are retained, not restarted.

### Phase 1: Functional Completion

Complete the required behavior before further performance tuning:

- Resolve remaining in-scope functional gaps, including valid long CSV records,
  encoding ambiguity and explicit overrides, bounded long-value grid display,
  complete-value copy and synchronous copy-event coordination. Display fragments
  must never become query keys, predicates, copied source values or stored data.
- Through ordinary file selection and direct paths, complete open, search,
  filter, global sort, tail-match navigation, bounded copy, condition replacement,
  clearing and saved-view replay. Exercise C1, C10, X1 and every XM worksheet;
  retain the other required fixtures, formats and edge cases in the matrix.
- Verify complete results and source coordinates with independent oracles,
  including search options, filter selectivities, stable typed multi-key sorting,
  worksheet semantics and no hidden truncation or loaded-prefix substitution.
- Implement and test cancellation/retry, query supersession, sheet/tab isolation,
  source-version protection and recoverable failures. Keep applicable small-file
  behavior covered. Use headless English/Chinese and light/dark/system UI checks;
  actual desktop/clipboard acceptance remains explicitly reserved for phase 3.

Exit: no known unimplemented behavior or primary workflow blocker within the
existing scope; a functional candidate commit, passing focused tests/race checks
and headless composition evidence, and a requirement-by-requirement functional
closure checklist in the verification report. Do not confuse this phase exit
with final LQ/LQP acceptance. After exit, add no features; fix only existing-scope
regressions or acceptance failures.

### Phase 2: Performance Stabilization

Optimize only unresolved performance/resource gates or demonstrated regressions:

- Keep frozen fixtures, queries, source/result oracles and first-use timing
  boundaries. Ingestion, preparation and publication cannot move outside timing.
- Close the remaining latency failures, including X250 search/filter, without
  losing the achieved C1/C10/XLSX behavior. Measure the actual server and headless
  browser paths; isolated engine or CLI timings cannot stand in for product gates.
- Meet the unchanged non-display LQP requirements for opening, search/filter,
  sorting, windows/reuse, cancellation, RSS/cache/transport and temporary storage.
  Retain the old 1 GB reading budget. Gaps alone cannot certify peaks; the approved
  kernel method requires valid lifetime identity and complete endpoint coverage.
  Demonstrate repeatability under the original three-natural-run rule where
  applicable; report every result and the maximum, not a selected fastest run.

Exit: a frozen acceptance-candidate implementation and a performance/resource
matrix with no unresolved non-display gate failure. Real 60 Hz and system
clipboard checks remain explicit phase-3 items, not silently waived gates.
Record exact implementation/runtime/environment identities so qualifying evidence
can be reused in phase 3 rather than rerunning the same valid matrix gratuitously.

### Phase 3: Acceptance and Delivery

- Audit every LQ-01 through LQ-12 and LQP-01 through LQP-08 against the frozen
  implementation, including the full reliability/failure/lifecycle matrix and
  unchanged applicable Alpha/workbench/progressive-read regression gates.
- Complete missing formal runs and the original three-run timing requirements.
  Reuse evidence only when its implementation, environment, workload, timing and
  oracle coverage meet the exact requirement; stale, partial, isolated-engine or
  calibration-only evidence does not qualify. Preserve failures and remediation.
- Arrange fresh user consent and a verified task-owned Yomado/60 Hz environment
  for real-display/system-clipboard checks. Background work remains the default;
  a previous desktop permission is not reusable authorization.
- Deliver the verification report, `docs/large-file-workflows-trial.md`, accurate
  milestone updates, a verified launch command/URL and final commits. Close owned
  test processes and reclaim owned temporary resources without affecting user data.

Exit: all required gates proven, no known in-scope blocker, final artifacts and
usable version delivered. Only then complete the goal and stop for user feedback.
If a failure invalidates an earlier phase exit, repair and revalidate that phase
before advancing again; do not use acceptance as a new feature/optimization loop.

### Convergence Rules

- Each phase exit records the candidate commit, requirement IDs, evidence paths,
  failed/pending items and an explicit exit decision. No advancement on intent or
  a partially green checklist. Keep progressive focused tests and small commits.
- Every optimization must name a failing gate, a measured bottleneck, a concrete
  hypothesis and a before/after result. Stop tuning an area once its gate is met.
- After two consecutive hypothesis-driven changes without material improvement,
  stop that optimization direction, summarize the evidence and choose a bounded
  alternative. Seek approval before a major dependency/scope/threshold change;
  this rule does not authorize weaker gates or mean the entire goal is blocked.
- Run tests proportional to the change. Do not repeatedly run unrelated green
  large-file matrices after every local edit; retain required affected regressions
  and final acceptance. No new formats, MyGo, desktop shell, M7, generic large-file
  editing, redesign or speculative engine/parser experiments are added here.

## Original Checkpoint Traceability

The six original checkpoints below retain their requirements and evidence mapping;
they are not six parallel tracks or permission to bypass the phase exits above.
Checkpoints 1-4 feed phase 1's functional closure and phase 2's performance work;
checkpoint 5 spans implemented safeguards and final reliability verification;
checkpoint 6 maps to phase 3. Partial completion does not complete the goal.

1. **Contracts, fixtures and feasibility.** Record failing baseline for normal
   selection and all four operations; freeze fixture manifests, typed ordering,
   source/view/job DTOs and an independent oracle. Prove a minimal 1 GB disk-spill
   sort and the XS shared-string/preview path, including preparation/RSS, before
   scaling frontend work. Record dependency
   decisions; an unsuccessful spike is evidence, not permission to drop sorting
   or Excel. Deliver `docs/large-file-workflows-contract.md` and harness skeleton.
2. **Unified fast opening for CSV and XLSX.** Implement owned bounded ingestion,
   automatic routing, progressive parsing, paged indices/shared strings and
   source-version identity. Remove size-based import rejection only when both
   backend and frontend routes are actually bounded. Prove LQ-01/02/07/09 and
   natural first-screen/memory measurements before proceeding.
3. **Search and filtering on both formats.** Add cancellable query jobs, paginated
   matches, disk-backed view maps, distinct-value browsing and Builder predicates.
   Integrate controls and incomplete-result states. Pass LQ-03/04 and query
   correctness/lifecycle tests, including complete counts beyond RAM-page bounds.
4. **Global sorting and the composed workflow.** Implement the chosen out-of-core
   engine, stable typed multi-key order, filter/sort composition and source mapping.
   Run complete-output oracle checks and real C1/C10/X1/XM UI workflows. Pass
   LQ-05/06; no prefix-only or top-N substitute.
5. **Reliability and regressions.** Exercise cancellation/supersession, sheet/tab
   isolation, disconnects, stale sources, disk-full, restart and cleanup; profile
   all memory/transport/temp paths. Run changed-package race tests and small-file
   Alpha/workbench suites. Complete LQ-08 through LQ-12 and fix in-scope failures.
6. **Formal acceptance and handoff.** Run every LQ/LQP gate and unchanged applicable
   AP/LP gates on the final implementation. Produce
   `docs/large-file-workflows-verification.md` and
   `docs/large-file-workflows-trial.md`, update milestones accurately, document a
   working launch command, close owned test processes, and stop for user feedback.

Repeatable `make test-large-workflows`, `test-large-workflows-ui`,
`test-large-workflows-lifecycle` and `test-large-workflows-perf` targets now exist;
the performance target currently covers only the initial slice above, not the
complete LQP matrix. Keep `make test` and
the original Alpha/large-read targets. Adapt only explicitly superseded query
guards, with old-to-new acceptance mapping in the report.

## Testing and Completion Rules

- Follow [browser-testing.md](browser-testing.md): headless tests by default,
  no system clipboard permission and no takeover of the user's screen. Formal
  60 Hz/real clipboard tests require a newly agreed interval and verified
  task-owned Yomado screen. A past authorization is not reusable input isolation.
- CLI/API/headless evidence may establish correctness and backend metrics, not
  replace actual-display gates. Pending desktop access is reported honestly;
  do not mark the goal complete with skipped required acceptance.
- All LQ-01 through LQ-12 and LQP-01 through LQP-08 must pass, including CSV
  **and** XLSX workflows. Preserve failures and remediation evidence. Record
  commands, implementation commits, environment, fixture manifests, raw metrics,
  oracle results and artifact paths; never infer a pass from implemented controls.
- `make test`, changed-package race tests, relevant legacy/new suites and
  `git diff --check` pass on the final implementation. No known in-scope corruption,
  inaccurate result, runaway resource use, crash or primary workflow blocker remains.
- A performance/dependency/scope obstacle requires an explicit decision and
  evidence, not a weaker benchmark or a return to browsing-only acceptance.
  No fake claim of unlimited physical resources: real disk/permission/format
  failures stay actionable and non-destructive, without an arbitrary file-size cap.
- Final handoff states the supported formats and measured workloads precisely.
  Do not claim legacy `.xls`/`.xlsb`, formula calculation, arbitrary hardware
  speed or complete M1-M6 certification without corresponding implementation/evidence.

## Accepted Goal Text

```text
按 /Users/hoo/AIStudio/opencsv/docs/next-goal-large-file-workflows.md
完成大文件 CSV/TSV 与 Excel .xlsx 的快速打开、全量搜索、过滤、全局排序闭环。
普通打开入口自动处理大小文件，不设置 10 MB 产品门槛，不要求用户切换大文件模式。
通过 LQ-01～LQ-12、LQP-01～LQP-08，包括 100 MB/1 GB/10 GB CSV、
百万行及多工作表/高基数共享字符串 XLSX；首屏、首次查询、完整结果、内存和磁盘均验收。
剩余工作按“功能补齐、性能稳定、验收交付”三个阶段依次推进，每阶段达标后再进入下一阶段。
保留原六个检查点的需求追踪，渐进测试并提交，保留适用的 Alpha/大文件读取回归门槛。
不扩展范围；只优化未达标项或实测回归，达标即冻结，不无限进行局部优化。
不以“只能浏览”、只排序已加载行、只完成 CSV 或只测试预热查询作为完成。
不引入 MyGo，不扩展到桌面壳、M7 或通用大文件编辑；重大引擎依赖变更先给出实测依据。
默认后台测试，不抢用户屏幕；正式桌面验收另行协调。
完成验收报告和体验指引后停止，等待用户反馈。
```
