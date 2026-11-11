# Progressive Read Contracts

Core implementation: `pkg/csvcore/progressive.go`. Session implementation:
`pkg/document/large_read.go`. HTTP routing and `web/src/app.js` now use the bounded
session path. Browser behavior has headless evidence; formal acceptance remains
in progress. Existing `OpenDocument` and `BuildRowIndex` behavior remains compatible.

## Index Ownership

`BuildProgressiveIndex` takes ownership of an `io.ReadCloser`. It closes the
source once before returning, including errors and cancellation. The source's
`Close` must unblock `Read`; cancellation closes it through `context.AfterFunc`.
Callbacks are synchronous and must honor cancellation if they wait. Returning an
error from a callback aborts the scan and cannot return a completed index.

The Go standard library `encoding/csv` reader parses incrementally with strict
double quotes and reusable record storage. It does not retain all record values
or invoke whole-file quote detection. Invalid UTF-8, malformed quotes and
unsupported metadata fail explicitly. Blank physical lines follow the standard
CSV reader's behavior and do not create source records. LF and CRLF are supported;
embedded quoted CR data is preserved and embedded CRLF follows the CSV reader's
normalization to LF.

Each `ProgressiveIndex` snapshot is an immutable published prefix:

- `Rows` counts complete CSV records, including a header when present.
- `IndexedBytes` ends the last available complete record; a completed index also
  covers trailing blank lines.
- `ProcessedBytes` counts bytes consumed by the parser, not buffered read-ahead.
  On failure it may extend past `IndexedBytes`, without publishing an invalid row.
- `SizeBytes` is the expected file size. A mismatched EOF fails rather than
  returning a final count. Identity and same-size modification checks still
  belong to the session layer.
- `Complete` is set only after successful EOF and final publication. Reaching a
  requested `MaxRows` preview boundary alone does not establish a final total.
- `OffsetBytes` is allocated row-offset payload storage. Private 8,192-row
  blocks are append-only; old snapshots access only their own published rows.
  Blocks are shared without full-index copies and are absent from JSON.

Publish a snapshot under the manager's lock before sharing it with readers. Do
not modify its public fields to invent progress. The session layer owns
generation/state/source-version transitions and terminal publication.

## Resource Boundaries

- Row-offset payload: at most 128 MiB, checked before allocating a new block.
- One parser read: at most 1 MiB of input, including record separators and
  skipped blank lines before the next record. The UTF-8 BOM is separate. Very
  long blank runs therefore fail the same resource guard. No record is truncated.
- Buffered read-ahead for an oversized record is bounded to the record limit
  plus one byte; the reader does not consume the remainder of a giant record.
- Window: at most 4,096 records and a 4 MiB indexed byte range. A larger request
  returns `ErrIndexWindowLimit`, never an unbounded fallback.

Smaller index/record budgets may be supplied for deterministic tests. Callers
cannot raise these maxima. These boundaries are not a promise that all file
shapes around 1 GB are supported, and do not replace the open/progress response
and process-RSS budgets in the accepted goal.

## Windows

`ReadProgressiveWindow` borrows an `io.ReaderAt`. It reads only an indexed byte
section and does not open another path or materialize the file. The owning
session must check file identity/metadata before and after the operation and
close its owned descriptor on cancellation to interrupt an outstanding read.

`start` and `SourceRows` use source-record coordinates, including the header.
`TotalRows` is the published lower bound until `TotalRowsFinal` becomes true.
`Pending` means at least part of the requested range is unpublished. A request
beyond the available prefix performs no I/O; it is pending during indexing and
empty/final only after successful EOF. A straddling request returns only its
available records, with `Pending: true`. UI data-row coordinates subtract the
header separately.

## Bounded Preview

`ReadProgressivePreview` samples at most 128 KiB, ignores requests for full
indexing/larger samples, and omits full-file quote-rule detection. It caps the
preview at 160 complete source records. It stops at the first complete record
boundary at/after the sampling budget, so parsing can extend by at most one
bounded record plus the CSV reader's read-ahead. A split UTF-8 sample boundary
does not cause a false encoding classification or a truncated preview record.
UTF-16 (including NUL-bearing BOM-less input) and unsupported detected/overridden
formats fail. NUL-bearing preview input is outside this text mode.

The serialized preview document must fit 256 KiB, leaving room for the open and
session envelope (including the legacy duplicated document in session output).
An oversized preview fails explicitly; record values are never truncated.
The caller verifies source identity/size/modification time before accepting it.

## Session Lifecycle

`OpenLargePathContext` admits regular local files over 10,000,000 bytes. It
returns a real preview and creates a generation-1 job whose lifetime belongs to
the session, not the preview request. There is one active index reader per
manager and at most eight large sessions, including queued sessions. Queued jobs
do not retain an open index file. These are resource limits, not desktop/M7 work.

