# Large-File Functional Closure Checklist

Updated: 2026-11-12, after `df53358` and the query-cell backend checkpoint.
Phase 1 remains active. This is a source/test audit, not a phase-exit decision,
final acceptance report, or claim that the current browser implements every API.
The [goal](next-goal-large-file-workflows.md) and its thresholds are unchanged.
Historical run identities and failures remain in the
[verification ledger](large-file-workflows-verification.md).

## Concrete Closure Work

Complete these items before freezing the functional candidate. A test inventory
is not a fresh passing run; reuse only evidence with a compatible implementation
identity and the required assertions. Do not restart already completed slices
merely because an older ledger paragraph still says they were pending.

| ID | State | Remaining Behavior or Evidence |
| --- | --- | --- |
| FC-01 | Backend slice tested; UI/persistence incomplete | `filterColumnBySelectedValue` still obtains truncated cells through the 1 MiB copy endpoint and sends a literal through the 256 KiB filter request. Use the new transient exact-view cell reference for the initial filter. Then preserve the full captured condition for recent/saved filters, combined views and replay after clear/reopen, without storing row IDs, a display prefix or approximate SQL. Cover storage/transport failures without claiming a successful save. Current manager-level literal replay is not browser persistence evidence. |
| FC-02 | Known presentation gap | `xlsx.StreamRow.MissingFormulaCache` becomes only `LargeReadStatus.MissingFormulaCaches`; the frontend does not consume that field. Report unavailable formula results to the user, distinguish them from computed zero, and verify preview/window/query/copy behavior and sheet-generation isolation. Do not calculate formulas or invent cached values. |
| FC-03 | Targeted coverage audit open | Enumerate the declared search options on CSV and XLSX in source and filtered/sorted views: case, whole cell, regex, column scope, Chinese, beginning/middle/tail/absent, complete match locators/highlights and navigation beyond 10,000. Existing CSV paging and workbook regex/scope tests are not the complete cross-format option matrix. Add only missing combinations that protect distinct behavior. |
| FC-04 | Targeted coverage audit open | Check full filter-result oracles for date/numeric nested predicates, blanks/missing cells, 0%/100%, and high-cardinality checklist replacement on both formats. Check XLSX 1900/1904, custom formats, error/boolean/rich strings, sparse/merged cells and cached/missing formulas through document/UI routes, not only the XML reader. Record exact missing assertions before adding tests. |
| FC-05 | Candidate not frozen | After FC-01/02 and affected tests are complete, identify one functional candidate and validate the ordinary path/chooser C1/C10/X1/every-XM composition against it. Reconcile the existing English/Chinese, system/light/dark, narrow/desktop and small-file regressions, plus blocked/queued/late work and source-version protections. The historical eight-pair composition aggregate spans pre/post-fix implementations and is not this candidate. |

The five-cycle/restart query-resource matrix, continuous server/renderer RSS,
temporary high-water accounting, three-natural-run latency and real 60 Hz/system
clipboard remain the existing phase-2/3 gates. They are not reasons to reopen
working UI features during this audit. Any functional defect they expose still
requires repair and revalidation of the affected phase.

## Requirement Traceability

The entries below identify real executable coverage, not accepted LQ gates.
Paths are relative to the repository root. No LQ/LQP gate is marked passed.

