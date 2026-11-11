# Next Goal: Progressive Large-File Reading

Status: completed and verified 2026-11-11; stopped for user feedback.
Accepted by the user on 2026-11-11; final tested implementation `0954430`.
Planned 2026-11-11 against `10e00a5`.
Prerequisite: the bounded [local Alpha](alpha-verification.md) is accepted.
Execution evidence is tracked in [large-file-read-verification.md](large-file-read-verification.md).
No new acceptance case is considered passed until its evidence is recorded.

Historical scope only: the user's subsequent product clarification prioritizes
large-file search/filter/sort on CSV and `.xlsx`, not browsing alone. The planned
[next workflow goal](next-goal-large-file-workflows.md) replaces the query exclusions
and product-size boundaries below for future execution; it is not yet implemented.

## Objective

Make local-path CSV/TSV files around 1 GB useful before full indexing finishes:
show a real preview, read completed portions of a growing index, report progress,
support cancellation/retry, and keep resource use bounded. Deliver this as a
read-only large-file path using the existing Go core and Canvas frontend.

This closes the background-indexing portion of M1 and a measured reading slice
of M6. It does not complete either milestone, introduce a new milestone numbering
scheme, or certify large-file editing/querying. Keep the accepted small-file
Alpha workflows intact.

## Why This Goal Next

- Alpha verified approximately 100 MB first-screen opening in 1.06-1.09 seconds
  and million-row scrolling at 60 Hz. Replacing the UI framework is not supported
  by that evidence as the next necessary step.
- The original PRD requires useful data before full indexing and a 1 GB first
  screen under 5 seconds. Neither is established by the current Alpha evidence.
- General operation-log undo and typed SQL are valuable remaining work, but
  involve different contracts. Combining them with the read-path change would
  make the next goal substantially harder to verify and finish.

Baseline code evidence at planning time, not new performance measurements:

| Area | Current implementation | Required change |
| --- | --- | --- |
| `web/src/app.js` / `openPath` | Requests `indexRows: -1` | Preview-first browser opening for the new path |
| `pkg/csvcore/document.go` / `OpenDocument` | Full-index mode performs full quote-rule detection and indexing before returning | No whole-file preprocessing on the preview critical path |
| `pkg/csvcore/index.go` / `BuildRowIndex` | Synchronous scan; no context/progress contract | Cancellable incremental indexing with safe published boundaries |
| `pkg/csvcore/window.go` / `canReadIndexedWindow` | Requires a complete index; fallback uses `os.ReadFile` | Bounded reads from published offsets, explicit pending ranges |
| `RowIndex` and browser open/session responses | Offset array is JSON-visible | Keep offsets server-side; send compact status summaries |
| `pkg/document/manager.go` | Synchronous session lifecycle and shared index slices | Define concurrent ownership and close/cancel cleanup before spawning workers |

Do not claim the present 1 GB path fails a time budget without measuring it.
The first execution checkpoint records its actual baseline and allocation/I/O
behavior, including quote scanning and response serialization.

## Scope and Safety

- Same reference macOS machine, recorded Chromium version and fixed 60 Hz
  display used for Alpha. Record changes rather than assuming the environment.
- Local regular-file paths only for the new large-file path. Browser uploads,
  stdin and workbook imports keep their existing Alpha behavior and limits.
- New large-file mode applies to local CSV/TSV files over 10,000,000 bytes, up to
  the approximately 1 GB acceptance fixture. The server owns this policy; the UI
  exposes its read-only reason. It is not an ordinary user-toggleable read-only
  flag. This is a safety boundary, not a promise to enable large edits.
- Certified large-file formats: UTF-8/UTF-8 BOM, comma/tab, LF/CRLF, standard
  double-quoted fields and doubled-quote escapes. Include quoted delimiters,
  embedded newlines, Chinese text, ragged records, header/no-header and EOF
  boundary fixtures in correctness tests.
- Large unsupported formats must fail clearly before falling back to whole-file
  materialization. Small-file CR, UTF-16 and legacy-encoding fidelity remains
  covered by Alpha. Any record-size safety cap must be explicit and must never
  silently truncate a record.
- Cap retained row-offset storage at 128 MiB per large-file session and check
  the budget before growth. Excessively dense/long-record inputs must stop with
  a clear resource-limit error, not silently allocate without bound or fall back
  to materialization. Passing the narrow fixtures does not certify every file
  shape at the same byte size.
