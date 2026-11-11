# Local Alpha Verification

Status: **accepted within the bounded local Alpha scope**. Updated 2026-11-11.
Scope: [next-goal-alpha.md](next-goal-alpha.md).

AL-01 through AL-10 and AP-01 through AP-04 pass: all 14 acceptance IDs.
After the user switched the display to 60 Hz, AP-04 passed with a measured
16.7 ms median frame interval. All 25 browser/performance tests pass together.
This completes the Alpha checkpoint, not the full original M1-M5 milestones.

User instructions: [Local Alpha Trial](alpha-trial.md). Implementation stops at
this bounded handoff; no MyGo, desktop shell, full M6 or M7 work is included.

## Baseline

- Product baseline: `166d3c5`; accepted plan: `fed959b`.
- `make test`: passed on 2026-11-11 after restoring missing Go dependencies.
- Go: `go1.24.5 darwin/arm64`; Node: `v22.21.0`.
- Prior milestone notes are not counted as fresh Alpha acceptance.

## Acceptance Ledger

| ID | Status | Evidence |
| --- | --- | --- |
| AL-01 | Passed | CSV/TSV, upload destination dialog, tab selection, delayed-window regression; 1440/1024/390px canvas and toolbar checks |
| AL-02 | Passed | Browser Chinese multiline edit, clipboard rectangle, fill, row/column insert/delete, undo/redo with API value assertions |
| AL-03 | Passed | Nine-combination API matrix plus browser save/reopen, exact backup, restore/undo and Save As |
| AL-04 | Passed | Browser case/whole/regex, next/previous, unchanged preview and selection-scoped replace/undo |
| AL-05 | Passed | Value checklist, two-level parentheses, two sort keys, saved/reapplied filter and sort, Builder replay, SQL results, unchanged file bytes |
| AL-06 | Passed | Browser unsaved score, second-file join, numeric CAST/date, selected result/export, invalid query recovery and reloaded history |
| AL-07 | Passed | Four expected schema issues (required, type, two range checks), exact coordinates, clamp to 100 and undo |
| AL-08 | Passed | Key alignment across reordered records, next/previous changes, both merge directions, exact target file contents |
| AL-09 | Passed | Read-only UI/API, dirty-close dialog, overwrite rejection, server restart recovery, delayed cross-tab export, 9.3 MB draft, legacy migration |
| AL-10 | Passed | Headed Chromium: native copy, `pbpaste` equality, native paste/undo, palette and focus in en/zh-cn |
| AP-01 | Passed | First 1063.4 ms; subsequent 1087.1/1077.7 ms; fresh contexts, populated pixels and usable selection |
| AP-02 | Passed | 112,857,510 bytes; index 398.803/400.401/403.252 ms; window 0.163/0.126/0.136 ms; first/last values asserted |
| AP-03 | Passed | Baseline 16,159 rows; final cap 4,096 after 100 windows; revisited source mapping and edits survive eviction |
| AP-04 | Passed | Actual 60 Hz: P50 16.7 ms; P95 17.6/17.6/17.7 ms; three 10-second traces, no main-thread task over 100 ms |

## Final Run

Performance-tested product and harness:
`e63162c6162d3a0e4f72890be368bf95f9a89516`, clean worktree, 60 Hz.
The following completion commit changes documentation only. Measurement time:
2026-11-11 11:31-11:33 Asia/Shanghai.

- `make test`: passed, including the format and temporary-source matrices.
- `ALPHA_RUN=final-60hz npx playwright test`: **25 passed**, zero failed,
  skipped or flaky; includes all 16 workflow tests and all 9 performance tests.
- `ALPHA_RUN=60hz-completion npx playwright test --project=performance --grep AP-04`:
  three passed before the complete suite was rerun.
- `git diff --check`: passed.
- `make serve`: actual headed-browser smoke at `http://127.0.0.1:43255/` passed
  with a generated 1,000-row CSV, populated Canvas and no page errors.
- All owned browser/server validation processes were stopped. The URL above is
  a tested launch destination, not a currently running preview.

The documentation-only completion commit is checked with `make test`,
`ALPHA_RUN=release-check npx playwright test` and `git diff --check`.
Its separately retained `release-check-*` artifacts record that final commit
without overwriting the measured run above.

### Earlier Runs and Test Synchronization

The earlier `ALPHA_RUN=final npx playwright test` at `c05a2de` had 22 passes and
three AP-04 reference-cadence failures at 120 Hz. Those results were explicitly
not counted as AP-04 acceptance and remain available as historical evidence.

