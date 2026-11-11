# Isolated XML Parser Diagnostic

This opt-in experiment compares Go `encoding/xml` with libxml2's pull reader
and SAX2 push parser. It is not imported by OpenCSV, adds no Go module dependency,
and is excluded from normal builds/tests by the `xmlstreambench` build tag.
It does not authorize or implement a production decoder replacement.

## Reproduce On This Mac

Run from the repository root with the frozen X250 fixture already generated:

```sh
env CGO_CFLAGS="-O2 -g -I$(xcrun --show-sdk-path)/usr/include/libxml2" \
  GOCACHE="$PWD/.cache/go-build" \
  go test -tags xmlstreambench ./experiments/xmlstream -count=1

env CGO_CFLAGS="-O2 -g -I$(xcrun --show-sdk-path)/usr/include/libxml2" \
  GOCACHE="$PWD/.cache/go-build" \
  go run -tags xmlstreambench ./experiments/xmlstream \
  -source .cache/large-workflows/X250.xlsx \
  -sha256 55993dacf4e8e9d8b2f290e6615c0cebe976c4888124a5c0376c8a11fa739efa \
  -output .cache/large-workflows/NEW-xml-comparison.json
```

The output report must not exist. `CGO_CFLAGS` overrides Go's default C flags;
retain `-O2` explicitly. The first retained diagnostic accidentally omitted it
and is not comparable to an optimized native implementation.

## What Is Measured

The source SHA-256 is checked before and after the experiment. Only the selected
ZIP part is extracted, into an exclusively owned scratch directory, with ZIP CRC
checking. Extraction, decompression and hashing are outside the timing. Scratch
files are removed after the run. Source files and unrelated caches are untouched.

Each parser reads the same extracted XML three times; engine order rotates.
This is OS-cache-warm, parser-only evidence, not a cold open measurement. No
forced GC is inserted. Both implementations compute the same canonical event
fingerprint, covering namespace-expanded names, attributes and decoded text;
adjacent character chunks are coalesced for hashing. The full row/cell and event
counts must also agree. FNV64 is a noncryptographic diagnostic, not the independent
decoded-cell SHA-256 oracle required for product acceptance.

The C loop calls the proven libxml2 parser; it is not a handwritten XML lexer.
However, it does **not** include a production Go/native transport bridge, shared
string lookup, cell/date/formula interpretation, row storage, queries or UI.
Do not extrapolate these numbers directly into XLSX opening/search times.

## Safety And Adoption Boundary

The standalone process rejects DTDs/entity-reference nodes and disables all
external resource loading. It does not enable entity substitution, recovery or
huge-document mode. The process-global external loader is changed only inside
this experiment, never in an application build. Tests cover namespaces, escaped
text, CDATA, empty elements and several malformed/DTD inputs. This small set is
not a complete decoder compatibility or security test suite.

The tested Apple SDK/system library identifies as libxml2 2.9.13. That observation
is not a claim that this version is current, portable or appropriate to bundle.
Any proposed production use still needs an explicit dependency decision,
maintained-version/security and licensing review, reproducible platform builds,
bounded batch transport, cancellation/cleanup tests, complete XLSX semantics,
independent cell oracles and the unchanged full end-to-end acceptance matrix.

Primary API references: [XMLReader](https://gnome.pages.gitlab.gnome.org/libxml2/html/xmlreader_8h.html)
and [SAX2/push parser](https://gnome.pages.gitlab.gnome.org/libxml2/html/parser_8h.html).
