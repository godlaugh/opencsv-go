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
| AL-01 | Passed | Browser CSV/TSV, upload destination dialog, two-tab selection restoration; API temporary-save guard |
| AL-02 | Passed | Browser Chinese multiline edit, clipboard rectangle, fill, row/column insert/delete, undo/redo with API value assertions |
| AL-03 | Passed | Nine-combination API matrix plus browser save/reopen, exact backup, restore/undo and Save As |
| AL-04 | Passed | Browser case/whole/regex, next/previous, unchanged preview and selection-scoped replace/undo |
| AL-05 | Not rerun | Filters, nested Builder, sorts, saved views |
| AL-06 | Passed | Browser unsaved score, second-file join, numeric CAST/date, selected result/export, invalid query recovery and reloaded history |
| AL-07 | Not rerun | Profile, validation, deterministic fix |
| AL-08 | Not rerun | Keyed comparison, bidirectional merge |
| AL-09 | Not rerun | Read-only, dirty close, overwrite, restart recovery |
| AL-10 | Passed | Headed Chromium: native copy, `pbpaste` equality, native paste/undo, palette and focus in en/zh-cn |
| AP-01 | Not measured | Three 100 MB UI opens, each below 2 s |
| AP-02 | Baseline passed; final rerun pending | 112,857,510 bytes; index 401.038/395.663/396.233 ms; window 0.147/0.197/0.139 ms; first/last values asserted |
| AP-03 | Not measured | Bounded cache, revisits, edit retention, memory |
| AP-04 | Reference configuration pending | Current headed browser measured 120 Hz, not the required 60 Hz; do not count as acceptance |

## Known Baseline Risks

- The frontend's window-row map currently has no eviction.
- Wheel events synchronously redraw and update surrounding panels.
- Opening requests synchronous full indexing; measure before changing it.

These are investigation findings, not measured gate results. No Alpha completion
is claimed until the full ledger passes. Generated fixtures and browser artifacts
belong under ignored `.cache/`, not in version control.

## Repeatable Browser Suite

```sh
npm ci
npx playwright install chromium
make test-ui
make test-perf
```

The suite builds the Go binary, starts a loopback-only server on an unused port,
uses generated fixtures, and stops its owned server/browser on completion.
Tests are sequential. Chromium is headed; clipboard tests use the real macOS
clipboard and leave generated fixture text there. Do not use the clipboard during
those tests. Browser traces/screenshots and JSON results are under `.cache/alpha/`.
The server-restart test retains the browser's local storage on the same origin.

The test route appends a read-only state getter to the served module for cache,
selection and source-row assertions. It does not change application functions.
Workflow actions use visible controls, keyboard events and Canvas coordinates;
API reads independently check authoritative values. The cache stress test uses
synthetic wheel events to request exact nonadjacent windows; AP-04 uses Chromium
input dispatch and actual frame timing. AP-01 instruments Canvas text painting
and waits two animation frames, then checks populated pixels and selection.

Reference baseline: Apple M2 Max, 64 GiB RAM, macOS 26.6.2 (25G83),
Chromium 158.0.8127.18, 1440x900 viewport. OS cache is **not** flushed.
Seven browser tests passed after the fixes below. Remaining workflows and final
performance runs are still required; this is not the final acceptance report.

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

### Temporary Save Destination and Replace Preview

The browser suite exposed implicit saves into an upload's temporary path. The
backend now requires an explicit destination for temporary sources; the UI opens
Save As. Successful Save As promotes the session to a normal file, and source
kind survives intervening UI updates. `TestAlphaTemporarySourcesRequireSaveDestination`
covers uploads, stdin and SQL results, unchanged temporary bytes, and subsequent
normal save-back.

The scoped replacement test initially changed only one of two previewed cells:
preview navigation had collapsed the selection. Preview now preserves a scoped
selection. The browser test asserts both unchanged selection and unchanged data
before applying replacement, then checks both changes and undo.