A later `ALPHA_RUN=handoff make test-ui` exposed one flaky AL-10 assertion:
closing the command palette precedes completion of its asynchronous read-only
request. The trace records a successful HTTP 200 response, while the immediate
state assertion could run too early. The test now polls the same expected state
instead of assuming palette closure means command completion. Both locales then
passed five repetitions each (`ALPHA_RUN=clipboard-repeat`, `--repeat-each=5`),
followed by the complete 16-test `handoff-final` pass. No product behavior or
acceptance threshold changed.

The first complete 60 Hz rerun (`accepted-60hz`) then exposed an AL-09 test
synchronization error: it requested `/api/window?id=` immediately after clicking
Restore, before the new document was ready. The trace shows the empty-ID 400 and
a successful recovery upload. `e63162c` waits for the existing recovery-completed
state before checking row data, matching the other recovery tests. Five repeated
runs passed (`recovery-60hz-repeat`), followed by the complete 25-test pass above.
This was a test-only change; product behavior and acceptance gates were unchanged.

### Performance Evidence

| Measurement | Baseline (120 Hz) | Final (60 Hz) |
| --- | --- | --- |
| AP-01 first run, ms | 1070.5 | 1063.4 |
| AP-01 runs 2/3, ms | 1046.5 / 1047.5 | 1087.1 / 1077.7 |
| AP-02 index, ms | 401.038 / 395.663 / 396.233 | 398.803 / 400.401 / 403.252 |
| AP-02 far window, ms | 0.147 / 0.197 / 0.139 | 0.163 / 0.126 / 0.136 |
| AP-03 maximum cached rows | 16,159 | 4,096 |
| AP-03 edited fixture cache | 6,400 | 4,096; edited value survives |

The first-screen timings include the UI open action, API/index waits, actual
grid text paint and two animation frames. This is not the CLI preview timing.
Both versions were already below the AP-01/AP-02 limits; these measurements do
not establish a major opening-speed improvement. The demonstrated performance
fix is bounded retention and correct asynchronous request ownership. Display
refresh changed between baseline and final runs; do not infer a speedup from
small first-screen differences across these environments.

AP-03 uses a 211,774,597-byte, 1,000,000-data-row, 16-column UTF-8/LF CSV.
After 100 nonadjacent windows, JS heap changed from 8,185,400 to 9,062,504 bytes.
Renderer RSS (KiB), matched by PID: 62,624 to 62,624; 191,616 to 238,448;
115,248 to 115,264. GC was not forced; process RSS still grows, and this is **not**
a full memory-budget or leak certification. The separate 12,000-row, 2-column
edit fixture is 181,792 bytes. Its changed value and dirty state survive eviction.

| AP-04 accepted 60 Hz run | P50, ms | P95, ms | Frames | Tasks over 100 ms |
| --- | --- | --- | --- | --- |
| 1 | 16.7 | 17.6 | 601 | 0 |
| 2 | 16.7 | 17.6 | 600 | 0 |
| 3 | 16.7 | 17.7 | 601 | 0 |

Each run covers 10 seconds of steady scrolling after load. All three meet the
unchanged 33.4 ms P95 and 100 ms long-task limits. The retained traces were also
parsed: no complete event on `CrRendererMain` exceeded 100 ms; the longest
recorded main-thread events were 7.687/6.842/7.096 ms. No timer emulation or
threshold relaxation was used. This does not certify the PRD's full 60 FPS target.

| Earlier 120 Hz supplemental run | P50, ms | P95, ms | Frames | Tasks over 100 ms |
| --- | --- | --- | --- | --- |
| 1 | 8.3 | 9.3 | 1203 | 0 |
| 2 | 8.3 | 9.7 | 1200 | 0 |
| 3 | 8.3 | 9.7 | 1201 | 0 |

These earlier 120 Hz observations remain supplemental, **not AP-04 passes**.
The accepted results are the actual 60 Hz runs above.

### Retained Artifacts

Generated data and large evidence remain ignored under `.cache/alpha/`:

- `final-60hz-ui-results.json` and `final-60hz-ui-results/`: all 25 passing tests,
  console-error attachments, upload/locale/viewport/first-screen screenshots.
- `final-60hz-AP-*.json` and `final-60hz-AP-04-{1,2,3}-trace.json`: authoritative
  accepted metrics and traces, exact commit, clean-tree status and environment.
- `release-check-ui-results.json` and `release-check-AP-*.json`: verification on
  the documentation-only completion commit, with matching trace files.
