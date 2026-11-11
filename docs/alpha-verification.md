# Local Alpha Verification

Status: in progress. Started 2026-11-11. Scope: [next-goal-alpha.md](next-goal-alpha.md).

## Baseline

- Product baseline: `166d3c5`; accepted plan: `fed959b`.
- `make test`: passed on 2026-11-11 after restoring missing Go dependencies.
- Go: `go1.24.5 darwin/arm64`; Node: `v22.21.0`.
- Prior milestone notes are not counted as fresh Alpha acceptance.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| AL-01 | Not rerun | Open, upload, tab selection restoration |
| AL-02 | Not rerun | Edit, structural changes, undo/redo |
| AL-03 | API passed; UI pending | `TestAlphaFormatMatrix`: nine representative combinations, backups, Save As, restore/undo/redo |
| AL-04 | Not rerun | Find, scoped replace, preview |
| AL-05 | Not rerun | Filters, nested Builder, sorts, saved views |
| AL-06 | Not rerun | SQL, unsaved changes, joins, history, export |
| AL-07 | Not rerun | Profile, validation, deterministic fix |
| AL-08 | Not rerun | Keyed comparison, bidirectional merge |
| AL-09 | Not rerun | Read-only, dirty close, overwrite, restart recovery |
| AL-10 | Not rerun | System clipboard, palette, shortcut, locales |
| AP-01 | Not measured | Three 100 MB UI opens, each below 2 s |
| AP-02 | Not measured | Three full indexes and far-row reads |
| AP-03 | Not measured | Bounded cache, revisits, edit retention, memory |
| AP-04 | Not measured | Three 10 s scrolling runs and traces |

## Known Baseline Risks

- The frontend's window-row map currently has no eviction.
- Wheel events synchronously redraw and update surrounding panels.
- Opening requests synchronous full indexing; measure before changing it.

These are investigation findings, not measured gate results. No Alpha completion
is claimed until the full ledger passes. Generated fixtures and browser artifacts
belong under ignored `.cache/`, not in version control.

## Fixes and Regression Evidence

### CR Record Separators and Multiline Cell Fidelity

The new AL-03 matrix initially failed: CR-separated UTF-16 BE and Windows-1252
files were parsed as one record. The same defect affected UTF-8. After fixing
parsing, the save/reopen assertion exposed a second defect: the writer replaced
LF characters inside cell values with the document's record separator.

- Normalize CR record separators outside quoted fields; keep quoted CR data.
- Preserve escaped quotes during normalization, including CRLF input.
- Index CR boundaries correctly when the next record begins with a quote.
- Write the configured separator only between records, without rewriting values.
- CR-only files use the correct materialized reader instead of the LF-only fast
  streaming/indexed reader. This is within the small-file edit scope; CR large-file
  performance is not certified by this Alpha.

Verification: `make test` passed after the fix. Added behavioral tests:
`TestAlphaFormatMatrix`, `TestCRRecordsPreserveQuotedContentAndWindows`, and
`TestRecordEndingDoesNotRewriteCellNewlines`. The matrix checks data and metadata
after save/reopen, exact backup bytes, restore dirty state, undo/redo and Save As
without changing the original. It is API evidence, not browser acceptance.
