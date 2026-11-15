# Browser Testing Without Desktop Interference

Ordinary browser tests default to headless Chromium. They do not open a visible
window or grant clipboard permissions. Run them with `make test-ui`. AL-02 and
the two AL-10 system clipboard cases are explicitly skipped in this mode; this
is a partial regression run, not complete Alpha acceptance. Go tests remain
available through `make test`.

Performance acceptance fails before launching a browser unless desktop mode is
explicitly enabled. Do not substitute headless frame timing or an emulated
clipboard for the existing acceptance gates. `--headed` alone is rejected by
global setup. The default applies to this repository's test runner, not arbitrary
external browser scripts.

## Authorized Desktop Runs

The user requested on 2026-11-11 that tests not take over their working screen.
Do not enable desktop mode while the user is working without fresh agreement.

Yomado is installed and running. Its virtual displays share the login session's
focus, pointer, keyboard and system clipboard; they are not input isolation.
See the [upstream explanation](https://github.com/chekusu/yomado#share-the-mouse-and-keyboard).
The first authorized attempt created a dedicated OpenCSV screen and closed it
after native browser observation timed out. The user-authorized retry passed
native screenshot/input checks and measured 16.7 ms median frame intervals.
No personal app windows were moved. A saved screen name or a prior preflight
does not authorize reuse without checking the current desktop and ownership.
The subsequent formal run passed all 38 cases; the task screen was then closed
and the original physical main-display layout was verified unchanged.

Before enabling desktop tests:

1. Obtain an agreed desktop-testing interval if focus or clipboard can change.
2. Prepare a task-owned Yomado screen and verify display-aware capture and input
   without changing the physical main display or moving personal app windows.
3. Verify that the test browser launches on that screen, including new windows
   after a worker restart. Merely naming the screen in an environment variable
   does not position a browser or prove that input is isolated.
4. Verify actual 60 Hz frame cadence for performance acceptance. Preserve the
   original thresholds, distinguish virtual-display evidence from prior physical
   display evidence, and stop on wrong-window input or unexpected layout changes.

Only after those checks, the runner opt-in is `OPENCSV_TEST_MODE=desktop` with
`OPENCSV_TEST_DISPLAY` set to the verified work screen's name and
`OPENCSV_TEST_DISPLAY_BOUNDS` set to the actual `[x,y,width,height]` JSON array.
The display must fit the 1440x900 viewport plus native chrome (at least 1520x1040).
The browser launch position is inside those bounds; each page fixture checks and
records its actual window bounds before any test interaction and after the test.
A misplaced or minimized window fails rather than being silently moved.
These are safety declarations, not a Yomado management API or proof of native
capture. Until verified, continue core/API/headless work and leave desktop-only
acceptance pending.

The `desktop-preflight` project opens an empty app on the declared work screen
without clipboard permission or test input. Readiness means initialized app
modules and the current welcome screen, with the unused grid hidden; it does not
wait for a data grid before a file has been opened. The shared readiness helper
has a headless regression for opening/dismissing the file dialog. This diagnostic
does not release native preflight or establish real display/input access.
The project waits up to three minutes for
native CUA screenshot/input verification, then measures 120 real animation-frame
intervals without changing the clock. Its release file is removed at startup and
must be written only after a fresh native target screenshot and reversible input
have actually succeeded. An expired preflight is a failure, not permission to
continue on another window. Keep the native app binding ready before starting a
new timed preflight; a first-time browser binding can be slow. This is not an
LP/AP acceptance case and does not replace AP-04.

The policy can be checked without opening any browser:

```sh
node --test tests/ui/desktop-policy.test.mjs
```

## Scrolling During Query Work

`query-scroll` observes a natural C10 three-key sort and an X1 three-key sort
started while worksheet preparation is still running. Each observation covers
ten real seconds, with CDP wheel input, a switch to a small editable tab and
back, and independent selected-cell checks. Status observations bracket the
whole interval and verify one running, progressing query identity. No worker,
source read or clock is held, and interception is removed before opening.

Background script diagnostics use one trial per workload and no clipboard:

```sh
OPENCSV_TEST_MODE=background OPENCSV_QUERY_SCROLL_MODE=diagnostic ALPHA_RUN=query-scroll-diagnostic GOGC=400 make test-query-scroll
```

These records always have `acceptance: false`, even if headless frame intervals
look like 60 Hz. For formal LQP-06 scrolling, first complete the fresh-consent,
native-capture/input and real-cadence preflight above, then obtain the separately
agreed testing interval. Only then select `OPENCSV_QUERY_SCROLL_MODE=acceptance`
alongside the authorized desktop environment and a unique `ALPHA_RUN`. That mode
runs three fresh trials for each workload, requires a clean candidate, checks
the real 60 Hz median and P95 <=33.4 ms, and conservatively fails every page
main-thread task >100 ms. Raw frame timestamps, long-task attribution, CDP
traces, query progress, interactions, source hashes and cleanup are retained.
No system clipboard permission is granted by this project. This is the query-load
part of LQP-06, not AP-04 or the already separate worker-cancellation gate.

The 2026-11-15 three-minute preflight verified physical 60 Hz and a native Yomado
panel screenshot, but did not verify a virtual task display or browser input.
The final panel window state was inconsistent between native calls. No virtual
screen was created and no browser/clipboard acceptance ran. That permission has
expired; do not reuse it for a formal run or further desktop actions.

A separately authorized attempt at 15:23:41-15:26:30 Asia/Shanghai on the same
date again leaves the physical layout unchanged. The Yomado Add control returns
an AXPress timeout, but its subsequent native screenshot shows the menu open
while the window accessibility tree omits it. A coordinate action then dismisses
that menu; the final screenshot verifies dismissal. **Inspect both the actual
screenshot and tree before retrying a timed-out action**; unchanged tree text
alone does not mean the action failed. Do not assume the normal window-to-pixel
mapping still applies when a popup extends the composite screenshot.
No virtual screen is created, no window is moved, and no headed test browser or
clipboard operation runs. The panel remains open and the authorization ends.
Any further desktop attempt needs a fresh agreed interval; no screen/profile
ownership or native browser access has been established by this menu interaction.

The later 15:31:31 attempt finds the prior OpenCSV profile already active and
verifies actual browser captures plus a reversible dialog action on that screen.
Its supervisor stops the runner before release and frame measurement, so it is
an interrupted attempt, not a qualified preflight. Browser/server cleanup is
verified and the empty task display remains running. See the
[native evidence record](large-file-workflows-verification.md#native-browser-capture-and-input-on-the-task-screen).
Fresh timing consent and a complete real-cadence preflight are still required.

That historical requirement is subsequently satisfied by
`native-preflight-20261115-continuous` on clean `4e59485`: one passing run, fresh
native screenshots and reversible AXPress dialog input, then 120 actual frames
with P50 16.7 ms and P95 17.6 ms. Native and CDP bounds agree inside the task
screen; the browser/server exit and release removal are verified. The user has
now granted **ongoing task-work-screen use**, so there is no repeated three-minute
permission deadline. Recheck actual display/window/lock conditions, stop if they
change unsafely or the user revokes permission, and keep personal windows alone.
Formal tests and system clipboard access are not implied by this scoped preflight
pass. The user subsequently explicitly approves all 33 cases and clipboard use.
Clean `808e880` passes all 33 in four serial stages, with no retries/skips; the
independent audit verifies all 32 page cases' before/after work-screen bounds,
empty consoles, original metrics, sources and owned cleanup. AP-02 is the CLI case.
See the [final acceptance report](large-file-workflows-acceptance.md#formal-desktop-and-delivery).
Older interrupted runs stay unchanged. This goal now stops for user feedback;
no further desktop actions are queued and a future run must recheck its consent
and environment rather than treating this historical record as permission.

## Large-File Clipboard Bridge

The `native-clipboard` project checks the promise-backed large-file copy path,
which the small-file AL-02/AL-10 cases do not exercise. CSV and XLSX fixtures each
have 1000 rows with complete 12038-byte values containing Chinese text, quotes,
tabs and newlines. Filtering/sorting changes the view mapping; the grid contains
only a display prefix. The checks require the full mapped cell and CSV row, then
verify that an oversized copy leaves the prior clipboard content intact. The
XLSX fixture is padded to choose the large route, not a performance workload.

```sh
OPENCSV_TEST_MODE=background OPENCSV_NATIVE_CLIPBOARD_MODE=diagnostic ALPHA_RUN=native-copy-diagnostic GOGC=400 make test-native-clipboard
```

Diagnostic mode replaces only the page's clipboard interface and dispatches a
synthetic copy event. It has no clipboard permissions and never calls `pbpaste`.
It cannot validate or qualify the actual system clipboard. After fresh desktop
consent and successful native preflight, `OPENCSV_NATIVE_CLIPBOARD_MODE=acceptance`
with the authorized desktop environment uses the real copy shortcut and native
clipboard API, verifies the result through `pbpaste`, and leaves the clipboard
implementation untouched. Only byte counts and hashes are recorded, not unexpected
clipboard text that might still belong to the user. This mode changes the system
clipboard and needs its own agreed interval; setting an environment variable is
not consent. Run both cases in addition to the three existing Alpha clipboard
cases. Source hashes, session removal and empty owned scratch are checked in both
modes. Raw records remain scoped evidence, not automatic full LQ-06 acceptance.

## Background Measurement Calibration

`make test-large-read-telemetry` always uses headless Chromium without clipboard
permissions. It checks the measurement tools with generated 20 MB and existing
1 GB fixtures, including 100 nonadjacent windows. Its artifacts explicitly say
`acceptance: false`; it cannot satisfy LP/AP or real-display acceptance.

The production server's optional `serve -diagnostics` flag exposes read-only
`GET /api/debug/memory` counters. It is off by default, contains no document values,
and does not force garbage collection. Keep this service bound to loopback, like
ordinary local use. The sampler identifies the current page renderer using its
own trace marker, cross-checks that PID with Chromium's process inventory, and
samples actual server/renderer RSS independently of Go/JS heap queries. Missing
PIDs or RSS gaps over 100 ms fail calibration rather than silently dropping data.
On the macOS reference machine this uses a small, test-only C sampler built with
Xcode/Command Line Tools. It reads `proc_pidinfo` resident bytes every 25 ms in a
separate process, timestamps them before delivery to Node, and exits on explicit
stop or parent loss. It is not part of the application binary or a desktop shell.

Native spill measurement has a separate opt-in:
`serve -native-storage-diagnostics` adds lifetime profiling, read-only
`GET /api/debug/native-storage` and the memory endpoint. Unlike memory diagnostics,
this changes native profiling configuration and has measurement overhead. Do not
silently add it to ordinary latency runs or relabel earlier measurements.
Snapshots aggregate sort/map/search connections across the manager lifetime,
remain readable after document close, contain no result arrays and reset on a new
server. Read requests do not capture profiles, trigger GC or scan directories.

`OPENCSV_TEST_MODE=background ALPHA_RUN=native-metrics make test-native-storage-diagnostics`
checks CSV path/XLSX chooser opening, actual long-key memory recovery, every
sorted value/source coordinate, mapped tail search, cached sort reuse, close and
restart through the production CLI. The tests remain headless with no clipboard
permissions. Missing/failed/open-engine measurements are rejected. The reported
sum is only a conservative native-spill/profile logical bound: SQLite recovery,
row maps, staging, dictionaries, other caches and allocated blocks are not yet
included. This component test is not LQP-08, the full five-cycle matrix, formal
latency or display acceptance.

Formal `make test-large-read-perf` still requires the authorized desktop checks
above. It has 13 cases: six interactive first screens, three natural full-index
and window runs, three natural cancellation/descriptor runs, and one continuous
memory run. Fresh servers and explicit session cleanup prevent unfinished indexes
from contaminating later cases. These scripts being present is not a passing run.

## Large-File Lifecycle

Search options and complete result navigation have a cross-format headless matrix:

```sh
OPENCSV_TEST_MODE=background ALPHA_RUN=search-options npx playwright test --project=search-options --project=search-scope --project=large-read --project=workflows
```

The same independent locator/range oracle covers ordinary small/large CSV/XLSX,
original/current/whole-source scopes, case/whole-cell/regex/column options, Chinese
and UTF-16 highlights, beginning/middle/tail/absent results. A 20,050-row functional
fixture retains 10,025 filtered matches and crosses the 10,000/10,001 navigation
boundary in both directions. Full-column requests stay below 1 KiB without
enumerating cached rows. Small-file replacement verifies captured column and
partial-cell scopes, hidden rows and untouched neighboring columns. The fixtures
and padding are not frozen performance workloads; no system clipboard is used.

Workbook value parity and query composition have a headless regression:

```sh
OPENCSV_TEST_MODE=background ALPHA_RUN=workbook-semantics npx playwright test --project=workbook-semantics --project=saved-views --project=sort-modes
```

The semantic fixture checks both Excel epochs through ordinary small/large path
and chooser opens, complete row IDs/values, sparse/merged cells, rich strings,
date/numeric predicates, month-only/conditional formats, invariant regional
date/time IDs, numeric elapsed values, unresolved-format notices and partial/final
counts, stable date/regional-date/elapsed ordering, paged checklist replacement and failed
sheet isolation. Date Builder SQL handoff and saved-view tie isolation protect
affected small-file paths. Padding selects a route, not a performance workload;
copy capture is page-only and never accesses the system clipboard.

The same project includes eight file-level format-region cases across both epochs,
small/large routing and path/chooser opens. They check complete values, typed
search/filter/sort results, raw fallback, locale independence, same-session region
changes, worksheet retention and failed re-read preservation. Held replies check
dialog dismissal, a subsequent small-file edit/undo, and switching away/back
without stale grid values, lost dirty state or cross-tab publication. Region
dialog screenshots cover desktop/narrow widths and both
system color schemes. These remain headless functional checks, not latency gates.

Formula-cache availability and blank-versus-zero query semantics have a headless
regression through ordinary small/large XLSX path and chooser opens:

```sh
OPENCSV_TEST_MODE=background ALPHA_RUN=formula-cache npx playwright test --project=formula-cache --project=search-scope
```

The cases check partial/final source-sheet notices, complete filtered results,
cached zero/FALSE/empty strings, retry/sheet generations, stale-source handling,
English/light and Chinese/dark layouts, and page-only copy. Search-scope also
holds a source window during reveal and retains long-value match fragments.
These are functional checks, not performance or system clipboard acceptance.

Complete selected-value filters and durable replay have a headless regression:

```sh
node --test tests/ui/query-transport.test.mjs tests/ui/filter-presets.test.mjs tests/ui/large-views.test.mjs
OPENCSV_TEST_MODE=background ALPHA_RUN=query-literal npx playwright test --project=long-display --project=saved-views --project=sort-modes
```

The long-display cases check oversized UTF-8/UTF-16 conditions and wide XLSX rows,
bounded query-only block transfer, IndexedDB failure/retry and legacy migration,
concurrent writes, export/import and replay after restarting the same-origin test
server. They do not test the system clipboard or certify resource/latency gates.

`OPENCSV_TEST_MODE=background ALPHA_RUN=lifecycle make test-large-workflows-lifecycle`
runs targeted Go race checks and the headless read/filter/sort lifecycle projects.
The test-only server can hold source reads or inject ENOSPC/EACCES into real row-
data, row-offset or XLSX shared-string cache writes. Faults are single-use and
source-specific; they do not fill the volume or modify filesystem permissions.
Probes record bytes written, the
actual closed file descriptor and removal of the owned scratch directory.

The read lifecycle suite keeps valid records above 1 MiB as successful opens,
including tail search beyond the displayed cell prefix. Storage failures instead
exercise a partial offset write, readable published prefix, localized actionable
error, unchanged source, mutation guards and retry into filter/sort/search/clear.
Malformed CSV, source changes, cancellation, queued tabs and small-file editing
remain covered. Sort is disabled for a failed index, not for every read-only
large document; the filter/sort projects cover queries while indexing and after
completion. These replace obsolete LF-06 blanket query-disable expectations.
This is focused functional coverage, not the complete XLSX/query-spill failure
matrix or a formal performance/resource/desktop acceptance run.

The same project also covers UTF-16 CSV normalization and XLSX row caches through
ordinary paths and file selection. Both data/offset partial writes must preserve
the published prefix, and subsequent search/filter failures must not report final
empty results. A failed retry keeps the old generation readable; a failed sheet
switch keeps the prior worksheet and sorted view. Successful recovery verifies
filter/sort/search, page-only copy, clear or sheet switching, and unchanged source
hashes. These cases include English/light and Chinese/dark at 1440/390 pixels.
The shared-string cases fail before preview admission, retain an already open
small document, and retry the same ordinary open dialog. They also fail a backend
retry and UI sheet switch while a filtered/sorted view exists, then verify every
cell and source coordinate of that retained view with fresh backend reads. A
successful switch uses the other sheet's dictionary values and retires the old
query. The two-sheet, 40,000-shared-string fixture includes unused ZIP padding;
it is functional evidence, not a performance workload. Complete lifecycle resource
acceptance remains separate work.

The `large-sort` project also exercises native spill permission and 4 MiB quota
failures, then actual partial row-map writes (ENOSPC/EACCES). CSV uses the ordinary
path route; XLSX uses the file chooser with a compressed file below 10 MB but more
than 160 MB of uncompressed cell data. Each fixture has 20,000 rows with identical
8 KiB key prefixes. Only test-owned native directories/quotas change; the harness
does not fill the volume. Failed candidates must close their native handles and
remove their directories while fresh backend reads still return the previous
filtered/sorted view. A retry checks all complete cells/source coordinates,
current-view tail search, page-only copy, clear and source hashes. The wide-key
case also verifies automatic SQLite recovery from a real native memory error,
with recovery metadata retained on cached sort reuse. Core tests separately cover
native and recovery writers, buffered/final flush failures, cancellation, stable
multikey ordinals and refusing recovery for a sort-time disk quota error.

Run just this functional slice with:

```sh
OPENCSV_TEST_MODE=background ALPHA_RUN=native-storage npx playwright test --project=large-sort --grep 'native spill and partial'
WORKFLOW_ENGINE=native WORKFLOW_RUN=wide-recovery node tests/large-workflows/run-probe.mjs -wide-sort-recovery
```

The probe records production-runtime RSS, sampled owned scratch, complete row-ID
order and the actual recovery engine. It is not LQP acceptance: it excludes the
server, source parsing and renderer; sampled file peaks cannot prove an exact
high-water mark or account for already-unlinked engine temporary files. Browser
tests use a race-enabled server and longer waits only for this adversarial
functional workload; no formal performance threshold is changed.

## Quoted CSV Workflows

`OPENCSV_TEST_MODE=background ALPHA_RUN=quoted-csv npx playwright test --project=quoted-csv`
runs six path/file-chooser cases for single-quote/doubled escapes,
single-quote/backslash escapes and double-quote/backslash escapes. The generated
files exceed 10 MB and include UTF-8/UTF-16, CR/CRLF/LF, embedded newlines and
literal quotes/backslashes. The existing UI opens, filters, sorts, searches,
navigates to the last match, copies a row inside the test page, clears and replays
a saved view. Bounded API pages independently verify every filtered/sorted cell
and source coordinate. Source hashes, range-source release and actual canvas
pixels are checked. No system clipboard or desktop input is used; these are
functional regressions, not formal performance trials. The workflow target
includes this project alongside the existing encoding tests.

## Frozen Large-File Composition

`OPENCSV_TEST_MODE=background ALPHA_RUN=composition make test-large-workflows-composition`
runs the ordinary path/file-chooser workflow on the existing frozen C1, C10, X1
and XM fixtures. It visits every XM worksheet. Keep these fixtures and the X1/XM
independent ZIP/XML oracle reports in `.cache/large-workflows` (C1 remains at
`.cache/alpha/1gb.csv`). Missing or changed fixtures fail; this command does not
generate replacements or silently skip large workloads. Runs are serial and use
a normal production binary, not the race/test-barrier server.

The UI performs opening, a 1% filter, typed 1/2/3-key sorting, a last-result match,
previous/next navigation, bounded row copy, condition replacement, clear and
combined saved-view replay. Separate bounded API reads verify every cell and
source coordinate of each complete query result against a JavaScript oracle
that imports no application code. Clearing is checked at the beginning, middle
and end of original source order; this is not a full-source output scan.
Source hashes are checked before/after. File-chooser transport rejects whole-file
`Blob.arrayBuffer`, checks every finished block's actual request-body size without
buffering it, and rejects the legacy multipart route or duplicate block paths.

Each case emits `composition.json`, tail-selection screenshots and the ordinary
Playwright result under `.cache/alpha/<ALPHA_RUN>-ui-results*`. Reports include
implementation/binary/harness identities, source and result digests, individual
diagnostic timings, transport counts and empty owned scratch after closing.
The source hash warms filesystem caching, and the read-only UI hook uses request
interception that can add transport overhead. Step timings also include full
result verification. Timings are not LQP acceptance, and
there is no RSS sampler or 60 Hz measurement. Clipboard data stays inside the
test page; no OS clipboard permission or visible browser is used. Existing
legacy system-clipboard and real-display gates are separate: the later authorized
`808e880` run supplies that evidence, not this headless composition project.

## Repeated Query Lifecycles

`OPENCSV_TEST_MODE=background ALPHA_RUN=workflow-cycles make test-large-workflows-cycles`
runs five complete query lifecycles in the same server, then restarts it and
executes the same workflow once more. Select a bounded slice with
`WORKFLOW_CYCLE_ARGS="--grep 'X1 Data chooser:'"`. Cases cover C1, C10, X1,
each XM sheet and XS through ordinary paths and browser selection, using the
existing frozen fixtures and independent value/source oracles; missing fixtures
fail. XS retains its 250,000 x 24 sheet and two-million-entry shared-string table,
with prefix/tail 1% predicates, typed date/text/number sorting and a unique full
shared-string match. The original composition workloads are unchanged.

Every cycle verifies all values/source coordinates/EOF for the 1% filter,
three-key sort and replacement condition, navigates to the last sorted match,
clears the view and closes the large tab. Source hashes remain unchanged. Actual
`lsof` observations and directory inventories must show no owned large-file
handles or caches after close. The one explicitly identified, still-open editable
companion working copy is measured separately, stays bounded through edit/undo,
and must disappear when that tab closes. Restart requires a different server PID,
empty owned storage, zero native counters and a fresh complete workflow.

On each page boot, including after the server restart, the harness installs the
shared read-only observer and removes all request routes before opening files.
Readiness waits for the observer under the existing assertion timeout: a loaded
page can still be awaiting asynchronous module initialization. A held-module
regression verifies this explicitly. The report records both server PIDs with
interception disabled during the workflows. Keeping even the app-module route
enabled makes unmatched Blob bodies cross Chromium's interception transport;
that overhead must not be attributed to the application. No oracle, timeout or
resource assertion is relaxed by removing the bootstrap route.

This project explicitly enables native storage diagnostics, records per-cycle
closed native-engine counters and samples every regular file under its private
TMPDIR. The frozen workflow uses two native sorts; results of at least 4096 rows
also prepare two native position maps. Exact per-cycle counts are therefore four
for C1/C10/X1/XM and two for XS, alongside matched open/close counters and zero
capture errors. Native logical bounds cover only that component; filesystem sample peaks
are lower bounds. Neither is a total/allocated high-water proof, and the run is
not latency, RSS, 60 Hz or system-clipboard acceptance. Reports and tail screenshots
are retained under `.cache/alpha/<ALPHA_RUN>-ui-results*`. The default remains
headless with no clipboard permissions; existing previews are not reused.

## Allocated Storage Envelope

On macOS, the following opt-in runner executes one existing full performance
workflow with application scratch on a private, bounded APFS disk image:

```sh
OPENCSV_TEST_MODE=background ALPHA_RUN=storage-xs GOGC=400 node tests/large-workflows/run-storage-envelope.mjs XS chooser sort-three-key 1
```

Arguments are the frozen fixture label, `path` or `chooser`, an existing search/
filter/sort action, and repetition `1`, `2` or `3`. Use a new `ALPHA_RUN` and keep
the frozen fixtures present. The runner uses the unchanged `3 x D + 1 GiB`
budget, rounds image sectors down, verifies the actual APFS capacity/backing
device, and mounts only its own image with `-nobrowse -noautoopen`. This is a
background test, not a Finder window or user-disk operation. There is no new
product file-size restriction.

The performance harness sets both `TMPDIR` and `SQLITE_TMPDIR` inside this volume
only when `OPENCSV_WORKFLOW_SCRATCH_PARENT` is supplied; its normal path remains
unchanged. The existing complete value/order/EOF, timing, RSS, transport and
cleanup assertions still run. Native storage profiling is not enabled. Inspect
both `*-storage-envelope.json` and the ordinary workflow/Playwright reports:
the wrapper exits nonzero on a failed workflow, even when independent allocated-
storage evidence is available. Do not relabel a sampling failure as a pass.

Capacity provides an upper bound on **allocated blocks on that volume**, including
unlinked open files and filesystem overhead, rather than merely a sampled peak.
It does not bound logical file lengths: a sparse file can be longer than the
volume. Application write paths must also be audited to ensure staging, caches,
sidecars and native spill use the volume. This is a different storage environment
from ordinary-host timing runs, not an automatic replacement for three natural
repeats or whole LQP-08 acceptance.

Wait for the runner's terminal result and cleanup report, including after an
observation timeout. It detaches only the exact owned image, never forces an
unmount, and removes the backing image only after owned workload storage is empty.
Surviving scratch or cleanup failure preserves the image for diagnosis. Never
delete a still-mounted image or restart a benchmark just because an observation
expired. Early post-session-removal samples are not proof of completed resource
reclamation; retain them alongside final directory and server-exit evidence.
