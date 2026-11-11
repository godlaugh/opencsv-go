# Next Goal: Local Alpha Acceptance

Status: completed on 2026-11-11; all AL-01 through AL-10 and AP-01 through AP-04
passed, including the required 60 Hz reference run. Stop for user feedback.
Accepted by the user on 2026-11-11.
Planned: 2026-11-11. Source baseline: `166d3c5`.

## Objective

Deliver an opencsv local Alpha that the user can try on macOS using the existing
Go core, local server and Canvas frontend. Verify the fixed workflows below,
repair defects that block them, establish reproducible performance evidence,
and stop for user feedback. Do not resume the original open-ended parity goal.

This is a release checkpoint across existing M1-M5 functionality, not a new
milestone numbering scheme or a declaration that M1-M5 are complete. Use existing
M6 safety features where needed. Original requirements omitted here remain open
in [milestones.md](milestones.md) and [product-prd.md](product-prd.md).

## Supported Scope

- One reference macOS machine and one explicitly recorded browser/version.
- CSV/TSV daily workflows with deterministic fixtures up to 10 MB for edits,
  structural mutations, SQL, profile and comparison.
- A generated approximately 100 MB UTF-8 CSV for opening and windowed reading;
  a generated million-row, 16-column UTF-8 CSV for grid scrolling.
- Direct local paths for save-back-to-original. Browser-picked uploads remain
  temporary copies; saving them requires an explicit destination.
- English and Simplified Chinese smoke coverage on the accepted workflows.
- Test only generated fixtures or copies, never mutate the user's original data.

## Acceptance Workflows

All cases start as **not rerun**. Prior narrative verification is useful context,
but is not a new passing result. Record automated assertions and real UI evidence.

| ID | Workflow | Required result |
| --- | --- | --- |
| AL-01 | Open and switch files | Open local CSV/TSV, pick/upload a fixture, switch two tabs and return to the correct document/selection. Distinguish temporary uploads from original paths. |
| AL-02 | Edit and undo | Edit a cell, enter multiline/Chinese text, paste a rectangle, fill cells, insert/delete a row and column, then undo/redo. Assert resulting values, row/column coordinates and dirty state. |
| AL-03 | Save fidelity and backup | Save/reopen changed fixtures and Save As a copy. Verify delimiter, encoding, BOM, line endings and intended quote policy; verify the pre-save backup byte-for-byte and restore it into an undoable dirty state. |
| AL-04 | Find and replace | Case/whole-cell/regex search, previous/next results, selection-scoped replacement and preview-before-replace all affect only intended cells. Undo restores them. |
| AL-05 | Filter and sort | Apply a value checklist and a nested Builder condition, compose two sort keys, save/reapply a view, reopen Builder, hand off its SQL, and clear the view. Check source-row mapping and unchanged source bytes. |
| AL-06 | SQL workbench | Query current data including unsaved edits, join a second fixture, reload query history, select/export results and recover from an invalid query. Test explicit numeric CAST/date expressions with known expected values; do not claim automatic typed-schema support. |
| AL-07 | Profile and validation | Run profile plus existing required/type/range rules, verify counts and issue locations, apply one deterministic schema-backed fix and undo it. |
| AL-08 | Compare and merge | Compare two fixtures with key-column alignment, navigate changes, merge in both directions and verify the intended target values. |
| AL-09 | Data safety | Read-only blocks mutations and saves. Dirty close warns. External changes cannot be silently overwritten. Restore a recovery draft after restarting the local app/server; unchanged documents reopen normally. |
| AL-10 | Clipboard and commands | Real focused-browser copy/paste round-trip with a local fixture, command-palette execution and shortcut invocation. Smoke both locales, checking focus and unexpected console errors. A generated copy-preview string alone does not prove system clipboard success. |

The format fixture matrix for AL-03 covers UTF-8, UTF-8 BOM, UTF-16 LE/BE,
Shift-JIS, GBK and Windows-1252; comma/tab delimiters; LF/CRLF/CR endings;
embedded delimiters/newlines, escaped quotes and ragged rows. Use representative
combinations rather than a Cartesian product. Assert preserved format properties
and reparsed data, not byte identity after intentional edits.

## Performance Gates

These gates apply only to the stated fixtures and reference environment. Record
machine, OS, browser, commit, file bytes/shape and cache conditions with results.

| ID | Gate | Measurement |
| --- | --- | --- |
| AP-01 | Approximately 100 MB reaches an interactive first grid screen in under 2 seconds in each of three fresh-document runs | Time from the UI open action to actual populated, usable grid pixels. Include API/indexing waits; distinguish this from the Go preview-only benchmark. Report the first run separately; do not claim a cold OS cache unless actually controlled. |
| AP-02 | Full 100 MB row index under 2 seconds; indexed far-row window under 100 ms | Run the existing benchmark three times, retain JSON and verify the returned row content. |
| AP-03 | Million-row scrolling has bounded UI retention | Bound the clean row cache to at most 4,096 rows, excluding separate authoritative edit state. Traverse at least 100 nonadjacent windows and verify revisited row values/selection mapping. Separately use a fixture up to 10 MB with more than 4,096 rows to verify edits survive eviction. Record process memory before/after and cached-row counts. This is not the full M6 memory-budget certification. |
| AP-04 | Million-row narrow-grid steady scrolling remains responsive | On a 60 Hz reference configuration, record three 10-second runs after initial load: P95 frame interval at most 33.4 ms and no application-attributable main-thread task over 100 ms. Record frame timing and a trace, not just screenshots. This Alpha tolerance does not certify the PRD's full 60 FPS target. |

