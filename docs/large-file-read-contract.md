# Progressive Read Core Contract

Implementation: `pkg/csvcore/progressive.go`. This is an internal core contract,
not yet the session/HTTP contract. Existing `OpenDocument`, `BuildRowIndex` and
legacy window callers are unchanged.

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
not modify its public fields to invent progress. Generation/state/source-version
ownership, scheduler limits, cancellation endpoints and retry policy are still
to be implemented at the session boundary.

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
```

An opt-in 1 GB benchmark validates 5,000,001 source records and all values/source
coordinates in three 160-row windows. It is a core diagnostic, not browser or
end-to-end acceptance:

```sh
GOCACHE="$PWD/.cache/go-build" \
OPENCSV_LARGE_FIXTURE="$PWD/.cache/alpha/1gb.csv" \
go test ./pkg/csvcore -run '^$' -bench '^BenchmarkProgressiveIndex1GB$' -benchtime=3x -count=1
```
