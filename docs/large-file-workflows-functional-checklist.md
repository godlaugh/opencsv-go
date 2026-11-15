# Large-File Functional Closure Checklist

Phase 1 record: 2026-11-13, frozen product candidate `419bb2c`.
Current status (2026-11-15): Phase 2 exited against `c29b383`; Phase 3 is complete.
See the [performance exit decision](large-file-workflows-phase2.md). Historical
pending statements below retain their original checkpoint scope.
Clean Phase 3 revalidation now passes 209 background browser cases (three
declared desktop skips), 17 Go packages and 152 Node tests. The query-load scroll
and large-copy bridge scripts have clean headless diagnostics. The later clean
`808e880` formal run passes all 33 desktop/clipboard/legacy cases. Final per-ID
sign-off is in the [acceptance report](large-file-workflows-acceptance.md).
The historical Phase 1 decision below is functional closure only; later latency,
resource, real-display and system-clipboard evidence is qualified separately.
The [goal](next-goal-large-file-workflows.md) and its thresholds are unchanged.
Historical run identities and failures remain in the
[verification ledger](large-file-workflows-verification.md).

## Functional Checkpoints

FC-01 through FC-05 have functional checkpoint coverage. The frozen composition
and reconciled regression evidence below support phase exit. Reuse evidence only
with a compatible implementation identity and the required assertions; historical
pending notes are not instructions to restart already completed slices.

| ID | State | Behavior and Evidence |
| --- | --- | --- |
| FC-01 | Functional checkpoint covered | The selected-value UI now uses the exact-view cell reference, reads the captured literal in bounded byte pages, and persists complete recent/saved/combined conditions in IndexedDB. Large replays use sealed purpose-specific block uploads, not larger filter requests. UTF-8/UTF-16/XLSX browser cases cover complete results, export/import, server restart/reopen, storage failure/retry and unchanged sources. Migration/concurrent writes and capture/transport cancellation have coverage. Retain these tests in FC-05; this is not resource or formal gate acceptance. |
| FC-02 | Functional checkpoint covered | Both XLSX decoders preserve missing formula results as blanks, separately count unavailable caches and retain real zero/FALSE/empty-string results. The localized source-sheet notice distinguishes partial/final counts and clears on sheet/tab/source invalidation. Small/large path/chooser cases cover preview, complete window/filter results, search, sorting, page-only copy, retry and generation isolation. No formulas are calculated. Retain these cases in FC-05; this is not formal gate acceptance. |
| FC-03 | Functional checkpoint covered | A shared independent oracle checks 13 option/position cases in original, filtered/sorted and whole-source scopes on small/large CSV/XLSX. Every match coordinate/range is verified. The 20,050-row matrix checks all 10,025 filtered and 20,050 source matches, wraparound and both directions across the 10,000/10,001 boundary. Compact full-column requests no longer depend on cached mapped rows; small replace retains captured column/partial-cell scopes. Existing late-response, long-value, generation and header cases remain in regression. Retain this matrix in FC-05; it is not a performance/resource or formal LQ gate. |
| FC-04 | Functional checkpoint covered | Complete small/large CSV/XLSX results cover blank/zero/formula caches, nested date/numeric predicates, 0%/100%, paged checklist replacement, error/boolean/rich strings and sparse/merged coordinates. Both epochs, custom-format sections and 23 invariant builtin IDs have full-value query tests. Six region-dependent IDs now have explicit file-level interpretation across both decoders and ordinary opens, with raw/notice defaults, explicit-format precedence, retry/refresh/sheet retention, full query results and late-response isolation. UI language never changes values. Retain this matrix in FC-05; no formal gate is accepted here. |
| FC-05 | Frozen functional candidate covered | Clean committed `419bb2c` passes all eight ordinary path/chooser C1/C10/X1/every-XM composition cases with one binary and web/harness hash set. All 72 complete result sets pass, with unchanged sources and reclaimed owned scratch. Reconciled regression covers 156 unique background cases, locales/themes/layouts, small-file behavior, blocked/queued/late work and source protection. A test-only saved-view commit wait was corrected and repeated ten times; all ten saved-view cases then pass. All 17 Go packages, focused race/socket checks and 42 Node tests pass. Three actual-desktop cases remain reserved, not accepted. |