Do not lower a failing gate after observing the result. Fix an in-scope defect
or report the failure and the architectural change it would require. Distinguish
machine noise with repeat measurements and traces, not assumptions.

## Execution Order

1. **Baseline and harness.** Restore test dependencies, run `make test`, inventory
   fixtures and establish repeatable behavioral/UI checks for AL-01 through AL-10.
   Measure AP-01 through AP-04 before optimization. Record current failures.
2. **Data-safety fixes.** Fix crashes, incorrect mutations, lost edits, fidelity
   errors and recovery/overwrite problems in the accepted workflows first. Add
   regression tests that fail on the defect, not only source-string checks.
3. **Bounded performance fixes.** Address clean-row cache eviction, stale window
   requests, frame-coalesced drawing and unnecessary inspector/command updates.
   If AP-01 fails, investigate the synchronous index path and only then add the
   required preview-first/background-index behavior with progress/cancellation.
4. **Acceptance and handoff.** Rerun all gates, document outstanding non-Alpha
   requirements, prepare a local launch command and concise user trial steps,
   then stop. Do not automatically begin another milestone.

Each step produces a small, reviewed diff and a focused git commit. Do not turn
each missing command alias, translation or optional widget into an independent
feature project unless it blocks an acceptance case.

## Explicitly Deferred

- MyGo or any replacement UI framework, native desktop shell, installers,
  signing/updating, OS protocol registration and full CLI wait/window semantics.
- General operation-log/chunk-based undo, virtualized structural mutation,
  1 GB editing/query guarantees and full memory-budget/cross-platform certification.
- Replacing SQLite, virtual-table integration or a general dirty-overlay
  streaming rewrite. Correctness failures in AL-06 still block this Alpha.
- New column-pinning functionality, typed SQL schema overrides, saved SQL snippets
  and richer type-confidence/sample-explanation UI. These remain open in M3-M5.
- Advanced workbook preservation, additional formats, full CSVLint/SQL dialect
  compatibility, localization beyond the scoped workflows, and cosmetic redesign.
- Plugins, user scripts/WASM, AI integration and other M7 work.

Large-file edit risks must be disclosed in the handoff. If an accepted action can
silently damage data, disclosure alone is not sufficient: fix it or block that
unsupported action clearly. Do not claim full M1-M5 completion to avoid a deferred
requirement, and do not expand this goal to implement the whole deferred list.

## Completion and Evidence

- AL-01 through AL-10 and AP-01 through AP-04 pass on the recorded environment.
- `make test`, the added repeatable behavioral/UI suite, and `git diff --check`
  pass on the final commit. Register the UI-suite command in the Makefile/docs.
- No unresolved data-loss/corruption, crash or core-workflow-blocking defect in
  the accepted scope. Other defects are listed with reproduction and impact.
- Commit `docs/alpha-verification.md` with per-ID pass/fail evidence, exact test
  commands, fixture generation/expected outputs, performance results, limitations
  and trial steps. Keep large generated CSVs and private data out of git.
- Evidence must separate API assertions, UI actions, actual clipboard checks,
  screenshots and performance traces. Source-string checks alone are not E2E.
- A launch command plus a tested localhost URL is documented. Shut down owned
  validation servers after testing unless the user explicitly requests a live
  preview; do not present a stopped server as an active link.
- Report the accepted Alpha scope, remaining original milestone gaps, commits and
  how to try it. Stop for user feedback, without proceeding to M6 completion/M7.

If dependencies, browser permissions or the environment prevent required checks,
report the unverified IDs. Do not mark them passed, weaken the goal or claim
completion. Follow the goal system's own rules for pause/block status changes.

## Proposed Goal Text

```text
Deliver the bounded local Alpha defined in docs/next-goal-alpha.md, using the
existing Go core and Canvas frontend. First establish a reproducible baseline;
then fix only defects blocking AL-01 through AL-10 and AP-01 through AP-04.
Preserve user data, add behavioral regression tests, and make incremental git
commits. Do not introduce MyGo, a desktop shell, a new SQL engine, or M7 features.
Do not claim full M1-M5 completion; keep deferred requirements open under the
original M0-M7 milestones. Complete only when all required checks pass and
docs/alpha-verification.md records reproducible evidence and user trial steps.
Then notify the user and stop for feedback; do not continue to another milestone.
```

Execution evidence is tracked in [alpha-verification.md](alpha-verification.md).