`LargeReadStatus` exposes generation, queued/indexing/ready/cancelled/failed/stale
state, file bytes, parser-consumed bytes, indexed source records, available
records, final-total flag and error code/text. Preview counts and background
counts merge monotonically within a generation. After source invalidation,
historical processed/indexed counts remain diagnostic but `AvailableRows` is
zero, the final flag is false and preview/offset references are cleared.

`ReadLargeWindow` requires the expected generation and validates file identity,
size and modification time both before and after I/O. A changed source never
returns a mixed-version window. A late window from an old generation or a
cancelled window epoch is discarded. Terminal `ready` is published only after
the index reader has closed, not from the core's EOF callback.
If source invalidation cancels an outstanding window, the error remains
`source-stale` instead of losing its cause as a generic cancelled request.

`CancelIndex` waits for the job and outstanding windows to stop and their owned
files to close. It then permits new reads of the valid published prefix.
`RetryIndexContext` serializes with cancel/close, stops old work, rereads bounded
metadata/preview, increments the generation and restarts from the beginning.
Failed retries do not silently change the session into an editable document.
`Close` removes the session and waits for its owned job/windows; it never deletes
the source file. Identity/metadata checks detect replacement, truncation,
deletion and same-size changes with changed metadata, not adversarial edits
that restore all observed metadata.

Large sessions are always read-only. The user toggle cannot remove this mode;
whole-record materialization and streaming find/filter helpers are guarded.
Legacy `Window` rejects these sessions so it cannot invoke a whole-file fallback;
consumers must use the generation-aware method. HTTP selection, alternate-path
SQL/profile/compare guards and response-delivery cleanup are implemented below.
The browser applies the matching capability controls and lifecycle rules below;
this does not waive the complete LF/LP acceptance scope.

## HTTP Contract

`Manager.OpenPathContext` applies the server-owned regular-file size policy.
Local CSV paths over 10,000,000 bytes select large read-only mode regardless of
the requested preview/index sizes. The exact 10 MB boundary remains editable.
CSV imports labelled stdin/upload/SQL-result cannot bypass the boundary: above
10 MB they fail with `large-import-unsupported` and direct the user to local
read-only open. Multipart CSV upload stops after the limit plus one byte.
Existing Alpha-sized imports and workbook decoding retain their existing paths;
this does not certify large uploads, stdin or workbooks.

| Route | Contract |
| --- | --- |
| `POST /api/open` | Returns bounded `document`, `readOnly: true` and `largeRead` status; no offset array |
| `GET /api/session?id=...` | Checks source version, returns compact document/status, clears stale preview |
| `GET /api/index-status?id=...` | Returns the current `LargeReadStatus`, with no cache |
| `POST /api/index-cancel` | Requires `documentId` and positive `generation`; waits for owned work to stop |
| `POST /api/index-retry` | Same request fields; returns fresh bounded preview and incremented generation |
| `GET /api/window?id=...&generation=...&start=...&count=...` | Large sessions require matching positive generation; response includes generation, pending and final-total flags |

Open/session output uses browser-specific row-index summaries for both small and
large files, leaving the core/CLI JSON contract unchanged. Large open/session
responses have an enforced 1 MiB envelope limit; preview documents already have
a 256 KiB limit. Progress responses are checked against 16 KiB by API tests.

Known read-only/resource/format/generation/stale failures have stable JSON
`code` values alongside their error text. SQL/profile NDJSON responses retain
their existing terminal error-event protocol. Writes, format mutations,
whole-document export/find/filter/sort/SQL/profile are rejected for large
sessions. Raw-path SQL and compare/merge/edit, backup restoration and Save As
destinations also check size and active large-file identity/path, including
aliases and sources that have shrunk. Small cached drafts can still Save As
after their original source is deleted.

Open delivery checks request cancellation, serialization, short writes, write
and flush failures. An undelivered new session is closed and joined; an
undelivered retry stops its new job without deleting the existing tab. Successful
delivery transfers lifetime to the session, independent of the request context.
`Server.Close` / `Manager.CloseAll` reject new admissions and join owned work,
without deleting source files. Client-side late-response ownership is implemented
below. Real loopback TCP tests reset a client before or partway through response
delivery and verify joined cleanup. This covers undelivered/partial opens and
retries, not automatic expiry of an already-delivered session after browser loss.

## Browser Contract

