# Large-File Workflow Contract

Status: contract with incremental implementation notes, 2026-11-12;
not a claim of complete implementation or acceptance.
Scope: [accepted goal](next-goal-large-file-workflows.md).

## Source and Ownership

- A source has an opaque ID, generation, display name, source kind and optional
  original path. Only explicit local paths represent save-back destinations.
  A browser File supplies immutable byte ranges through a bounded transport,
  never a guessed absolute path. Ingestion/staging belongs to that source.
- A local source generation includes file identity, size and modification metadata.
  Uploaded ranges belong to a declared size/version and are sealed before being
  treated as a complete source. Missing bytes are pending, not EOF. Closing the
  source aborts range requests and joins its workers before owned storage removal.
- An XLSX worksheet ID belongs to a source generation. Shared strings belong to
  the workbook; sheet stores and views belong to the selected worksheet. Switching
  sheets never relabels a previous sheet's rows. Original ZIP bytes are unchanged.
- Temporary artifacts live in a task-owned directory with an ownership manifest.
  Cleanup operates on owned paths only. Reusable caches need a verified source
  fingerprint; a filename alone is not identity. Source paths are never cleanup targets.

### Normalized CSV Preparation

Ordinary local/range opens retain the direct UTF-8 comma/tab LF/CRLF path.
Other supported encodings and record separators now stream into the same private
length-prefixed row store used by worksheets. This includes UTF-16 LE/BE with or
without BOM, GBK, Shift-JIS, Windows-1252, and CR records. Source metadata and
bytes remain unchanged; the normalized representation is an owned cache, not an
export or rewrite of the user's file. Search, filtering and global sorting use
its published rows with the same source-coordinate/view identities as UTF-8.

Preview stops at 160 rows or the existing 128 KiB input sample budget, whichever
comes first, with one record and bounded decoder read-ahead allowed to finish.
Later preparation resumes by reopening the immutable source, checking/skipping
the preview prefix, and publishing bounded batches. Raw-byte progress includes
read-ahead; only a verified parser EOF makes the row count final. Cancel retains
a valid published prefix; retry/close join readers before retiring owned stores.
Malformed encodings, CSV records and changed sources fail explicitly, not by
silently replacing characters or dropping rows.

Sampling distinguishes an incomplete final record from complete rows when
scoring delimiters, and quoted newlines do not decide the record-separator
metadata. Encoding detection is still heuristic: the retained Kanji-only
Shift-JIS fixture needs an explicit encoding option. The ordinary open dialog
now offers that choice for paths, multipart and range-backed browser files.
Automatic remains the default for each fresh open dialog; an explicit selection
has confidence 1. Matching Unicode BOMs are honored even when the user chooses
the plain UTF-8/UTF-16 name; a conflicting BOM is rejected, not rendered as data.

Large CSV sessions display an uncertainty warning below confidence 0.9. Their
encoding action re-reads the existing source through `POST /api/index-encoding`
with document ID, positive generation and `encodingName` (or `auto`). It does
not write the source, allocate a replacement tab or require another file chooser.
The existing restart ownership joins active readers/jobs; a successful preview
advances generation, resets the view and starts preparation with the chosen
encoding. Retry preserves this choice. Invalid choices or failed previews do
not publish a new generation; the previous readable prefix/view remains, though
previous in-flight work has been cancelled. XLSX rejects CSV re-encoding.
Late responses cannot overwrite another tab or a later open dialog. An initial
failed browser open retains only the selected File handle in the dialog so a
different encoding can be tried without reading the whole file into JavaScript.
Closing the dialog releases this retry reference; failed staging is still closed.

Standard doubled double quotes are
supported here; alternate quote rules, valid records beyond the existing 1 MiB
cap, extreme preview payloads and the full resource/performance matrix are not
claimed complete by this slice.

### Workbook Preparation Ownership