| Requirement | Existing Functional Coverage | Remaining Closure |
| --- | --- | --- |
| LQ-01 Ordinary opening | `pkg/appserver/legacy_import_test.go`, `range_source_test.go`, `encoding_open_test.go`; `tests/ui/encoded-csv.spec.mjs`, `quoted-csv.spec.mjs`, `large-composition.spec.mjs`. Routing, path/chooser, multipart/stdin, source ownership and frozen large workloads have checkpoint evidence. | FC-05 candidate evidence; retain exact threshold-boundary assertions and transport limits. No new size restriction is authorized. |
| LQ-02 Early preview/far windows | `pkg/csvcore/progressive_preview_test.go`, `paged_offsets_test.go`; `pkg/document/large_read_test.go`, `large_workbook_test.go`; `pkg/xlsx/stream_test.go`; range-opening and held-index browser evidence. | FC-05 regression reconciliation; natural preview latency belongs to LQP acceptance, not held-reader proof. |
| LQ-03 Search | `pkg/document/large_search_test.go`, `search_scope_test.go`, `large_search_mapped_test.go`, `large_sorted_scan_test.go`, `large_cell_test.go`; `tests/ui/search-scope.spec.mjs`, `large-read.spec.mjs`. CSV full paging, worksheet regex/whole-cell/column scopes, mapped/source navigation, late replies and long-value fragments are covered. | FC-03; FC-02 for unavailable formula results. |
| LQ-04 Filters | `pkg/document/large_view_test.go`, `large_values_test.go`, `large_csv_test.go`, `large_filter_cell_test.go`; `tests/ui/large-filter.spec.mjs`. Full mapped row checks, nested predicates, blanks, paged distinct values, cancellation and replacement have coverage. | FC-01 and FC-04; the new query-cell endpoint does not fix the existing UI on its own. |
| LQ-05 Global stable sorting | `pkg/document/large_sort_test.go`, `sort_replay_test.go`; `pkg/queryview/key_test.go`, `sqlite_test.go`, `storage_test.go`; `tests/ui/sort-modes.spec.mjs`, `large-sort.spec.mjs`. Independent rank/full-order oracles cover precision, typed modes, ties and both directions; native spill and restricted complete-key recovery are tested. | FC-05 affected regression/candidate evidence. Do not replace complete order checks with head/tail samples. |
| LQ-06 Composition and replay | `tests/ui/large-composition.spec.mjs`, `saved-views.spec.mjs`, `encoded-csv.spec.mjs`; `tests/large-workflows/composition-oracle.mjs`. Historical eight path/chooser pairs check 72 complete result sets across C1/C10/X1/all XM sheets. | FC-01 full-literal saved/replayed conditions and FC-05 single-candidate composition. Page-only clipboard capture is not system clipboard acceptance. |
| LQ-07 XLSX semantics | `pkg/xlsx/stream_test.go`, `shared_pages_test.go`, `xlsx_test.go`; `pkg/document/large_workbook_test.go`, `large_workbook_handoff_test.go`; `tests/ui/workflows.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`. Selected-sheet streaming, rich/shared/inline values, sparse coordinates, dates, cache metadata and generation isolation have coverage. | FC-02 and FC-04. Dictionary/reader tests alone do not prove user-visible unavailable-value behavior. |
| LQ-08 Cancellation/retry | `pkg/document/large_read_test.go`, `large_search_mapped_test.go`, `large_view_test.go`, `large_sort_test.go`, `large_filter_cell_test.go`; `pkg/appserver/large_read_disconnect_test.go`; `tests/ui/large-read-lifecycle.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`. Blocked readers, queued native jobs, retry, sort retained views, tab/close and late responses have coverage. | FC-01 request/persistence cancellation and FC-05 regression reconciliation. Resource high-water/long-run proof is separate. |
| LQ-09 Source/version protection | `pkg/document/large_read_test.go`, `large_csv_test.go`, `large_workbook_handoff_test.go`, `large_filter_cell_test.go`; `pkg/appserver/range_source_test.go`; stale/late browser cases and composition source hashes. | FC-01 replay must be an immutable literal, never a stale cell address; FC-05 affected verification. |
| LQ-10 Bounded ownership/recovery | `pkg/csvcore/row_store_test.go`, `paged_offsets_test.go`; `pkg/xlsx/stream_storage_test.go`; `pkg/queryview/storage_test.go`; `tests/ui/large-read-lifecycle.spec.mjs`, native-spill browser cases. Partial writes, permission/quota faults, retry, previous-view retention and owned cleanup have checkpoint evidence. | FC-01 large-condition storage failure handling. Full five-cycle/restart query-resource proof and LQP-07/08 remain open; configured buffers are not RSS measurements. |
| LQ-11 UI states/layout | `tests/ui/workbench.spec.mjs`, `large-read.spec.mjs`, `large-filter.spec.mjs`, `large-sort.spec.mjs`, `sort-modes.spec.mjs`, `long-display.spec.mjs`; inspected narrow/desktop error states. | FC-01/02 localized states and FC-05 locale/theme/layout reconciliation. Default tests stay headless. |
| LQ-12 Legacy regressions | `pkg/appserver/alpha_test.go`; `tests/ui/workflows.spec.mjs`, `workbench.spec.mjs`, `large-read.spec.mjs`, `large-read-lifecycle.spec.mjs`; retained Alpha/performance contracts. | FC-05 targeted functional regressions, then unchanged applicable formal gates. LF-06 query-disable expectations are deliberately replaced by LQ-03/04/05/06, not its mutation/source-safety guards. |

## Current Checkpoint Evidence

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

Exit decision: **not met**. FC-01/02 are known behavior gaps, FC-03/04 need the
specific coverage audit, and FC-05 has no frozen candidate. Continue Phase 1;
do not start independent performance tuning or mark the goal complete.