The grid paints the real bounded preview, then polls status every 250 ms while
queued/indexing and every 1,500 ms in non-stale terminal states. Polling has one
in-flight request per active document. Switching tabs aborts the old monitor;
switching back retrieves the session's current generation/status. A provisional
row count is labelled as a lower bound in the status, tab and split-view summaries.
Only successful EOF changes it to an exact total. The compact progress strip
provides cancel, retry and a one-based data-row jump input in English/Chinese.
Unpublished row jumps report pending without silently clamping the selection.

Grid windows carry the expected index generation and are bounded to 160 source
records per request. The existing 4,096-row cache cap is unchanged. Activation
versions and request ownership discard late open/session/progress/window results.
A successful open superseded before activation is explicitly closed. Source
invalidation clears rows and source mappings and aborts/invalidates outstanding
progress, window and copy requests, so a delayed old response cannot restore data.
Cancel preserves the valid prefix; retry loads a fresh preview and generation.
Tab close uses the joined server close operation and removes its browser monitor.
Page hide stops browser requests/timers; it is not yet evidence of server cleanup
after an already-delivered open or a lost network connection.

Large mode disables mutations, the read-only toggle, full export, find/replace,
filter/sort, SQL, profiling and comparison through toolbar/command paths; direct
API enforcement remains authoritative. Copying a selected range or full selected
rows is bounded to 4,096 rows, 5,000 cells and 1 MiB selected/formatted UTF-8 text.
The async copy action reads missing rows with generation-aware 160-row windows
without expanding the grid cache, and rejects stale/partial/oversized data rather
than truncating it. Native synchronous copy requires the range to be cached.
Whole-column copy is unavailable. Switching documents or changing selection
discards a pending async copy. Background tests use an in-memory clipboard sink;
they do not certify OS clipboard integration.

The progress-strip icons are vendored Lucide assets with their license in
`web/src/icons/LICENSE`; the application makes no runtime icon-network request.

## Core Verification

`progressive_test.go` checks every byte-sized chunk length of small correctness
fixtures, independently parsed expected records, first/middle/boundary windows,
EOF variants, UTF-8/BOM, Chinese text, ragged rows, tab delimiters, quoted
delimiters/newlines, doubled quotes, skipped blank lines, bounded reads, failures,
budget edges, real descriptor closure, blocked-reader cancellation, callback
failure and concurrent append/read snapshots. Run:

```sh
GOCACHE="$PWD/.cache/go-build" go test -race ./pkg/csvcore -count=1
make test
make test-large-read
```

`make test-large-read` runs core/session/API behavior tests. The separate
`OPENCSV_TEST_MODE=background make test-large-read-ui` runs headless browser
behavior tests; neither command alone closes LF-01 through LF-08.
Session fixtures additionally test queued workers, small-tab editing,
generation ownership, blocked/mid-scan cancellation, five cleanup cycles,
source changes during reads, failed-index retry and bounded admission. Handler
tests verify compact transport, generation controls, first/middle/last window
values, raw-path/source-label guards, unchanged source hashes and injected
delivery failures. Race tests also cover manager shutdown and API lifecycle.
The command also runs tagged real-socket disconnect tests: actual response writes
are delayed, never replaced with fabricated I/O errors; closing the TCP connection
must cancel the server request before delivery continues. New sessions disappear,
retry sessions retain a valid cancelled prefix, and held real index files close.

`OPENCSV_TEST_MODE=background make test-large-read-lifecycle-ui` adds deterministic
browser behavior tests with real-file barriers. It compiles a separate race-enabled
Go test executable using the `opencsv_browser_test` build tag. Only this executable
installs the barrier-control routes; normal `New`/CLI builds do not register them.
The production manager's reader-wrapper fields are nil by default. The added
preview wrapper counts real reads and does not change preview data or scheduling.
The Go test server starts only with its explicit harness environment flag and
shuts down on the runner's termination signal; nonzero exit or race diagnostics
fail the worker teardown.

The harness can stop an index before its first read or after a bounded byte
prefix, split sequential reads, and hold a window before or after its actual
`ReadAt`. Progress and row values still come from the production parser/session/
HTTP handlers. Read-only probes report bytes, maximum source offset and actual
descriptor closure. These controls are never used by natural/performance projects.
They prove preview/grid independence, partial windows and EOF values, all lifecycle
states, queued/small-tab interactions, cancellation, source changes and error/mode
boundaries. See the verification ledger for commands, artifacts and remaining gates.

An opt-in 1 GB benchmark validates 5,000,001 source records and all values/source
coordinates in three 160-row windows. It is a core diagnostic, not browser or
end-to-end acceptance:

```sh
GOCACHE="$PWD/.cache/go-build" \
OPENCSV_LARGE_FIXTURE="$PWD/.cache/alpha/1gb.csv" \
go test ./pkg/csvcore -run '^$' -bench '^BenchmarkProgressiveIndex1GB$' -benchtime=3x -count=1
```