- `60hz-completion-*`: first three passing AP-04 runs on the 60 Hz display.
- `accepted-60hz-ui-results/`: the retained AL-09 synchronization failure trace;
  `recovery-60hz-repeat-ui-results.json`: five passing repetitions after the fix.
- `final-ui-results.json`: per-test results and console-error attachments.
- `final-ui-results/`: upload, locale, viewport and first-screen screenshots;
  AP-04 failure screenshots. Workflow traces are retained on failure only.
- `handoff-ui-results/`: retained AL-10 timing failure trace;
  `clipboard-repeat-ui-results.json` and `handoff-final-ui-results.json`: the
  successful repeat and complete workflow reruns after test synchronization.
- `final-AP-01-{1,2,3}.json`, `final-AP-02.json`, `final-AP-03-{cache,edits}.json`:
  timing/cache/memory evidence, exact commit, clean-tree status and environment.
- `final-AP-04-{1,2,3}.json` and matching `-trace.json`: raw frame intervals and
  Chromium tracing streams, suitable for local trace inspection.
- `launch-smoke.json`, `launch-preview.png`, `trial.csv`: standard launch smoke.
- `baseline-AP-*.json`, `candidate-AP-*.json` and `final-AP-*.json`: earlier
  120 Hz measurements, preserved for comparison and failure history.

## Known Baseline Risks

- The baseline frontend's window-row map had no eviction; fixed in this goal.
- Wheel events synchronously redraw and update surrounding panels.
- Opening requests synchronous full indexing; measure before changing it.

These baseline findings guided the bounded fixes. The measured opening and
scrolling gates pass without a new indexing or drawing architecture. They are
not general guarantees for larger files or other environments. Generated
fixtures and browser artifacts stay under ignored `.cache/`, not in git.

## Repeatable Browser Suite

```sh
npm ci
npx playwright install chromium
make test
ALPHA_RUN=workflows make test-ui
ALPHA_RUN=performance make test-perf
```

To rerun only AP-04, use a fixed 60 Hz reference display, keep the browser
foreground and avoid interacting with it during the run:

```sh
ALPHA_RUN=60hz npx playwright test --project=performance --grep AP-04
```

All three reference checks and performance limits must pass. `make test-perf`
exits nonzero at 120 Hz; that is intentional, not an ignored failure.
Use a distinct `ALPHA_RUN` label to preserve earlier artifacts.

Fixture generation is deterministic and invoked by the test suite:

```sh
.cache/alpha/opencsv generate -rows 720000 -cols 12 .cache/alpha/100mb.csv
.cache/alpha/opencsv generate -rows 1000000 -cols 16 .cache/alpha/million.csv
.cache/alpha/opencsv bench -rows 720000 -cols 12 -window-start 700000 -window-rows 120 -out .cache/alpha/100mb.csv
```

The indexed window contains IDs 700000 through 700119; its first segment value
is `segment_3`. Workflow fixtures and expected arrays live in
`tests/ui/workflows.spec.mjs`; the nine-format matrix is in
`pkg/appserver/alpha_test.go`. These tests use generated files only, never the
user's original data. They do mutate the system clipboard with fixture text.

The suite builds the Go binary, starts a loopback-only server on an unused port,
uses generated fixtures, and stops its owned server/browser on completion.
Tests are sequential. Chromium is headed; clipboard tests use the real macOS
clipboard and leave generated fixture text there. Do not use the clipboard during
those tests. Browser traces/screenshots and JSON results are under `.cache/alpha/`.
The server-restart tests retain browser storage on the same origin.

The test route appends a read-only state getter to the served module for cache,
selection and source-row assertions. It does not change application functions.
Workflow actions use visible controls, keyboard events and Canvas coordinates;
API reads independently check authoritative values. The cache stress test uses
synthetic wheel events to request exact nonadjacent windows; AP-04 uses Chromium
input dispatch and actual frame timing. AP-01 instruments Canvas text painting
and waits two animation frames, then checks populated pixels and selection.

Reference environment: Apple M2 Max, 64 GiB RAM, macOS 26.6.2 (25G83),
Chromium 158.0.8127.18, 1440x900 viewport, fixed 60 Hz for final acceptance
(120 Hz for the original baseline). OS cache is **not** flushed.
All ten workflow IDs passed in sixteen browser tests after the fixes below,
including delayed-window, delayed recovery, large draft, migration and viewport
regressions. Narrow-screen checks establish layout only, not mobile/touch support.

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

### Filter Handoff and Reachable Controls