The five-cycle/restart query-resource matrix, continuous server/renderer RSS,
temporary high-water accounting, three-natural-run latency and real 60 Hz/system
clipboard remain the existing phase-2/3 gates. They are not reasons to reopen
working UI features during this audit. Any functional defect they expose still
requires repair and revalidation of the affected phase.

## Frozen Candidate Closure

The [FC-05 verification record](large-file-workflows-verification.md#frozen-functional-candidate-and-phase-1-exit)
contains the current LQ-01 through LQ-12 functional closure table, exact candidate
identity, run reconciliation and remaining acceptance work. The audit identified
no remaining in-scope functional implementation gap or primary workflow blocker.
The first 159-case run is retained as 155 passed, three desktop skips and one
test-synchronization failure; it is not relabelled an all-green run. Corrected
saved-view evidence is compatible because no product sources changed.

Next work is restricted to existing-scope performance/resource failures and
regressions: actual first-use browser/server measurements, X250 search/filter,
chooser transfer/preparation, complete RSS/temp/lifecycle accounting and original
three-run requirements. No LQ/LQP gate is accepted by this phase exit. The
`test-large-workflows-perf` target now covers an initial 24-case C1/X250
path/chooser tail-search/1%-filter slice. Default PGO build `4391ffb` now passes
all 24 cases, closing the X250 tail/1%-filter timing failures for this slice.
The source implementation retains FC-05 semantics; the checked-in compiler
profile changes the build, not decoding rules, cache budgets or dependencies.
All result/source/cleanup checks pass. Earlier chooser timings were inflated by
all-request test interception; the corrected harness removes it before
measurement. Product read-ahead and larger dictionary-page experiments were
discarded. See the [performance checkpoint](large-file-workflows-verification.md#phase-2-first-use-harness)
and [PGO evidence](large-file-workflows-verification.md#profile-guided-build-checkpoint).
The expanded search harness now enumerates 324 cases. Clean `05b0fd0` passes
108 C100/C1/X250 path/chooser cases, covering beginning/middle/tail/absent/many
searches plus 1% filters with three fresh sessions each. A newly exposed
progressive-navigation defect is repaired and revalidated by six deterministic
CSV/XLSX cases, 45 affected UI regressions and these natural repeated workflows.
Full results, source hashes and eventual owned cleanup pass. Eighteen C1 chooser
records retain an index file in the earliest post-session-removal snapshot, then
show empty storage later; they do not establish subsecond physical cleanup.
See the [core checkpoint](large-file-workflows-verification.md#core-search-three-run-checkpoint).
Clean `71aef47` additionally passes all 36 C10 path/chooser search/1%-filter
cases. All applicable complete result sets pass. The cleanup audit separately
reproduced `CloseAll` missing a session already removed by an in-flight close.
A lifecycle-count repair passes repeated manager/real-HTTP tests, both full Go
build modes and focused race checks. Clean repair `208c1be` also passes all 51
affected background UI cases and two natural chooser checks: C10 prefix search
54.808 s and X250 1% filter 9.504 s, with complete results, source protection and
eventual owned cleanup. This restores that affected functional closure. Earlier
three-run query timings are not relabelled as measurements of the repair; these
two confirmation cases do not replace three repeats or prove subsecond cleanup.
Clean `07056df`, with unchanged product/harness sources, then passes all 36 XS
path/chooser cases with two million shared strings, including complete 250,000-
match navigation and full filtered values. This brings repeated original-view
search/1%-filter evidence to 180/324 cases; X1 and every XM sheet remain pending.
Clean `7617a35` then passes all 36 million-row X1 path/chooser cases with the
same product/harness sources, complete match/filter oracles and owned cleanup.
The cumulative repeated slice is now 216/324; the remaining 108 cases cover
all three XM sheets. No complete LQ/LQP gate is accepted by these slices.
The full matrix and final report/trial/milestone delivery remain phase-2/3 work.
A new functional defect invalidates the affected closure until repaired and
revalidated.

## Pre-Freeze Coverage Audit

The entries below preserve the audit before FC-05. Their FC-05 pending entries
are superseded by the frozen-candidate decision above and the verification
record's current closure table. Paths are relative to the repository root.
They identify executable coverage, not accepted LQ/LQP gates.

| Requirement | Existing Functional Coverage | Remaining Closure |
| --- | --- | --- |
| LQ-01 Ordinary opening | `pkg/appserver/legacy_import_test.go`, `range_source_test.go`, `encoding_open_test.go`; `tests/ui/encoded-csv.spec.mjs`, `quoted-csv.spec.mjs`, `large-composition.spec.mjs`. Routing, path/chooser, multipart/stdin, source ownership and frozen large workloads have checkpoint evidence. | FC-05 candidate evidence; retain exact threshold-boundary assertions and transport limits. No new size restriction is authorized. |
| LQ-02 Early preview/far windows | `pkg/csvcore/progressive_preview_test.go`, `paged_offsets_test.go`; `pkg/document/large_read_test.go`, `large_workbook_test.go`; `pkg/xlsx/stream_test.go`; range-opening and held-index browser evidence. | FC-05 regression reconciliation; natural preview latency belongs to LQP acceptance, not held-reader proof. |
| LQ-03 Search | `pkg/document/large_search_test.go`, `search_scope_test.go`, `large_search_mapped_test.go`, `large_sorted_scan_test.go`, `large_cell_test.go`; `tests/ui/search-options.spec.mjs`, `search-scope.spec.mjs`, `large-read.spec.mjs`, `formula-cache.spec.mjs`. The cross-format option/locator/highlight matrix complements full paging, mapped/source navigation, held-window reveal, late replies, long-value fragments and unavailable formula results. | FC-05 single-candidate reconciliation; natural latency and resource gates remain separate. |
| LQ-04 Filters | `pkg/document/large_view_test.go`, `large_values_test.go`, `large_csv_test.go`, `large_filter_cell_test.go`; `tests/ui/large-filter.spec.mjs`, `long-display.spec.mjs`, `workbook-semantics.spec.mjs`. Full mapped row checks, nested predicates, blanks, paged distinct values, complete selected-cell literals, regional dates, cancellation and replacement have coverage. | FC-05 candidate reconciliation. |
| LQ-05 Global stable sorting | `pkg/document/large_sort_test.go`, `sort_replay_test.go`; `pkg/queryview/key_test.go`, `sqlite_test.go`, `storage_test.go`; `tests/ui/sort-modes.spec.mjs`, `large-sort.spec.mjs`. Independent rank/full-order oracles cover precision, typed modes, ties and both directions; native spill and restricted complete-key recovery are tested. | FC-05 affected regression/candidate evidence. Do not replace complete order checks with head/tail samples. |
| LQ-06 Composition and replay | `tests/ui/large-composition.spec.mjs`, `saved-views.spec.mjs`, `encoded-csv.spec.mjs`, `long-display.spec.mjs`; `tests/large-workflows/composition-oracle.mjs`. Historical eight path/chooser pairs check 72 complete result sets across C1/C10/X1/all XM sheets. Oversized literal browser persistence/restart replay has a separate fresh functional checkpoint. | FC-05 single-candidate composition. Page-only clipboard capture is not system clipboard acceptance. |
| LQ-07 XLSX semantics | `pkg/xlsx/stream_test.go`, `shared_pages_test.go`, `xlsx_test.go`, `formula_cache_test.go`, `semantics_test.go`, `number_format_test.go`; `pkg/document/large_workbook_test.go`, `large_workbook_handoff_test.go`, `workbook_sparse_test.go`; `tests/large-workflows/formula-fixture_test.go`, `semantics-fixture_test.go`; `tests/ui/workflows.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`, `formula-cache.spec.mjs`, `workbook-semantics.spec.mjs`. Selected-sheet decoding, rich/shared/inline values, sparse coordinates, both epochs, explicit regional interpretation, unavailable formula presentation and generation isolation have coverage. | FC-05 candidate reconciliation. |
| LQ-08 Cancellation/retry | `pkg/document/large_read_test.go`, `large_search_mapped_test.go`, `large_view_test.go`, `large_sort_test.go`, `large_filter_cell_test.go`; `pkg/appserver/large_read_disconnect_test.go`; `tests/ui/large-read-lifecycle.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`, `large-views.test.mjs`, `query-transport.test.mjs`. Blocked readers, queued native jobs, retry, sort retained views, capture/transfer cancellation, tab/close and late responses have coverage. | FC-05 regression reconciliation. Resource high-water/long-run proof is separate. |
| LQ-09 Source/version protection | `pkg/document/large_read_test.go`, `large_csv_test.go`, `large_workbook_handoff_test.go`, `large_filter_cell_test.go`; `pkg/appserver/range_source_test.go`, `query_options_test.go`; stale/late browser cases, immutable complete-literal replay and composition source hashes. | FC-05 affected verification. |
| LQ-10 Bounded ownership/recovery | `pkg/csvcore/row_store_test.go`, `paged_offsets_test.go`; `pkg/xlsx/stream_storage_test.go`; `pkg/queryview/storage_test.go`; `tests/ui/large-read-lifecycle.spec.mjs`, native-spill and long-condition storage/browser cases. Partial writes, permission/quota faults, retry, previous-view retention and owned cleanup have checkpoint evidence. | Full five-cycle/restart query-resource proof and LQP-07/08 remain open; configured buffers are not RSS measurements. |
| LQ-11 UI states/layout | `tests/ui/workbench.spec.mjs`, `large-read.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`, `sort-modes.spec.mjs`, `long-display.spec.mjs`, `formula-cache.spec.mjs`; inspected narrow/desktop states, including complete-condition save/read failures and localized missing-result notices. | FC-05 locale/theme/layout reconciliation. Default tests stay headless. |
| LQ-12 Legacy regressions | `pkg/appserver/alpha_test.go`; `tests/ui/workflows.spec.mjs`, `workbench.spec.mjs`, `large-read.spec.mjs`, `large-read-lifecycle.spec.mjs`; retained Alpha/performance contracts. | FC-05 targeted functional regressions, then unchanged applicable formal gates. LF-06 query-disable expectations are deliberately replaced by LQ-03/04/05/06, not its mutation/source-safety guards. |

## Previous Backend Checkpoint (`add0f03`)

The query-cell backend uses an exact document/generation/worksheet/view/job
identity plus a visible row and source column. Reads happen outside the source
control lock; identity is rechecked under that lock before any query is retired.
Normalized stores skip unselected fields. The stored condition is the complete
literal and retains contains/case semantics. No copy/display/request budget was
raised. Working memory still depends on an individual complete value/CSV record.

Fresh tests in this checkpoint:

- All 17 Go packages pass `go test ./... -count=1`.
- Focused csvcore/document/appserver race tests pass; the existing Darwin native
  linker warning remains, with no race report.
- New tests cover UTF-8/UTF-16 values over 5 MiB, contains versus equality,
  case sensitivity, sorted visible-to-source mapping, backend literal replay,
  worksheet identity, invalid/conflicting references, blocked cancellation,
  filter/sort replacement, retry, close and source invalidation.
- Filter and combined-sort HTTP requests remain below 1 KiB and status responses
  below 16 KiB for the 5 MiB seed tests. Original copy limits still reject the
  same oversized copy payload.

The initial workbook test assumed automatic header detection on a sparse fixture;
it was corrected to explicitly request a header. No production header behavior
or acceptance threshold changed. The current change does not alter frontend
code, launch a visible browser or supersede the preview at port 51723. That
preview still uses the `df53358` backend.

## Complete-Literal UI/Persistence Checkpoint

The initial selected-value filter sends a transient exact-view reference. The
browser then retrieves the already captured condition in pages of at most
256 KiB, reconstructing UTF-8 only after every byte arrives. Saved replay above
128 KiB uses immutable 4 MiB blocks in a sealed `query-options` source; file
sources cannot be consumed as options, nor can options sources be opened as files.
Sources are single-use, expire when abandoned and are released on failure/cancel.
Existing filter request, copy, display, source-slot and pending-block limits remain.

IndexedDB is authoritative after a collection is written. Small legacy
localStorage mirrors remain readable; oversized conditions never enter that
limited store. Failed writes do not advance the saved count or report success.
Transactional read-modify-write protects concurrent additions, including separate
connections. Non-array damaged collections remain recoverable. Conditions retain
literal contains/case/column semantics without row identities or approximate SQL.

`long-display` covers UTF-8/UTF-16 values over 5 MiB and a real 256-column XLSX
with rows exceeding the display budget. Complete selected-filter result IDs,
filter/combined persistence, export/import, restart/reopen replay, bounded transfer,
source hashes, populated canvases and narrow/desktop screenshots are checked.
An injected literal-read failure retains the accepted filter and can retry Save;
an injected IndexedDB quota failure does not claim a save. The verification ledger
records passing regression runs and earlier failures without rewriting history.

Exit decision at that checkpoint: **not met**. FC-01 had functional checkpoint coverage, but
FC-02 was a known presentation gap, FC-03/04 needed the specific coverage audit,
and FC-05 had no frozen candidate. The decision was to continue Phase 1 without
starting independent performance tuning or marking the goal complete.

## Formula-Cache Availability Checkpoint

FC-02 now has functional coverage through both ordinary opening routes and both
XLSX decoders. Empty numeric/boolean formula caches are unavailable, not zero or
FALSE; a cached empty string remains a genuine empty result. The source-sheet
notice does not claim filtered-result counts or a completed count during indexing.
It is separate from indexing and storage errors. The formula fixture has 300 data
rows on Data and one on Other; optional unused ZIP padding selects the large route
without making this a performance workload.

The shared SQL comparator also no longer coerces blank strings to numeric zero
in comparisons. Explicit casts retain their previous policy. Complete small/large
CSV/XLSX result checks distinguish blank, whitespace, zero and cached FALSE.
An affected search regression exposed a window-loading race: source-match reveal
could mistake an unloaded cell for a truncated value. Search selection now joins
the in-flight window; ordinary scroll prefetch remains nonblocking. Held-window
reveal and UTF-8/UTF-16 beyond-prefix fragments protect both behaviors.

Phase-1 exit is **not met**. FC-03/04 audits and FC-05's frozen single-candidate
composition remain open. No LQ/LQP or desktop/resource gate is accepted here.

## Workbook Value Parity Checkpoint

Ordinary small and large XLSX routes now agree on 1900/1904 dates, custom datetime
values, builtin times, raw numeric precision, booleans/errors and rich strings
without phonetic annotation text. Sparse worksheet rows survive the small-file
working-copy conversion, edit and save without shifting source coordinates.
Sheet discovery/decoding no longer inflates unselected worksheets or media.
The 320-row semantic fixture deliberately has an unreadable unselected part;
opening Data succeeds, selecting that part fails without replacing the view.

The matching CSV oracle and all eight XLSX size/epoch/open-route combinations
check full source values and row IDs, nested date/numeric/boolean predicates,
stable date ordering, search/copy coordinates, zero/all matches and sheet changes.
Large checklist selections span distinct-value pages and a search replacement.
Quoted SQL identifiers no longer become reserved words or positional aliases.
Date Builder comparisons exclude blank/invalid dates, and ordinary small filter
replacement reapplies its active keys without inheriting unrelated saved-view
sort ties. No sort history or SQL Console capability is silently substituted for
the full-source filter/sort contract.

At that checkpoint, FC-04 remained open for month-only/elapsed/conditional format classification;
FC-03's declared option matrix and FC-05's frozen composition are also open.
No formal LQ/LQP, resource, three-repeat performance or desktop gate is accepted.

## Number-Format Section Checkpoint

The semantic fixture now has 18 columns, adding month-only dates, elapsed numeric
quantities, conditional date/numeric sections and literal spacing/fill tokens.
Both epochs and small/large path/chooser routes validate every stored/mapped
value and source row through full search, nested filtering, date ordering, exact
copy, numeric elapsed ordering/filter replacement and worksheet changes. The
matching CSV oracle uses the same canonical query values. Unit coverage includes
all six comparison operators, positive/negative/zero/text sections, text-section
fallback, escaped/quoted semicolons and malformed/extreme conditions. Numeric
values never inherit date tokens from another section or wrap as elapsed clocks.

FC-04 has one identified format path still to reconcile: implicit regional
builtin IDs without formatCode. The Open XML table itself contains locale
ambiguities, so adding guessed IDs or depending on the UI language is not closure.
FC-03 and FC-05 also remain open. Phase 1 and all formal gates remain unchanged.

## Search-Option Matrix Checkpoint

The 320-row option fixture has mixed case, substring/whole-cell and regex matches,
repeated Chinese text, a supplementary Unicode character, an identical token in
another column, and explicit beginning/middle/tail markers. Thirteen cases run
in each original, filtered/numerically sorted and whole-source scope on four
ordinary routes: small/large CSV and small/large XLSX. Expected locators and
UTF-16 ranges come from fixed fixture categories, not production matcher helpers.
Every paged result is checked, with UI first/last/next navigation and actual
preview/grid highlights. Light desktop and dark narrow captures remain readable.

A separate 20,050-row functional fixture retains 10,025 sorted matches. It checks
every result in both view/source scopes, wraps to the tail, and crosses a result
page boundary in both directions, including match 10,000/10,001. Full-column
search now uses the existing column predicate on small files as well as large
ones; it never demands loading the whole mapped column first. Search navigation
and small-file replace/preview preserve the captured scope, including partial
cells even if the live selection later becomes a whole column. Other columns,
hidden rows and original source bytes remain protected.

FC-03 has functional checkpoint coverage. FC-04's implicit regional format audit
and FC-05's frozen candidate composition are still open. Phase 1 has not exited,
and no LQ/LQP, performance/resource or desktop gate is accepted.

## Invariant Regional Format Checkpoint

Both decoders now classify the 23 additional invariant regional builtin IDs from
the published table, while explicit formatCode still overrides the ID. Thai
elapsed format 79 remains a numeric day quantity like format 46. Unit tests cover
each ID, both date epochs, cached numeric formula results, string cells, raw
precision, invalid values, explicit overrides and ambiguous/unknown IDs.

The semantic fixture has 23 columns. The extra regional date/time/datetime,
elapsed and unresolved-format values participate in complete source/mapped value
checks and search counts. The regional date column is also globally sorted and
filtered with stable full-result verification. The source-sheet notice can show
formula-cache and unresolved-format counts together, without turning a filtered
count into a source count. Both readers ignore nonnumeric and explicitly resolved
cells when counting ambiguity.

FC-04 remains open for explicit interpretation of IDs 34/35/52/53/55/56. The
proposed file-level selector is a user preference request, not an approved scope
reduction or an implemented capability. FC-05 and all formal gates remain open.

## Explicit File-Level Region Checkpoint

The optional region selector is now implemented without changing the unspecified
default. It affects only the six implicit region-dependent IDs and cannot
override a stored formatCode. The chosen region is independent of UI locale,
propagates through both ordinary open transports/decoders, and remains attached
to the current workbook across retry, refresh and worksheet changes. Unsupported
regions fail before source consumption or query replacement. A new open defaults
to unspecified; this is not an OS-wide or permanently stored file preference.

Both-epoch decoder tests cover every ambiguous ID, all four regions and raw
fallback. Manager tests verify complete rows on small/large path/upload sources,
same-session re-read, retry/refresh retention, cancellation and dirty-file guards.
The eight browser workflows verify complete source/mapped values, search counts,
typed global sorting, filtering, invalid/failed changes, worksheet retention and
light/dark narrow/desktop dialogs. Held replies cover dialog dismissal,
subsequent edits/undo and switching away/back. Reproduced stale-grid and lost
dirty-state cases after dismissing the dialog are fixed. Small XLSX
materialization now also preserves workbook identity, selected
sheet and region through backup restore, undo/redo and subsequent save.

FC-04 has functional checkpoint coverage. FC-05 must still freeze a committed
candidate and reconcile the large workload composition and applicable regression
matrix before Phase 1 can exit. No LQ/LQP or performance/resource/desktop gate is
accepted by this checkpoint.