- In large-file mode, allow preview, indexed scrolling/navigation, tab switching,
  bounded selection/copy and cancellation/retry. Disable and reject edits,
  save/Save As, format mutations and operations that would materialize the whole
  document, including sort/filter, SQL, profile and compare through this mode.
  Validate both UI and backend guards; a read-only toggle or alternate session
  entry point must not silently remove the mode's limits.
- Files up to 10 MB retain their existing editable workflow. Do not turn all
  documents read-only or replace the existing synchronous CLI/core contract as
  a shortcut to passing the new goal.
- Use generated files or copies only. Keep source bytes unchanged. Never delete
  user files while cleaning up jobs or temporary artifacts.

## Behavioral Acceptance

| ID | Requirement | Evidence required |
| --- | --- | --- |
| LF-01 | Preview is independent of full scanning | Hold the index worker with a deterministic test barrier and prove populated, selectable grid pixels appear before release. Instrument reads to exclude hidden full quote scans, decoding or serialization from the preview path. Also measure an unmodified real open. |
| LF-02 | Partial-index windows are correct and bounded | Read first/middle/published-boundary windows while indexing; verify values and source rows against an independent oracle. An unavailable range is pending, not false EOF or a full-file fallback. Verify final row count and last record with/without trailing newline, chunk-split quotes and CRLF. |
| LF-03 | Progress has an honest lifecycle | Expose generation, state, processed bytes, file bytes, indexed rows and whether the total is final. Counts are monotonic within one generation. Queued/indexing/ready/cancelled/failed/stale states cannot be confused with completed data. Unknown totals are not displayed as exact totals. |
| LF-04 | Cancel, retry and multiple tabs work | Cancel during indexing and during an outstanding window request; retain valid preview/indexed data. Retry explicitly restarts indexing with a new generation. Switch between an indexing large file and a small editable file; late open/progress/window results cannot take over another tab. Closing an indexing tab stops its job. |
| LF-05 | Source changes cannot mix file versions | Detect replacement, truncation, deletion and same-size modification with changed file identity/metadata during indexing/window reads. Invalidate stale offsets, stop the affected job and require explicit reopen/retry; never combine a new file with an old index. |
| LF-06 | Mode boundaries are enforced | Test UI and direct API attempts to mutate or invoke unsupported whole-document work in large-file mode; source hashes stay unchanged. Unsupported large formats have a clear error. English and Simplified Chinese status, cancellation and error smoke pass. |
| LF-07 | Jobs and transport stay bounded | No full offset array in open/session/progress responses; no full-index copy on every window request. One job per session/generation and bounded global concurrency. Five open/cancel/close cycles leave no owned jobs, polling timers or file handles; disconnected opens cannot leave orphan work. |
| LF-08 | Alpha is preserved | Run every AL-01 through AL-10 and AP-01 through AP-04 case unchanged in meaning and thresholds, including real clipboard, fidelity, recovery and 60 Hz frame evidence. Adapt tests only to explicit readiness states, not to waive behavior. |

Keep existing source-record coordinates: core index counts include the header
record when present; the UI's data-row count excludes it. Publish only completed
record boundaries, and distinguish a growing lower bound from a final row count.

Use deterministic throttled readers/barriers for lifecycle tests. Do not use
those controls, fake progress, mocked row values or altered animation clocks
for performance acceptance. A status response saying cancelled is insufficient:
prove that owned work and file reads actually stop.

## Performance and Resource Gates

These gates are fixed before implementation. The first-screen limits
come from the PRD; the additional index, cancellation and memory budgets below
are specific to this checkpoint, not prior measured guarantees.

| ID | Gate | Measurement |
| --- | --- | --- |
| LP-01 | 100 MB first screen < 2 s; approximately 1 GB first screen < 5 s, each in three fresh-document runs | UI open action through actual populated pixels and successful selection, including API/preview waits. Report first run separately; do not claim a cold OS cache unless controlled. |
| LP-02 | Complete 1 GB index < 15 s; completed-index far-window reads < 100 ms | Three natural runs, exact row counts, and first/middle/last 160-row windows with independently asserted values. Retain the existing 100 MB AP-02 gate as well. |
| LP-03 | Cancellation becomes terminal within 1 s | Three mid-scan cancel runs on the reference machine, plus deterministic blocked/slow-reader tests. Measure click/request to worker termination and closed owned file handles, not just to an acknowledgment. Small-file tab interaction remains usable. |
| LP-04 | Bounded transport, cache and process memory | On the narrow 1 GB fixture: clean cache <= 4,096 rows; each open/session response <= 1 MiB and each progress message <= 16 KiB, without offsets. Peak Go-server RSS <= idle + 512 MiB; active page-renderer RSS <= idle + 256 MiB, covering open, indexing and 100 nonadjacent windows. |