The original 1440px toolbar placed actions outside the workspace beneath the
inspector. Wrapping the existing action row makes saved-sort controls reachable.
The nested filter produced three rows in the grid but only one in SQL because
SQLite imports CSV columns as TEXT. Builder numeric comparisons now emit
explicit `CAST(... AS REAL)` in the SQL handoff; the grid filter and stored
Builder representation retain their existing semantics. This is not automatic
typed-schema support.

Additional 1024px and 390px checks exposed toolbar clipping and overlapping
status text. The existing toolbar now wraps at narrow widths, the checkbox keeps
its native size, and status items scroll horizontally without compressing into
one another. Screenshots were inspected at all three viewport sizes.

### Bounded Cache and Request Ownership

Baseline AP-03 retained 16,159 rows. The browser now evicts old row data and its
source-row mappings beyond 4,096 entries, protecting the current window and
selected inspector row. Authoritative edits remain on the server. Cache resets
abort obsolete requests, and responses must still match the document, generation
and controller that issued them. A delayed response previously left a newly
opened document's far window blank; the added browser test failed before this
fix and passed afterward. Late edit acknowledgments cannot mutate another tab's
display state.

### Recovery Ownership and Capacity

A delayed draft export was dropped if the user switched to a clean tab before
the response arrived. Recovery now queues snapshots with the originating document
identity, filename and columns, including edits acknowledged after a tab switch.
Closing/discarding or saving a document invalidates its outstanding draft work.

The old localStorage path silently skipped drafts above one million characters.
Drafts now use native IndexedDB, bounded to five drafts of at most 10,000,000 UTF-8
bytes each. Storage errors and oversized exports show a save-before-closing
message. Legacy drafts migrate before their localStorage copy is removed. The
browser suite restores a 9,338,902-byte source after a real server restart and
asserts the changed first row, unchanged last row and unchanged original bytes.
Recovery remains a debounced safety aid, not synchronous crash-proof saving or
the full M6 recovery design. Use the same browser profile and exact origin.

## Limits and Remaining Work

- All 14 scoped acceptance IDs pass. No data-loss/corruption, crash or
  core-workflow-blocking defect remains observed in the tested small-file paths;
  this is not proof for every possible CSV, browser or operation sequence.
- Edit/SQL/profile/compare acceptance is limited to generated CSV/TSV fixtures
  up to 10 MB. The 100 MB and million-row fixtures certify reading/scrolling only.
  Large edits, structure changes and queries can still materialize full data or
  undo snapshots. Use copies, and do not treat this as a 1 GB editing guarantee.
- Recovery stores the latest five UTF-8 CSV snapshots, each at most 10 MB, in
  browser IndexedDB. It is debounced after acknowledged edits and can lose the
  most recent unpersisted change on abrupt termination. Clearing browser data,
  changing host/port/profile or opening an incognito profile loses access to it.
  Restored snapshots require Save As and do not overwrite the original file.
- CSV CR-only correctness is covered, but its materialized-reader fallback has
  no large-file performance claim. Workbook preservation and broader format /
  CSVLint / SQL dialect compatibility remain outside scope.
- SQL numeric/date examples use explicit expressions. Automatic typed schemas,
  schema overrides and saved snippets remain open. Builder-to-SQL coverage is the
  tested nested numeric/list workflow, not all possible dialect expressions.
- Desktop dialogs, packaging, signing/updating, cross-platform guarantees,
  operation-log undo, column pinning and full M6 memory/recovery hardening remain
  under the original M1-M6 milestones. M7 is not started. No MyGo was added.
- Only en/zh-cn scoped command/clipboard smoke is certified. No other browser,
  mobile editing or complete localization certification is implied.

## Incremental Commits

| Commit | Result |
| --- | --- |
| `de8133a` | CR parsing/indexing and multiline save fidelity, format matrix |
| `d6754de` | Browser harness, explicit temporary Save As, scoped replace preview |
| `38dcd65` | 4,096-row cache, request ownership, filter SQL handoff |
| `2761c80` | Per-document recovery queue, bounded IndexedDB, migration/restart tests |
| `c05a2de` | Narrow-viewport checks/fixes and versioned final evidence |
| `7510f18` | Acceptance report, Chinese trial guide and README entry |
| `7428532` | Synchronize the asynchronous palette command assertion |
| `e63162c` | Wait for recovery completion before verifying restored rows |

The documentation-only completion commit records the final 60 Hz acceptance.
Stop for user feedback; no automatic next milestone is authorized.