Both decoders use the workbook's 1900/1904 date system. Recognized date/time
styles produce canonical date/time strings at the existing second precision;
other numeric cells preserve their stored numeric text instead of applying
percentage/currency presentation. Excel serial 60 in the 1900 system remains
the compatibility string `1900-02-29`, not February 28. This does not change
Ordering V1: a non-Gregorian date is not a valid chronological key. The epoch
offset and leap-day compatibility follow Microsoft's
[date-system reference](https://support.microsoft.com/en-us/excel/date-systems-in-excel)
and [1900 compatibility note](https://learn.microsoft.com/en-us/office/troubleshoot/excel/wrongly-assumes-1900-is-leap-year).
Explicit custom number formats are classified per applicable numeric section,
not by scanning the entire format for date letters. Month-only fields are dates;
adjacent hour/minute/second fields remain clock time. Quotes, escaped characters,
spacing/fill characters, color/locale tags and text-only sections do not turn a
number into a date. Conditional numeric sections use the serial's numeric value
and normal second/third-section fallback. Classification is compiled once per
style. Malformed/unknown formats preserve stored text rather than fabricating a
date or hiding a value.

Elapsed `[h]`, `[m]`, `[s]` formats and builtins 46/79 retain their stored numeric day
value, including sign and decimal precision. They are quantities, not a time of
day, and must not wrap at 24 hours. Numeric filtering/sorting therefore uses the
complete quantity, like existing percentage/currency values. This is a canonical
query-value policy, not an Excel display-format renderer. Standard date/time
values keep the existing second precision and Gregorian epoch conversion.
Format token/section rules are grounded in Microsoft's
[custom-format guidance](https://support.microsoft.com/en-us/excel/review-guidelines-for-customizing-a-number-format)
and [format-code grammar](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oi29500/17d11129-219b-4e2c-88db-45844d21e528);
conditional fallback was cross-checked against the primary
[SheetJS SSF implementation](https://github.com/SheetJS/ssf/blob/master/ssf.js).

Implicit regional builtin IDs follow the invariant kinds in Microsoft's
[numbering-format table](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.spreadsheet.numberingformat):
27-31, 36, 50, 51, 54, 57, 58, 71-74 and 81 are dates; 32, 33, 75, 76, 78 and 80
are times; 77 is datetime. The canonical query values use the workbook's epoch
and Gregorian conversion, not localized era/digit decoration. An explicit
formatCode always takes precedence, including one attached to a builtin ID.

IDs 34, 35, 52, 53, 55 and 56 have date/time meanings that differ across locales.
Without an explicit formatCode they retain exact stored numeric text, never a
guess from browser UI language. Both readers count affected finite numeric cells
in the selected sheet. Strings, booleans, errors, unavailable formula results and
explicit-format overrides do not add to that count. Large-read status carries
`ambiguousNumberFormats` as a partial/final source-sheet count; the localized
notice is independent of filtered row counts and clears with sheet/source state.
The counter adds no per-cell retained index and is skipped when styles contain
no ambiguous IDs.

The ordinary Open dialog and Format > XLSX format region offer an explicit
per-workbook `numberFormatRegion`: unspecified/raw (default), `zh-cn`, `zh-tw`,
`ja-jp` or `ko-kr`. This choice resolves only those six implicit IDs, never an
explicit formatCode. In `zh-tw` all six are clock values; in `zh-cn` 52/53 are
dates and the other four are clocks; in `ja-jp`/`ko-kr` all six are dates.
Unspecified remains exact numeric text with a notice. UI language, system locale
and theme never select a region implicitly.

Path, multipart and browser-range opens carry the same option. An invalid option
is rejected before consuming the source. Changing it re-reads the current source
without writing the workbook or silently discarding edits. Large sessions advance
generation and retire old queries; small sessions keep their document identity.
Failed re-reads retain the prior data/view. Retry, refresh, worksheet switching,
backup decoding and post-save refresh preserve the current choice. It is session
metadata, not a persistent OS preference or a modification to the XLSX package;
a separately opened file defaults to unspecified unless the caller chooses a
region again. This is canonical query interpretation, not a full localized Excel
display engine. FC-04 now has functional checkpoint coverage; LQ-07 still awaits
frozen-candidate reconciliation and formal acceptance.

Rich-string base runs are concatenated; phonetic annotations are not cell text.
Merges do not synthesize or overwrite cell values. Omitted worksheet rows keep
their source coordinates, including the small imported working copy: a blank
single-field record is explicitly quoted so the CSV reader cannot skip it.
Small sheet listing reads workbook metadata only; decoding inflates the selected
worksheet and shared styles/strings, not other sheets or media. This is semantic
and isolation coverage, not a measured opening-time or memory acceptance claim.

An XLSX preview transfers its already-open ZIP reader and bounded disk-backed
shared-string cache to the admitted index job. Preparation rereads/skips the
published worksheet prefix, but does not reopen the workbook or rebuild shared
strings. A private source context follows request cancellation during preview;
successful handoff detaches it from the finished HTTP request and binds it to
the preparation job instead. Missing browser ranges still block that reader,
and cancelling the job interrupts those reads.

The producer closes the source and removes shared-string scratch before its
terminal status. Queued cancellation and rejected admission also release this
bundle. Published row storage has a separate lifetime so a cancelled prefix
remains readable. Retry/sheet switching join the old producer before retiring
its store; a new generation gets a new bundle. Retaining a local descriptor does
not bypass path identity, size or modification checks before/after preparation.

### Adaptive Workbook Preview Rows

Worksheet preparation still publishes its actual prepared prefix (up to 160 rows).
The row-store preview independently bounds displayed cell prefixes and reduces
the number of returned rows to fit the 256 KiB document-JSON budget. It preserves
complete stored values, estimated column count and the published index; omitted
preview rows remain readable and are included in subsequent queries. `RowsScanned`
reports the delivered preview length, not a false reduction of indexed rows.
Header-bearing previews keep a data row when one was requested and is available.
Oversized cells carry explicit fragment coordinates and an ellipsis. Full source
headers remain separate from displayed labels, and query/copy reads never consume
these fragments. The display contract below does not certify parsing memory.

## Jobs and Views

Every job carries `{documentId, sourceGeneration, sheetId, viewVersion, jobId}`.
Its immutable parameters include query scope, predicates, sort keys and semantic
version. A client must reject any response that does not match its active tuple.

States: queued, preparing, running, ready, cancelled, failed, stale. Progress
includes phase, processed bytes/rows, known totals and whether totals are final.
Unknown totals remain unknown. A completed search with zero hits differs from
an incomplete search whose current match count is zero.

Search/filter publish append-only batches of completed records. Sort retains the
previous view while building its complete ordered mapping; only an atomic ready
publication replaces it. Cancelling/superseding a sort cannot replace the old
view with a prefix. A job owns its readers, database statements and scratch files;
terminal status follows worker termination, not merely cancellation acknowledgment.

Source row IDs are unsigned logical record coordinates including the header where
present. UI data ordinals exclude the header. Views map visible ordinals to source
row IDs; they never copy all cell values into the browser. Mapping pages carry
the source generation and view version. Missing sparse XLSX cells remain empty
at their real coordinates; sheet gaps are not collapsed.

Search defaults to the active view and has explicit whole-file scope. Filtering
rebuilds membership from the source and reapplies active sort keys. Stable sort
ties preserve the input view's ordinal. Clear View removes predicates and sort
keys and restores source order. Persist query definitions, never stale row-ID maps.

## Ordering Version 1

Both small-file sorting and the large-file native query path now project the same
`queryview.Key` encoding once per requested cell. Small files retain their editable
in-memory view path; they do not create a native query store. The stable-default
small-file API keeps its existing explicit unstable option; large sorting is always
stable. Both paths validate one to 64 keys and reject unsupported modes before
replacing an accepted view.

- Text uses case-sensitive UTF-8 lexical ordering, preserving original cell values.
- Number normalizes full-width ASCII numeric characters, surrounding whitespace
  and valid grouped thousands separators. Signed decimals and decimal exponents
  compare exactly, without float64 conversion. Numeric-equivalent representations
  such as `001`, `1.0` and `1e0` tie; they are not rewritten in the document.
- Date uses the application's documented supported date formats, normalized to a
  deterministic instant; timezone-free dates use UTC, never local process timezone.
  Supported formats are RFC3339 (including fractional seconds/offsets),
  `YYYY-MM-DD`, `YYYY/MM/DD` and `MM/DD/YYYY`; each date-only form also accepts
  ` HH:MM` or ` HH:MM:SS`. Slash dates beginning with a month retain the existing
  month/day/year interpretation. This preserves the old small-file date formats
  while adding them to the large path; no locale-dependent parsing is used.
- Length compares Unicode code-point counts, not UTF-8 bytes.
- Auto uses a fixed category order: numbers, dates, then text. Within a category,
  use its typed comparator. It does not change type based on the other operand,
  avoiding non-transitive pairwise inference. The UI must expose this policy.
- In typed Number/Date modes, valid values come first, then nonblank invalid
  values in text order, then blank/missing values. Blank means absent or empty;
  whitespace-only text is not silently dropped. Blank/invalid category placement
  is the same for ascending and descending; direction reverses values within
  each category. Auto category placement is likewise fixed in both directions.
  Empty/missing values also remain last in Text and Length modes; their nonempty
  values use their declared lexical/code-point comparison.
- Equal keys retain input-view ordinal, including numerically equal text. The
  ordinal is the final stable key after every requested column key.
- NaN and infinities are invalid numeric values, not sortable finite numbers.
  Exponent arithmetic must be checked; malformed/overflowing syntax cannot
  allocate an exponent-sized number or crash a comparator.

Order-preserving key encoding may normalize values once and let a proven disk
engine order keys. Property tests compare numeric keys with an independent exact
rational oracle and verify antisymmetry/transitivity, reverse direction, null
placement and ties. Disk output must match a separate small in-memory oracle.

## Resource Boundaries

Source, shared-string, row-offset, match and view stores grow on disk rather than
as one giant Go slice. RAM holds bounded buffers/pages; browser clean rows stay
within 4,096. Window/match APIs are paginated and carry compact summaries. No full
offset, match or filtered-row array in open/session/status JSON.

Per-cell/record work checks context and storage errors. Valid long records use
bounded staging/chunking where required, not silent truncation. A source may be
larger than RAM. Real disk exhaustion and invalid formats remain explicit failures
with a retained valid view and safe cancellation/cleanup.

The initial sort experiment uses the existing SQLite dependency with a disposable
file-backed database, bounded cache, disk temporary storage and no mmap. Input
contains projected encoded keys plus source/ordinal IDs, not the complete table.
An ordered row-ID file is published only after the complete output is materialized.
This is an experiment, not an engine-selection or performance-acceptance result.

Following the comparison and explicit user approval on 2026-11-11, `queryview.New`
now uses DuckDB; `NewSQLite` retains the baseline. The native sort builder uses a
128 MiB buffer-manager budget, one worker, private spill storage and approximately
2 MiB commit batches. The buffer setting is not a total RSS guarantee. Engine
external access and extension loading are disabled after private spill setup.
Failed builds cannot be reused or published. A successful seal joins/releases
native handles and key storage, retaining only the immutable paged row-ID file.
Readers must be joined before the owner closes a view. Session/job integration is
described below; ordinary UI integration now follows that contract. The complete
resource/latency gates remain.

The original 64 MiB setting passed C1 feasibility but failed the actual C10
three-key ordering phase after preparing all 50 million rows. The intermediate
256 MiB setting completed that workload but approached the process RSS ceiling;
128 MiB completed a separate full C10 oracle with more process-memory headroom.
This is still a standalone backend result, not the real-server/small-tab gate. These are
bounded engine configuration changes, not changes to the
LQP-07 process RSS budget (idle + 1 GiB), the reading-only 512 MiB budget, or the
LQP-04 180-second C10 target. Exact result, real RSS and disk-spill measurements
remain necessary; a memory-limit setting alone does not certify any of them.

### Application Runtime Policy

The `serve` entry point configures `GOGC=400` when the environment variable is
unset or empty. Explicit settings, including `off`, take priority; parsing and
invalid-value behavior remain Go runtime responsibilities. This policy is not a
package initializer and does not change embedded document managers or unrelated
CLI commands. Ordinary-document workflow probes apply the same startup policy
and record its actual values; isolated engine/parser probes do not apply it.

No fixed `GOMEMLIMIT` is imposed. Explicit user settings are preserved. The Go
soft limit excludes native allocations and is not a process RSS or input-size
cap. Increasing GOGC trades memory for collection overhead, not a guaranteed
wall-time improvement; Go's [GC guide](https://go.dev/doc/gc-guide) also cautions
against baking a memory limit into CLI/desktop programs with unknown inputs.
The existing RSS, cache and scratch acceptance budgets remain unchanged.

Opt-in `/api/debug/memory` diagnostics expose actual GC/soft-limit settings,
released heap bytes and `Sys - HeapReleased` Go-managed bytes without forcing GC.
The soft limit is encoded as a decimal string to preserve 64-bit precision in
JSON. This endpoint remains disabled by default, read-only and uncached; neither
these counters nor the native buffer setting substitute for process RSS sampling.

## Evidence and Compatibility

Checkpoint 1 gathers baseline behavior, 1 GB sort/spill metrics and XLSX shared-string
preview metrics. Formal LQ/LQP acceptance still requires production integration,
both formats, whole-result oracles and browser workflows. Background experiments
cannot certify actual-display timing or system clipboard behavior.

When query support is integrated, only the old query-disabled guards are replaced.
Mutation/save/read-only and source-version protections remain. Record old-to-new
test mapping, especially LF-06, before changing those assertions.

### Progressive Search Slice

The first connected search slice uses POST `/api/search/start`, `/status`, `/page`
and `/cancel`. Wire identity fields are `documentId`, `generation`, `worksheet`,
`viewVersion`, `jobId`; this maps the source-generation/sheet tuple above without
including a whole session. Start parameters are immutable. The current unfiltered
source view begins at version 1. Filter and clear operations now advance it, and
search follows the current filter/sort mapping, including UI navigation. The
explicit `scope` parameter accepts `view` (also the omitted default) or `source`;
unknown values fail before replacing an accepted search. View searches traverse
the accepted mapping in visible ordinal order and return both source coordinates
and `viewRow`. Source searches ignore the mapping and return source coordinates.
For XLSX, source means the entire selected worksheet, not all workbook sheets.

CSV and XLSX scans consume published source prefixes and wait for preparation to
advance. Only verified EOF produces `totalFinal: true`. Cancelled/failed input
does not turn a provisional zero into a final no-match result. A disk-backed
fixed-width log contains row/column coordinates, published only after flushing.
Search pages contain at most 200 matches and bounded highlight ranges, not cell
values or the complete match list. The browser retains one 100-match page.

Query replacement, source close/retry and worksheet changes join the worker and
readers before releasing its owned log. Cancellation retains the already-published
prefix for navigation. Switching browser tabs preserves the job, with identity and
activation guards on all late results. In-flight starts are serialized per document;
an abandoned start response is consumed so its identified worker can be cancelled.

LF-06's UI find-disabled assertion is replaced by progressive CSV/XLSX search
regressions. Its mutation/save/source-version protections remain, as do sort guards
pending their implementation; checklist support is described below. Legacy
`/api/find` still rejects large sessions; the ordinary find UI routes them to the
new bounded job endpoints.
LQ-03 is not accepted by this slice: the full format/edge
matrix, sparse implicit-empty matching and formal workload/resource gates remain.

### Explicit Search Scope and Navigation

Small editable and large disk-backed paths share the default view scope. Header
records are not data matches; no-header files include source row zero. This
intentionally corrects the legacy small-file behavior that searched header names
and ignored filtered/sorted mappings. Column and selected-source-cell restrictions
intersect the chosen scope. Small source searches include unsaved edits without
mutating the accepted view. Replace/preview use the same scope and mapped row order;
current-view replacement cannot change a hidden row.

Selecting one whole column and enabling selection search sends its source-column
index on both small and large paths. It does not enumerate row coordinates or
require filtered rows to be present in the browser cache. The column predicate
intersects the chosen view/source scope and remains captured across result-page
navigation. Small-file replace and preview reuse that same captured column;
an already captured partial-cell scope remains partial even after selecting a
whole column without submitting a new search. Ordinary selection limits and
large-file mutation restrictions are unchanged.

Large source-search status includes `scope: source`. Its complete immutable job
identity still includes the view version at admission, but that version is not a
dependency on later accepted views. Filter/sort/clear retire view-scoped searches
only. Source close/retry, worksheet generation changes and new search requests
still retire either scope and join readers before releasing the log. Source-search
pages never acquire a mapping reader, so retiring a view cannot block on them.

When a source result is selected while a view is mapped, the UI keeps that view
and shows the source record coordinate plus a bounded text preview around the
first match. The one-based source row label includes a header where present.
The preview contains at most approximately 240 UTF-16 units plus ellipses, preserves
surrogate boundaries and renders cell markup as text. A large result fetches a
generation-aware cell fragment, not a whole source row; old query/tab preview
responses are discarded.
The explicit Show Row action clears filtering/sorting and selects the source row.
It preserves the existing source-search job/page instead of starting a new scan.
Next/previous navigation remains paginated beyond 10,000 results. New documents
start in current-view scope; restoring a large-file search restores its scope and
matching options. Scope/navigation functionality does not establish latency,
memory, temporary-storage or desktop acceptance.

### Bounded Cell Preview Transport

`POST /api/cell/page` takes `documentId`, source `generation`, source `row`,
`column`, UTF-16 `offset` and `limit` (2..4096 UTF-16 units). It returns the same
identity, `value`, actual `offset`, `nextOffset`, decoded `totalBytes` and `more`.
An offset inside a supplementary character moves back one UTF-16 unit; a page
never splits that character. Callers continue from `nextOffset`, not the requested
offset plus limit. Empty sparse cells return an empty final page. An unpublished
source row is unavailable, never a fabricated empty cell or final EOF. Responses
are non-cacheable and limited to 32 KiB, including JSON escaping and identity.

The source-search preview requests at most 512 units around the first match and
rebases the original match ranges into that fragment. Search still evaluates the
complete value and returns original coordinates; preview truncation is not query
truncation. Its DOM contains only text nodes and mark elements.

Normalized CSV/XLSX storage seeks past unrequested length-prefixed fields and
reads the selected field through a 32 KiB buffer. Source generation, worksheet
changes, cancellation, stale sources and reader retirement are checked before
publication. Direct UTF-8 CSV currently reads one complete source record first,
then excerpts it; this path does not yet provide record-size-independent memory.
Far offsets scan the preceding portion of the selected value, without retaining
it. Grid search matches beyond the displayed prefix also use this API, without
clearing the current view. Fragment transport does not imply record-size-independent
parsing or completion of the long-record resource matrix.

### Selected-Cell Copy Transport

Large-file copy commands now use `POST /api/copy/window`, including when rows
are already cached. Each request carries the full current-view query identity,
zero-based view `start`, `count` (1..160), ordered unique source `columns`, and
remaining decoded `maxBytes` (0..1 MiB). At most 5,000 selected cells are allowed
per request. The response contains complete selected values, their source rows,
the exact requested column order, decoded byte count and the pinned view status.
Missing sparse cells are empty; unpublished rows, stale versions and partially
available ranges are errors, never a successful partial copy.

Copy shares the ordinary mapped window's view/source pinning, cancellation and
final identity checks. Normalized CSV/XLSX reads length prefixes and seeks over
unrequested values, so a small selection can be read from a row larger than the
whole-row window budget. Direct UTF-8 CSV uses the standard CSV decoder, falling
back to one complete source record when a mapped page exceeds the whole-row
transport budget, then retaining only selected strings inside the copy budget.
It does not yet provide record-size-independent parsing.

Requests are limited to 64 KiB. Responses are non-cacheable and capped at 8 MiB
to allow JSON's worst-case sixfold escaping of at most 1 MiB selected text plus
bounded metadata. This is not a larger clipboard budget: the UI retains the
existing 4,096-row/5,000-cell/1 MiB selection limits, carries the remaining byte
budget across pages, and checks the final formatted output before writing once.
No partial clipboard write occurs on overflow, cancellation or an identity
change. Copy pages do not populate the grid cache.

Native copy events now share the same complete-value path as copy commands.
Where supported, `clipboard.write()` is invoked during the gesture with
[promise-backed ClipboardItem representations](https://developer.mozilla.org/en-US/docs/Web/API/ClipboardItem/ClipboardItem).
The data promises resolve only after every selected page and the final formatted
byte budget pass. Selection, source/view identity and same-selection copy
supersession are checked before handing off values. Rejections do not substitute
cached values or an empty payload; permission failures cancel pending reads and
report failure without retrying a stale write. The plain-text compatibility path
also waits for complete values. Small-file native copy remains synchronous.
This does not certify real system clipboard behavior; that still requires
authorized desktop acceptance. When displayed headers are shortened, `header:true`
on the same endpoint reads the original source header under the current view's
identity and copy budget. It cannot substitute the shortened label.

### Long-Record Query Reads

`BuildProgressiveIndex` and `DecodedCSV` no longer impose the former default
1 MiB record cap. The optional index caller budget remains available for
explicitly budgeted library use; production sessions do not set it. Parsing and
validation still use Go's standard CSV reader and the existing encoding codecs.

Full-value consumers are separate from transport: direct CSV scans visit one
record at a time, and normalized CSV/XLSX scans reduce oversized batches to one
record. Mapped searches, search match ranges and selected-column copies use the
same full-record fallback. The source/view generation, cancellation, file-version
and reader-join checks remain in force. Whole-row window APIs retain the 4 MiB
budget; bounded cell pages and selected-copy responses retain their existing
budgets. No display fragments are used as filter or sort keys.

Working memory is O(largest record plus the normal bounded batch), not constant
with respect to record size. Standard parsing and row-store decoding still
materialize that record; this checkpoint does not prove arbitrary giant-field
resource safety. The following display path is functional evidence, not permission
to mark the overall long-record workflow or LQ/LQP gates passed.

### Bounded Display Values

Initial CSV/normalized-CSV/XLSX previews and `display:true` source/view windows
project complete records into display-only prefixes. Each cell keeps at most
4,096 UTF-8 bytes, reduced for wide rows to a shared 16 KiB row prefix allowance;
boundaries preserve whole UTF-8 runes. Shortened values append `...` and expose
`previewTruncated` or `truncatedCells` coordinates relative to the returned rows.
JSON escaping and fragment metadata count toward the response allowance. Display
pages may contain fewer rows than requested; source/view total counts and row
coordinates remain authoritative. The ordinary full-value window path is unchanged.

Preview document JSON remains <=256 KiB, grid responses <=4 MiB. Full source
headers are server-only and used to compile predicates; shortened browser labels
use positional column aliases in Builder expressions. Original header/value copy
uses the bounded complete-value endpoint. Selected-value quick filters fetch a
complete value before submitting it; they still have the existing copy/request
input budgets, so oversized selected-value query references remain follow-up work.
Automatic find and Builder seeds never silently use a shortened display prefix.
User-entered searches/filters and all sort keys are evaluated against full values.

Source/window epochs, view pins, cancellation and late-response rejection are
shared with existing reads. Display projection does not stream fields: one full
record is still materialized. Arbitrary-width rows whose column metadata alone
cannot fit, giant-field memory, full fragment inspection/navigation, and the full
ordinary-UI/resource matrix remain unaccepted.

### Filter Map Slice

The backend now accepts contains, exact-value/blank and existing SQL-predicate
filters through POST `/api/filter/start`. Predicates are compiled before retiring
the previous view; invalid conditions leave it intact. Matching source-row IDs are
appended to a one-column owned disk log. Progress publishes flushed snapshots,
not a complete Go slice. Cancellation retains a non-final readable prefix; source
failure cannot label an empty result final. Ordinary contains/SQL filtering and
the nested Builder now route large sessions to these jobs.

`/api/view/status` and `/api/view/window` require the complete query identity.
Status requests may include integer `waitForMs` in 0..1000 (omitted means 0).
For an active running filter, the server waits at most that interval, waking on
worker completion, view retirement or request cancellation, then revalidates the
source and complete identity. Ordinary prefix updates do not end the wait.
Terminal/inactive views return immediately; aborting a status request does not
cancel the filter. The UI queries the first prefix immediately, then uses 200 ms
server waits without an additional 200 ms client delay. Sort polling and the
first-use timing boundary are unchanged.
`GET /api/view` and session snapshots expose the current compact identity/status,
without transporting row maps. View window ordinals exclude the header and carry
the original source rows beside cell values. Clearing the view retires its readers
and jobs, advances the version, and restores source order. Windows are capped at
4,096 rows and bounded bytes; contiguous source runs are fetched together.

Current-filter search merges bounded source-order ID pages with one sequential
source scan. It does not open a random source window per matching row. Search
locators include both original row/column and filtered `viewRow`; cancellation,
replacement and source/sheet changes invalidate obsolete identities. A cancelled
filter cannot produce a final no-match search. This source-order merge must be
extended for fast large sorted scans; sorted mappings currently use the bounded
window traversal described below, not this source-order merge.

The browser owns one compact filter job per document. Starts/clears serialize;
superseded responses are consumed, and close/retry invalidates their ownership.
Polling and readable partial results survive tab switches. The status band keeps
cancelled/failed counts provisional and exposes cancellation without replacing
the previous valid view on a malformed new predicate. Search navigation uses
`viewRow`; paged window/copy reads preserve the complete identity and original
source coordinates. Copy remains bounded and aborts on a changed view/activation.
High-cardinality checklist browsing is connected by the slice below. Sorted
mappings and saved-view composition still require implementation and full acceptance.

### Paged Column Values

POST `/api/values/start`, `/status`, `/page`, `/cancel` and `/close` own one
temporary distinct-value job per large session, with the complete query identity.
The job scans the current view (source order when unfiltered), excludes its header
and counts missing cells as empty values. Exact byte strings remain distinct;
search is literal case-insensitive substring matching. IDs are first-occurrence
ordinals, so later count updates cannot reorder previously published pages.

The incremental index reuses the existing SQLite dependency with an 8 MiB page
cache, file-backed temporary storage and disabled mmap. Pending aggregation flushes
at 1,024 distinct values or approximately 1 MiB, and at each source progress
publication. Each transaction publishes counts atomically; cancellation/failure
rolls back its batch while retaining earlier committed pages. This store does not
replace the approved DuckDB global-sort engine or claim its performance results.

Page requests use forward/reverse keyset cursors, at most 200 values and a 1 MiB
value-byte budget. No full distinct list is retained by the browser, which renders
one 100-value page. Complete counts require verified EOF; running/cancelled counts
remain visibly provisional. Cancelling joins the writer but keeps published
pages; closing the menu joins readers/writer and removes its owned storage.
View replacement, retry, source close and worksheet changes retire that job.
Late starts are consumed and closed even after switching tabs.

Selections survive paging/search within the open menu. All values means the whole
column, including not-yet-discovered values, with a bounded exception set rather
than an enumeration of every value. `excludeValues` inverts exact-value/blank
membership. The UI bounds its selected/exception request to 10,000 values and
240 KiB of JSON; these are request-memory limits, not source-size limits. Applying
the checklist replaces the source predicate through the ordinary filter job.
Natural high-cardinality timing/RSS, long-cell paging beyond the current response
budget, query reuse and sorted-view composition remain pending acceptance.

### Backend Global Sort

POST `/api/sort/start`, `/status` and `/cancel` use an immutable input query
identity. Start accepts one to 64 existing `SortKey` definitions, rejects negative
columns/unknown modes and optionally compiles a replacement source predicate.
The manager allows one native sorting worker at a time; queued jobs own no native store and
can be cancelled or closed without waiting for the active worker. Existing small
editing and source preparation remain independent.

The previous view stays readable while the job scans every input row, projects
the exact ordering keys and seals its complete disk-backed mapping. No sorted
prefix is published. A status poll acquires the lifecycle control lock, joins the
completed worker, retires dependent view-search/value jobs, and atomically swaps in a
new view version. The worker never waits on that lock, so close/cancel can join it
without a lock cycle. Old mapped readers are cancelled/joined before their store
is removed. Failed/cancelled/unpublished candidates leave the prior view intact.

The sort job keeps its input identity; its `result` contains the new view identity.
Consumers must use `result` for windows/search/copy. Compact current-view/session
responses expose `pendingSort` while an unpublished candidate exists. Changing a
source generation cannot relabel the previous generation's map or pending job
as current, including the metadata-to-cleanup transition during worksheet changes.
Changing a filter on an accepted sorted view reapplies its active keys through the same
private-candidate path. Identical keys and predicate on the currently accepted,
same-generation/sheet view reuse that mapping after source validation. Different
parameters, source generations or worksheets cannot reuse it.

Sorted and filtered windows now pin one source handle for the entire requested
page and use the shared bounded mapped-row reader, rather than reopening and
revalidating the source for every nonadjacent run. Contiguous and mapped windows
share the same before/after source checks, epoch ownership and cancellation path.
Raw subpages remain bounded at 4 MiB; adaptive splitting preserves valid sparse
pages whose quoted raw bytes exceed that amount, while the complete returned
page still has the existing 4 MiB decoded-value and 4,096-row limits. Failed or
stale reads do not publish a partial result.

Search, distinct values and a subsequent stable sort pin one source reader
and traverse pages of up to 1,024 mapped rows. Within a page, source IDs are ordered
for physical reads and adjacent source spans are coalesced. The standard CSV parser
decodes the bounded spans once; XLSX uses its existing normalized binary row store.
Decoded rows are restored to visible order before callbacks or progress publication,
preserving source coordinates, match-page order and input-view ties on re-sort.
No complete table or permutation is loaded. The existing 4 MiB raw-page budget
remains, with adaptive row-count reduction before reading an oversized page.
Source identity and view/generation/window ownership are checked before publication;
cancellation closes the owned source handle and joins the scan. A truncated span
cannot silently return a plausible shorter cell. Column-scoped search visits only
that stored column, without treating absent ragged cells as empty stored values.

This reduces repeated file opens, stats and parsers; it does not prove C10/XLSX
performance from C1 alone. Ordinary source-order filtering/search retain their
sequential scanners. Clear removes both predicates and keys and restores the
source view. Saved-view composition is described below; the full acceptance matrix remains.

### Saved Filter Requests

New saved filters and recent history retain a canonical request body, separate from
their display/SQL-handoff expression. Contains requests retain the exact query,
column scope and case flag. Value requests retain exact strings, blank inclusion
and exclusion, including empty sets; numeric-looking strings are not coerced.
Signatures include these semantics, so identical display SQL cannot merge distinct
requests. No document, generation, source row or accepted mapping is persisted.

Replay uses the corresponding query endpoint on both small and large sessions.
Small editable and clean streaming sessions now support the same value exclusion
predicate as large sessions; small sort undo/redo and refresh replay the request
body too. A selected worksheet supplies the data at replay time, not the worksheet
that produced an old list of matching rows.

Filter-only/separate-sort exports use saved-view format version 2. Version 1 and legacy expression-only
filters remain supported as SQL requests. An explicitly present but invalid body
does not fall back to display SQL. Unknown envelope kinds/versions are rejected
before changing saved settings. Combined-view persistence is described next;
the C1/C10/X1/XM acceptance workflows remain pending.

### Combined Saved Views

The `view.saveCombined` command and active-sort save icon persist the exact filter
body together with the complete effective stable ordering. New keys take precedence;
previous rules remain tie breakers. Only a repeated `(column, mode)` can be removed:
different modes on the same column have different equivalence classes (`001` and
`1` tie numerically, but not textually). Direction does not alter equality. The
final implicit tie breaker is source ordinal, never a persisted row-ID list.

Accepted large views expose owned `replayKeys` metadata, distinct from the current
primary `sortKeys`. Replaying a saved view sends one `/api/sort/start` request with
both keys and filter, rebuilds from source, and atomically publishes the complete
result. The old view/filter remains accepted on cancellation or failure. Explicit
source-filter replay cannot reuse a cached map with different inherited ties.
Small views apply the exact filter then stable sort, guarded by document activation;
a late filter response cannot start sorting another tab. Small sort undo/redo and
refresh preserve the effective ordering while displaying the original primary keys.

Effective replay rules use the existing 64-key query budget. An unstable/unknown
small ordering or more than 64 distinct rules is not silently truncated: combined
save is unavailable. Actual sorting continues under its normal key budget. This
is not a file-size restriction. Editing a small-file effective sort column also
invalidates its replay metadata; unrelated-column edits do not. Filtering/clearing
restores known source order before a new stable sort.

Exports containing combinations use format version 3, so older clients that only
accept versions 1/2 reject them instead of discarding the filter and sorting alone.
Current imports retain old formats. Invalid combined filters, modes, keys or
unstable ordering are rejected as whole presets; missing resolved sort columns
also prevent application. Signatures include the exact filter body, so the same
keys with different predicates remain distinct. Named definitions can replay on
another worksheet using that worksheet's current data and generation.

### Ordinary Sort Controls

The toolbar and existing column sort commands now start the large-sort job, not
the legacy in-memory endpoint. The view controller owns the accepted mapping and
an unpublished candidate separately. It shows queued/key-preparation/ordering
progress without clearing the old grid, selection or filter descriptor. A sorted
filter replacement updates its descriptor only with the completed new mapping.
Clear restores source order; cancellation retains the accepted mapping. Large
sorting is always stable, and the column-menu stable toggle reflects that policy.

The column menu exposes Auto, Text, Number, Date and Length. Selecting a mode is
a draft until an ascending/descending or secondary-key command is invoked; closing
the menu discards that draft. Existing Length shortcuts explicitly select Length.
An accepted key's mode survives menu reopening, toolbar direction changes, tab
restoration and saved/combined replay, using source-column identity even when
visible columns are hidden. New unsorted columns retain the existing inferred
default; selecting Auto explicitly always uses Ordering Version 1, never that
preview heuristic. The Auto option shows Number > Date > Text, with its tooltip
declaring fixed category order and blanks last in both directions. Localized
active-sort labels display Auto rather than hiding it. Worksheet changes reset
accepted keys and therefore cannot inherit another sheet's mode.

Starts, filters and clears share per-document serialization. Because a sort status
poll can publish a map, a replacement consumes an already-issued poll before
starting, without presenting its superseded result. Late start responses after
close are consumed and cancelled by full identity. A tab can keep sorting while
another small document is edited. Worksheet/source invalidation retires old work;
permanent identity errors stop polling, while a lost status response is retried
to reconcile a possible committed result instead of assuming it was cancelled.
Background failures retain an error alongside the accepted view so returning to
the file does not silently lose the failure; a successful replacement clears it.

Published identities invalidate old window/copy/view-search requests. Current-view
search and copy use sorted source coordinates. Existing saved-sort keys and saved
filters can be applied through these controls without storing row arrays. This
now includes combined filter-plus-sort persistence as specified above. Explicit
mode selection, remaining format cases and natural large-workload composition
acceptance are still required.