Use the existing generator with 5,000,000 data rows and 16 columns for the large
fixture. Assert and record its actual bytes (expected 1.0-1.25 billion bytes),
encoding and shape rather than relying on the filename. Keep the existing
100 MB and million-row fixtures for regression. Check free disk space first;
keep generated data and traces under ignored `.cache/`.

For memory, launch a dedicated server/browser context, measure loaded-empty-app
idle before the open, sample RSS at intervals no greater than 100 ms, and report
the sample interval, process IDs, peaks, Go heap and JS heap. Do not force GC to
make the primary peak gate pass; optional post-close GC diagnostics are separate.
Apply the budgets to one large session plus one small tab, and record the
five-cycle lifecycle check separately. This is not full M6 memory certification.

Do not lower a gate after seeing a failure. Repair an in-scope defect or report
the blocker and evidence. An architectural expansion needs a new user decision.

## Implementation Checkpoints

These are four execution checkpoints within one goal, not replacements for M0-M7.
Each ends with focused tests and a small commit.

1. **Baseline and incremental core.** Capture current 100 MB/1 GB behavior. Define
   the index/status/window contracts and byte/row semantics. Add failing core
   tests, then implement context-aware incremental indexing and safe partial
   window reads while preserving the synchronous wrapper used by existing callers.
2. **Session lifecycle and API.** Attach jobs to session generations, not to the
   short-lived preview request. Add cancellation, retry, close, source-version
   checks, bounded scheduling and compact response DTOs. Use local ownership
   boundaries rather than a repository-wide job framework. Verify with API tests
   and `go test -race` for changed core/session/server packages.
3. **Browser integration.** Wire preview, provisional row counts, published-range
   navigation, progress/cancel/retry, per-tab ownership and mode capabilities into
   the existing UI. Preserve active selection where valid and handle unavailable
   targets explicitly. Add deterministic Playwright lifecycle and en/zh-cn checks.
4. **Acceptance and handoff.** Run LF/LP cases and the full Alpha suite. Record
   evidence in `docs/large-file-read-verification.md`, add a concise large-file
   trial guide, update milestone scope accurately, and stop for user feedback.

Register repeatable commands such as `make test-large-read` and
`make test-large-read-perf`; do not replace the Alpha targets. New test-only
observability must be read-only and must not alter production scheduling or data.
Snapshots of mutable index state must be race-safe without repeatedly copying
the entire index. Keep CLI output and small-file fidelity compatibility explicit.

## Deferred

- Large-file edits, save/undo journals, structural mutation and general durable
  recovery. The next editing goal can build on this read path; it is not started
  automatically by finishing this one.
- Large-file SQL/profile/sort/filter/compare or a replacement SQL engine.
- Typed SQL schemas, saved snippets, column pinning and broader type-explanation UI.
- Arbitrary giant records, unsupported large encodings/quote dialects, XLSX
  preservation and browser-upload performance guarantees.
- MyGo, other frontend replacements, desktop shells, installers, signing,
  OS registration, cross-platform certification and all M7 work.

## Completion

- LF-01 through LF-08 and LP-01 through LP-04 pass on the recorded environment.
- `make test`, changed-package race tests, new behavioral/performance commands,
  the complete Alpha suite and `git diff --check` pass on the final implementation.
- The committed report includes per-ID evidence, baseline versus final metrics,
  exact commands/commits, fixtures, peak memory, trace locations and limitations.
  Preserve failures and corrective evidence rather than reporting only green runs.
- No known corruption, stale-file mixing, crash or core workflow blocker remains
  in scope. The tested local launch command and trial steps are documented.
- Shut down owned verification servers. Report remaining original milestone
  gaps, then stop for user feedback; do not automatically start another goal.

## Accepted Goal Text

```text
按 /Users/hoo/AIStudio/opencsv/docs/next-goal-large-file-read.md
完成 1 GB 渐进式只读打开：先显示真实预览，后台增量索引，支持安全窗口读取、
进度、取消/重试、多标签隔离及明确的资源边界。
通过 LF-01～LF-08、LP-01～LP-04，并保持全部 Alpha 验收门槛，渐进测试并提交。
不引入 MyGo，不扩展到大文件编辑/SQL、桌面壳或 M7。
完成验收报告和体验指引后停止，等待用户反馈。
```
