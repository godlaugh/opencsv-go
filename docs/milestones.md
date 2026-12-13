# Milestones

## Status

**P1 · Large-file editing (Linux headless).** [Grid editing and recovery](large-file-edit.md)
cover local and browser-selected CSV, TSV and XLSX files. Edit in a paged grid,
paste, fill, insert or delete rows and columns, and query a read-only snapshot
of the draft. Eligible local files support replacement with an independent backup.
Workbook structural edits export values only. Formula recalculation, desktop
acceptance and cross-platform recovery remain outside this checkpoint.

**2026-12-13 · P0 large-file reopen (Linux headless).** The
[reopen verification](reopen.md#p0-cloud) covers persistent CSV/XLSX indexes
and search/filter/sort across service restarts, including same-metadata CSV
edits through both opening routes. This advances M1/M4/M6. The desktop acceptance
below applies to the earlier workflow release. P1 editing is tracked separately above.

Historical status (2026-11-15). Accepted reading implementation: `0954430`.
The accepted large-file workflow implementation is frozen at `c29b383`: all three
phases have completed, including final desktop acceptance on clean `808e880`.
LQ-01 through LQ-12 and LQP-01 through LQP-08 pass within the agreed local scope;
this does not complete whole M1/M4/M6. See the
[Phase 3 checklist](large-file-workflows-phase3.md).
Keep the original M0-M7 numbering below; implementation has progressed across
milestones rather than completing them strictly in order.
Scoped evidence is recorded in [alpha-verification.md](alpha-verification.md)
and [large-file-read-verification.md](large-file-read-verification.md). Neither
checkpoint replaces the uncompleted original milestone requirements.

| Milestone | Current status | Remaining acceptance work |
| --- | --- | --- |
| M0 | Complete | Completed in `v0.1`. |
| M1 | Bounded reading and large CSV/XLSX opening accepted | Unified opening and bounded XLSX preparation pass. Native picker/desktop integration and broader format/platform scope remain separate. |
| M2 | Small-file Alpha editing/fidelity/recovery accepted; not fully complete | General operation-based undo, broader workbook fidelity and desktop recovery acceptance beyond P1. |
| M3 | Common interactions and 60 Hz million-row scrolling accepted; not fully complete | Column pinning and the remaining original grid UX scope. |
| M4 | Bounded Alpha and full-dataset CSV/XLSX query workflow accepted | Search, filters and stable global sorting pass complete-result, first-use and composition gates. Type-confidence/sample explanations and broader scope remain. |
| M5 | Bounded Alpha SQL workflows accepted; not fully complete | Typed schema overrides, saved query snippets and broader numeric/date/error behavior. |
| M6 | 1 GB reading and large-query scale/resource slice accepted | Full-query latency, RSS, spill/storage, lifecycle, real-display, clipboard and legacy regressions pass. Large-edit resource budgets, desktop integration and cross-platform packaging remain separate. |
| M7 | Not started as a user-facing extension system | Internal commands are not yet a public extension API, plugin system or AI workflow. |

**Completed checkpoint (2026-11-11):** [Local Alpha Acceptance](next-goal-alpha.md).
All AL-01 through AL-10 and AP-01 through AP-04 pass on the reference environment.
It delivers a bounded, usable subset of M1-M5 and checks existing reliability
features from M6. It does **not** complete all of M1-M5 or replace their original
requirements. Deferred items stay open under their original milestone.
No MyGo or M7 work was introduced.

**Completed checkpoint (2026-11-11):**
[Progressive Large-File Reading](next-goal-large-file-read.md).
Deliver preview-first local-path reading up to approximately 1 GB, cancellable
background indexing and bounded resources. This is an M1/M6 reading slice, not
large-file editing or full M6 completion. LF-01 through LF-08 and LP-01 through
LP-04 pass, as does the complete Alpha rerun: 38 desktop cases passed without
skips, on the authorized 60 Hz Yomado work screen. Read-only mode and explicit
format/resource boundaries remain part of the accepted contract.
See [large-file-read-verification.md](large-file-read-verification.md) and the
[trial guide](large-file-read-trial.md). The task screen and test processes are
closed. Stop for user feedback; no next goal is started automatically.

**Completed checkpoint (started 2026-11-11, accepted 2026-11-15):**
[Fast Large-File CSV and Excel Workflows](next-goal-large-file-workflows.md).
The product priority is fast opening **and** complete search/filter/sort, not
browsing-only large-file support. The 10 MB boundary becomes an internal routing
detail rather than an import rejection or query-disable policy. Required evidence
includes 100 MB/1 GB/10 GB CSV, million-row and multi-sheet/shared-string-heavy
XLSX, correct complete results, first-use latency, cancellation and bounded RAM/disk.
All LQ/LQP requirements pass. This goal advances M1/M4/M6 without renumbering or
declaring them complete; no MyGo, desktop-shell or M7 work is started.
The approved DuckDB engine is connected to ordinary opening and the UI query
workflow. CSV/XLSX have complete search/filter/sort composition, source protection,
progress, cancel/retry and bounded storage. Phase 2 fixes 594 timing cases,
72 cancellation trials, eight resource routes, 18 full-source bounded routes
and 84 lifecycle cycles. Background regression passes 209 browser cases,
17 Go packages and 152 Node tests. Following native/Yomado/actual-60-Hz qualification
and explicit clipboard consent, clean `808e880` passes all remaining 33 formal
desktop cases without retries/skips. Reports, trial instructions, source hashes,
owned cleanup and the live preview are verified. Stop for user feedback; no next
goal is started. The libxml2 experiment is not adopted. See the
[final acceptance](large-file-workflows-acceptance.md),
[performance exit](large-file-workflows-phase2.md) and
[verification ledger](large-file-workflows-verification.md).

## M0: Foundation

Goal: prove the Go-first core and UI performance path.

- Initialize Go module and repo structure.
- Implement CSV dialect sniffing.
- Implement preview loading without whole-file reads.
- Implement row offset indexing.
- Add synthetic data generator and benchmark CLI.
- Add static Canvas grid prototype.
- Document architecture and next milestones.

Status: complete in `v0.1`.

## M1: Real File Opening

Goal: make opencsv useful for read-only inspection of real CSV and TSV files.

- Core and CLI open path.
- Encoding detection for UTF-8, UTF-8 BOM, UTF-16 LE/BE with BOM, heuristic UTF-16, and legacy single-byte fallback.
- Line ending detection for LF, CRLF, and CR.
- Delimiter and header detection.
- Fast preview loading without waiting on full-file indexing.
- Row offset indexing.
- Basic save, automatic backup, and preservation of detected encoding and line endings.
- Local API and Canvas prototype integration through `opencsv serve`.
- File picker through the chosen desktop shell.
- Background row indexing with progress and cancellation.
- Cell window API: fetch rows by offset range.
- Encoding conversion support for Shift-JIS, GBK, and Windows-1252.
- Delimiter and header override UI.
- Error row reporting for malformed records.

Acceptance target: 100 MB CSV opens to first screen in under 2 seconds on a modern laptop.

Core verification: a 112,857,510 byte generated CSV opened to first preview in 0 ms and completed full row indexing in 318 ms on 2026-05-26.

## M2: Editing MVP

Goal: spreadsheet-like editing that does not corrupt raw data.

- Single-cell edit, fill, paste, insert/delete rows and columns.
- Undo/redo operation log.
- Dirty state and atomic save.
- Backup and recovery file.
- Preserve delimiter, line endings, quoting style, and BOM by default.

Acceptance target: common CSV editing no longer requires Excel.

## M3: Grid UX

Goal: beat the feel of existing CSV editors.

- Frozen row and column headers.
- Column resize, reorder, hide, pin.
- Range selection and copy/paste.
- Keyboard shortcuts and command palette.
- Column menu with sort, filter, profile, rename, clean.
- Multi-column sort composition from column headers.
- Responsive inspector for selected column and cell.

Acceptance target: million-row scrolling stays fluid and selection feels native.

## M4: Filtering and Profiling

Goal: make data quality visible and filters effortless.

- Excel-style value checklist filters.
- Text, number, date, null, and invalid filters.
- Type inference with confidence and sample evidence.
- Column stats: nulls, distinct, min/max, common values.
- Filter chips that can switch between UI builder and expression mode.

Acceptance target: filtering is faster than writing SQL for everyday cases.

## M5: SQL Workbench

Goal: turn opencsv from editor into data workbench.

- Query current file and multiple opened files.
- Typed schema override.
- Query history and saved snippets.
- Result grid and export.
- Friendly errors with column names and sample bad values.

Acceptance target: numeric and date comparisons behave intuitively without hidden source mutation.

## M6: Reliability and Scale

Goal: make large-file work boring in the best way.

- 1 GB CSV first-screen benchmark.
- Sort/filter/query progress with cancellation.
- External file change detection.
- Crash recovery.
- Memory budget tests.
- Cross-platform packaging.

Acceptance target: opencsv is stable enough for daily use on macOS, Windows, and Linux.

## M7: Extensions and AI

Goal: make repeatable data work programmable.

- Command API.
- User scripts or WASM transforms.
- Plugin manifest and permission model.
- AI-assisted filters, SQL, transforms, and schema suggestions.
- Preview-first execution model for AI actions.

Acceptance target: AI speeds up data work without silently changing files.
