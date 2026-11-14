# Isolated XLSX Decoder Prototype

This experiment is enabled only by `-tags xlsxnativebench`. Normal application
builds do not import it. User approval permits independent validation, not
production integration or a new runtime dependency for the application.

The native bridge uses system libxml2's XMLReader to return one owned cell,
row boundary or shared string at a time. ZIP decompression stays in Go. The
tagged adapter in `pkg/xlsx/native_experiment.go` reuses existing workbook/style
metadata, canonical number/date/formula interpretation and the disk-backed,
bounded shared-string cache. This reuse is intentional, not an independent
implementation of those semantics. Full-cell correctness is compared against
the separately generated Python ZIP/XML oracle, not just the Go decoder.

## Build And Test

Run from the repository root on the reference Mac:

```sh
env CGO_CFLAGS="-O2 -g -I$(xcrun --show-sdk-path)/usr/include/libxml2" \
  GOCACHE="$PWD/.cache/go-build" \
  go test -tags xlsxnativebench ./experiments/xlsxnative ./pkg/xlsx -count=1

env CGO_CFLAGS="-O2 -g -I$(xcrun --show-sdk-path)/usr/include/libxml2" \
  GOCACHE="$PWD/.cache/go-build" GOGC=400 \
  OPENCSV_NATIVE_FIXTURE_ROOT="$PWD/.cache/large-workflows" \
  go test -pgo="$PWD/cmd/opencsv/default.pgo" -tags xlsxnativebench \
  ./pkg/xlsx -run '^TestNativeExperimentFrozenLifecycle$' -count=1 -timeout=5m -v

env CGO_CFLAGS="-O2 -g -I$(xcrun --show-sdk-path)/usr/include/libxml2" \
  GOCACHE="$PWD/.cache/go-build" \
  go build -pgo="$PWD/cmd/opencsv/default.pgo" -tags xlsxnativebench \
  -o .cache/alpha/xlsx-native-probe \
  ./experiments/xlsxnative/cmd/probe
```

Run `-engine native` and `-engine go` separately, never alongside formal
performance observations. Use a fresh report path for every observation:

```sh
.cache/alpha/xlsx-native-probe -engine native \
  -source .cache/large-workflows/X250.xlsx \
  -oracle .cache/large-workflows/X250-oracle.json \
  -sha256 55993dacf4e8e9d8b2f290e6615c0cebe976c4888124a5c0376c8a11fa739efa \
  -output .cache/alpha/NEW-x250-native.json
```

The standalone probe includes ZIP decompression, dictionary construction, native
transport and cell formatting. Both engines perform identical SHA-256 work
while scanning. It verifies every selected sheet's full row/cell/value counts,
length-prefixed decoded-value digest and EOF, then checks source hash/mtime and
owned scratch cleanup. Source prehashing warms the OS cache. These numbers are
not cold-open, document preparation, query or browser timings.
Both engines use the same binary and existing application PGO profile; the
retained comparison sets `GOGC=400` for both and records build/runtime identity.

`peakBridgeBufferBytes` counts only the five explicit C transport buffers, not
all libxml2 or Go allocations. `processMaxRSSBytes` is the macOS whole-process
high water, including hashing, not a continuously sampled incremental product
memory gate. Neither statistic replaces formal resource acceptance.

## Safety And Compatibility Boundary

The native reader rejects DTD/entity-reference nodes, disables external loading,
and does not enable recovery, entity substitution or huge-document mode. The
external-loader setting is process-global and is allowed only in this isolated
experiment. Native transport values have the existing one-MiB decode budget;
this is not a file-size limit. Input errors, cancellation and ZIP CRC failures
must remain errors. The caller owns `Next`/`Close`, must join reads before close,
and must interrupt externally blocked readers itself.

The reference machine's system libxml2 version is recorded in each report.
Use here is not an endorsement of that version for production. Adoption still
requires maintained-version/security/licensing review, reproducible platform
builds, full compatibility and cancellation/resource/performance validation,
and separate user approval. XMLReader read-ahead and progress semantics need
explicit testing; consumed bytes are progress, never seekable row offsets.

Primary API references: [XMLReader](https://gnome.pages.gitlab.gnome.org/libxml2/html/xmlreader_8h.html)
and [parser options](https://gnome.pages.gitlab.gnome.org/libxml2/html/parser_8h.html).

## Adoption Review (2026-11-14)

Upstream currently discourages processing untrusted data and describes security
fixes as best effort; it identifies the license as MIT. See the
[upstream README](https://github.com/GNOME/libxml2#security).
The [official release index](https://download.gnome.org/sources/libxml2/2.15/)
currently lists 2.15.4, not the system 2.9.13 used for this experiment. A version
string alone does not establish Apple's backported fixes or actual exposure.

The [global loader API is deprecated and not thread-safe](https://gnome.pages.gitlab.gnome.org/libxml2/html/deprecated.html);
the [per-reader resource loader](https://gnome.pages.gitlab.gnome.org/libxml2/html/xmlreader_8h.html)
is available starting in 2.14.0. The isolated prototype's process-global denial
is not an acceptable production integration design. Successful fixture tests
and bounded memory do not prove native memory safety for arbitrary workbooks.
Current recommendation: do not adopt this prototype as-is; retain Go decoding
while closing the application's original performance gates. Any renewed native
proposal needs a separate dependency/security design and user approval.
