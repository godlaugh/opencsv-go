package document

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

const normalizedCSVRows = 20000

var normalizedCSVPadding = strings.Repeat("payload-", 75)

func normalizedCSVRow(row int, text string) []string {
	if row == 0 {
		return []string{"id", "category", "value", "note", "payload", "optional"}
	}
	note := "a\r\nb\rc\nline, \"quoted\"\t"
	if row == normalizedCSVRows {
		note += "source-tail"
	}
	if row == normalizedCSVRows-3 {
		note += "view-tail"
	}
	optional := "present"
	if row%2 == 0 {
		optional = ""
	}
	values := []string{strconv.Itoa(row*7919%normalizedCSVRows + 1), fmt.Sprintf("group_%d", row%4), text, note, normalizedCSVPadding, optional}
	if row%17 == 0 {
		values = values[:5]
	}
	return values
}

func normalizedCSVFixture(t *testing.T, encoding csvcore.EncodingInfo, ending, text string, delimiter rune) string {
	t.Helper()
	return normalizedCSVQuotedFixture(t, encoding, ending, text, delimiter, "", "")
}

func normalizedCSVQuotedFixture(t *testing.T, encoding csvcore.EncodingInfo, ending, text string, delimiter rune, quote, escape string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "encoded.csv")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	buffer := bufio.NewWriter(file)
	bom, err := csvcore.EncodeFromUTF8(nil, encoding)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = buffer.Write(bom); err != nil {
		t.Fatal(err)
	}
	encoding.HasBOM = false
	if encoding.Name == csvcore.EncodingUTF8BOM {
		encoding.Name = csvcore.EncodingUTF8
	}
	for row := 0; row <= normalizedCSVRows; row++ {
		var record bytes.Buffer
		if quote == "" {
			writer := csv.NewWriter(&record)
			writer.Comma = delimiter
			if err := writer.Write(normalizedCSVRow(row, text)); err != nil {
				t.Fatal(err)
			}
			writer.Flush()
		} else {
			for column, value := range normalizedCSVRow(row, text) {
				if column > 0 {
					record.WriteRune(delimiter)
				}
				if escape == csvcore.QuoteEscapeBackslash {
					value = strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), quote, `\`+quote)
				} else {
					value = strings.ReplaceAll(value, quote, quote+quote)
				}
				record.WriteString(quote + value + quote)
			}
			record.WriteByte('\n')
		}
		data := bytes.TrimSuffix(record.Bytes(), []byte("\n"))
		if row != normalizedCSVRows {
			data = append(data, ending...)
		}
		encoded, err := csvcore.EncodeFromUTF8(data, encoding)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = buffer.Write(encoded); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(buffer.Flush(), file.Close()); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Size() <= LargeFileThreshold {
		t.Fatal("fixture must cross automatic routing threshold", info, err)
	}
	return path
}

func assertNormalizedValues(t *testing.T, record []string, source int, text string) {
	t.Helper()
	want := normalizedCSVRow(source, text)
	for i := range want {
		want[i] = strings.ReplaceAll(want[i], "\r\n", "\n")
	}
	if !reflect.DeepEqual(record, want) {
		t.Fatalf("source %d values differ: got %#v want %#v", source, record, want)
	}
}

func TestNormalizedCSVFullQueryWorkflows(t *testing.T) {
	for _, sample := range []struct {
		encoding      csvcore.EncodingInfo
		ending, text  string
		delimiter     rune
		explicit      bool
		quote, escape string
	}{
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF8}, "\r", "\u4e2d\u6587", ',', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF8BOM}, "\r", "\u4e2d\u6587", '\t', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE, HasBOM: true}, "\n", "\u4e2d\u6587\U0001f680", ',', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF16BE, HasBOM: true}, "\r", "\u4e2d\u6587\U0001f680", '\t', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE}, "\n", "ASCII only", ',', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingGBK}, "\r\n", "\u4e2d\u6587", ',', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingShiftJIS}, "\n", "\u65e5\u672c\u8a9e \u304b\u306a", '\t', false, "", ""},
		// Kanji-only Shift-JIS is ambiguous to the existing sample heuristic.
		// Keep the exact failing values and cover explicit decoding separately.
		{csvcore.EncodingInfo{Name: csvcore.EncodingShiftJIS}, "\n", "\u65e5\u672c\u8a9e", '\t', true, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingWindows1252}, "\r", "caf\u00e9 \u20ac", ',', false, "", ""},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF8}, "\r\n", "\u4e2d\u6587 O'Brien C:\\path", ',', false, "'", csvcore.QuoteEscapeDouble},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF8}, "\r", "\u4e2d\u6587 O'Brien C:\\path", '\t', false, "'", csvcore.QuoteEscapeBackslash},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF8}, "\n", "\u4e2d\u6587 O'Brien C:\\path", ',', false, `"`, csvcore.QuoteEscapeBackslash},
		{csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE, HasBOM: true}, "\r\n", "\u4e2d\u6587 O'Brien C:\\path", '\t', false, "'", csvcore.QuoteEscapeBackslash},
		{csvcore.EncodingInfo{Name: csvcore.EncodingWindows1252}, "\r", "caf\u00e9 \u20ac O'Brien C:\\path", ';', false, "'", csvcore.QuoteEscapeDouble},
	} {
		t.Run(fmt.Sprintf("%s/bom=%v/explicit=%v/quote=%s/escape=%s", sample.encoding.Name, sample.encoding.HasBOM, sample.explicit, sample.quote, sample.escape), func(t *testing.T) {
			path := normalizedCSVQuotedFixture(t, sample.encoding, sample.ending, sample.text, sample.delimiter, sample.quote, sample.escape)
			before := hashSortSource(t, path)
			manager := largeTestManager(t)
			options := csvcore.OpenOptions{}
			if sample.explicit {
				options.Encoding = &sample.encoding
			}
			session, err := manager.OpenPath(path, SourceFile, "", options)
			if err != nil {
				t.Fatal(err)
			}
			encoded, marshalErr := json.Marshal(session)
			if marshalErr != nil || len(encoded) > 1<<20 || len(session.Document.RowIndex.Offsets) != 0 {
				t.Fatal("session serialized unbounded row storage", len(encoded), marshalErr)
			}
			if session.LargeRead == nil || session.LargeRead.Phase != "decoding" || session.Document.Metadata.Encoding.Name != sample.encoding.Name || session.Document.Metadata.Dialect.Delimiter != sample.delimiter || !session.Document.Metadata.Dialect.HasHeader {
				t.Fatal("normal open chose wrong metadata/path", session.Document.Metadata, session.LargeRead)
			}
			if sample.quote != "" && (session.Document.Metadata.Dialect.QuoteChar != sample.quote || session.Document.Metadata.Dialect.QuoteEscape != sample.escape) {
				t.Fatal("normal open chose wrong quote interpretation", session.Document.Metadata.Dialect)
			}
			ctx := context.Background()
			search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "source-tail"})
			if err != nil {
				t.Fatal(err)
			}
			found := waitSearch(t, manager, search.QueryIdentity, func(s SearchStatus) bool { return s.TotalFinal })
			page, err := manager.LargeSearchPage(ctx, found.QueryIdentity, 0, 10)
			if err != nil || found.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != normalizedCSVRows || page.Matches[0].Col != 3 {
				t.Fatal(found, page, err)
			}
			status := waitIndexState(t, manager, session.ID, "ready")
			if status.IndexedRows != normalizedCSVRows+1 || status.ProcessedBytes != status.FileBytes || !status.TotalRowsFinal {
				t.Fatal(status)
			}
			for start := 0; start <= normalizedCSVRows; start += 200 {
				window, err := manager.ReadLargeWindow(ctx, session.ID, 1, start, 200)
				if err != nil || len(window.Rows) != min(200, normalizedCSVRows+1-start) {
					t.Fatal(start, err)
				}
				for i, record := range window.Rows {
					if window.SourceRows[i] != start+i {
						t.Fatal("source mapping")
					}
					assertNormalizedValues(t, record, start+i, sample.text)
				}
			}
			column := 1
			filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, Values: []string{"group_1"}})
			if err != nil {
				t.Fatal(err)
			}
			filtered := waitView(t, manager, filter.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
			if filtered.Rows != normalizedCSVRows/4 {
				t.Fatal(filtered)
			}
			job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
			if err != nil {
				t.Fatal(err)
			}
			sorted := waitSort(t, manager, job.QueryIdentity)
			var want []int64
			for row := 1; row <= normalizedCSVRows; row += 4 {
				want = append(want, int64(row))
			}
			sort.Slice(want, func(i, j int) bool { return want[i]*7919%normalizedCSVRows > want[j]*7919%normalizedCSVRows })
			assertSortedMap(t, manager, *sorted.Result, want)
			for start := 0; start < len(want); start += 200 {
				window, err := manager.ReadLargeViewWindow(ctx, sorted.Result.QueryIdentity, start, 200)
				if err != nil || len(window.Rows) != min(200, len(want)-start) {
					t.Fatal(err)
				}
				for i, record := range window.Rows {
					source := int(want[start+i])
					if window.SourceRows[i] != source {
						t.Fatal("sorted mapping")
					}
					assertNormalizedValues(t, record, source, sample.text)
				}
			}
			search, err = manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: "view-tail"})
			if err != nil {
				t.Fatal(err)
			}
			found = waitSearch(t, manager, search.QueryIdentity, func(s SearchStatus) bool { return s.TotalFinal })
			page, err = manager.LargeSearchPage(ctx, found.QueryIdentity, 0, 1)
			if err != nil || found.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != normalizedCSVRows-3 || page.Matches[0].ViewRow == nil || want[*page.Matches[0].ViewRow] != normalizedCSVRows-3 {
				t.Fatal(found, page, err)
			}
			cleared, err := manager.ClearLargeView(session.ID, 1)
			if err != nil {
				t.Fatal(err)
			}
			window, err := manager.ReadLargeViewWindow(ctx, cleared.QueryIdentity, normalizedCSVRows-1, 1)
			if err != nil || len(window.Rows) != 1 || window.SourceRows[0] != normalizedCSVRows {
				t.Fatal(window, err)
			}
			assertNormalizedValues(t, window.Rows[0], normalizedCSVRows, sample.text)
			if _, err = manager.Close(session.ID, true); err != nil {
				t.Fatal(err)
			}
			if after := hashSortSource(t, path); after != before {
				t.Fatal("queries modified source")
			}
		})
	}
}

func TestNormalizedCSVQuoteSuffixFailureAndRetry(t *testing.T) {
	for _, escape := range []string{csvcore.QuoteEscapeDouble, csvcore.QuoteEscapeBackslash} {
		t.Run(escape, func(t *testing.T) {
			path := normalizedCSVQuotedFixture(t, csvcore.EncodingInfo{Name: csvcore.EncodingUTF8}, "\r", "O'Brien", ',', "'", escape)
			original, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			before := hashSortSource(t, path)
			file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
			if err != nil {
				t.Fatal(err)
			}
			_, err = file.WriteString("\r'broken','unfinished")
			if err := errors.Join(err, file.Close()); err != nil {
				t.Fatal(err)
			}
			manager := largeTestManager(t)
			session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			status := waitIndexState(t, manager, session.ID, "failed")
			if status.TotalRowsFinal || status.IndexedRows != normalizedCSVRows+1 || status.ErrorCode != "index_failed" {
				t.Fatal("malformed quote suffix published EOF or lost prefix", status)
			}
			window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, normalizedCSVRows, 1)
			if err != nil || len(window.Rows) != 1 {
				t.Fatal(err)
			}
			assertNormalizedValues(t, window.Rows[0], normalizedCSVRows, "O'Brien")
			if err := os.Truncate(path, original.Size()); err != nil {
				t.Fatal(err)
			}
			retried, err := manager.RetryIndexContext(context.Background(), session.ID, 1)
			if err != nil || retried.LargeRead.Generation != 2 {
				t.Fatal(retried, err)
			}
			status = waitIndexState(t, manager, session.ID, "ready")
			if !status.TotalRowsFinal || status.IndexedRows != normalizedCSVRows+1 {
				t.Fatal(status)
			}
			if _, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 0, 1); !errors.Is(err, ErrIndexGeneration) {
				t.Fatal("retry kept old generation readable", err)
			}
			if _, err := manager.Close(session.ID, true); err != nil || hashSortSource(t, path) != before {
				t.Fatal("retry changed repaired source", err)
			}
		})
	}
}

func TestNormalizedCSVCancelRetryAndOwnedStoreLifetime(t *testing.T) {
	path := normalizedCSVFixture(t, csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE, HasBOM: true}, "\r", "\u4e2d\u6587", ',')
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	held := nextHeldFile(t, gates)
	manager.mu.Lock()
	oldStore := manager.sessions[session.ID].large.normalized.store
	manager.mu.Unlock()
	if len(session.Document.Preview) == 0 || len(session.Document.Preview) > 160 || held.reads.Load() != 0 {
		t.Fatal("preview waited for decoding")
	}
	if session.LargeRead.ProcessedBytes > csvcore.DefaultSampleBytes+8192 {
		t.Fatal("preview exceeded bounded sample read-ahead", session.LargeRead)
	}
	if _, err = manager.CancelIndex(session.ID, 1); err != nil {
		t.Fatal(err)
	}
	if _, err = held.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatal("owned source handle survived cancellation", err)
	}
	window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1)
	if err != nil || len(window.Rows) != 1 {
		t.Fatal(err)
	}
	assertNormalizedValues(t, window.Rows[0], 1, "\u4e2d\u6587")
	session, err = manager.RetryIndexContext(context.Background(), session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	held = nextHeldFile(t, gates)
	if _, err = oldStore.Window(context.Background(), oldStore.Snapshot(), 0, 1); err == nil {
		t.Fatal("old normalized store remained open")
	}
	close(held.release)
	ready := waitIndexState(t, manager, session.ID, "ready")
	if ready.Generation != 2 || ready.IndexedRows != normalizedCSVRows+1 {
		t.Fatal(ready)
	}
	if _, err = manager.SwitchWorksheetContext(context.Background(), session.ID, 2, "Other", 0); err == nil {
		t.Fatal("CSV accepted worksheet switching")
	}
	manager.mu.Lock()
	finalStore := manager.sessions[session.ID].large.normalized.store
	manager.mu.Unlock()
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err = finalStore.Window(context.Background(), finalStore.Snapshot(), 0, 1); err == nil {
		t.Fatal("closed session retained normalized store")
	}
}

func TestNormalizedCSVWideNoHeaderPreservesSourceZero(t *testing.T) {
	const rows, columns = 300, 256
	values := func(row int) []string {
		record := make([]string, columns)
		for column := range record {
			record[column] = fmt.Sprintf("edge-%03d-%03d-%s", row, column, strings.Repeat("x", 150))
		}
		record[0], record[1] = strconv.Itoa(row), "drop"
		if row%2 == 0 {
			record[1] = "keep"
		}
		return record
	}
	path := filepath.Join(t.TempDir(), "wide-no-header.csv")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	var firstBytes int
	for row := 0; row < rows; row++ {
		var raw bytes.Buffer
		writer := csv.NewWriter(&raw)
		writer.Comma = '\t'
		if err := writer.Write(values(row)); err != nil {
			t.Fatal(err)
		}
		writer.Flush()
		data := bytes.TrimSuffix(raw.Bytes(), []byte("\n"))
		if row != rows-1 {
			data = append(data, '\r')
		}
		encoded, err := csvcore.EncodeFromUTF8(data, csvcore.EncodingInfo{Name: csvcore.EncodingUTF16BE})
		if err != nil {
			t.Fatal(err)
		}
		if row == 0 {
			firstBytes = len(encoded)
		}
		if _, err = file.Write(encoded); err != nil {
			t.Fatal(err)
		}
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	before := hashSortSource(t, path)
	manager := largeTestManager(t)
	header := false
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{HasHeader: &header})
	if err != nil {
		t.Fatal(err)
	}
	if session.LargeRead == nil || session.LargeRead.FileBytes <= LargeFileThreshold || session.Document.Metadata.Dialect.HasHeader || session.Document.Metadata.Dialect.EstimatedColumns != columns || session.Document.Metadata.Encoding.Name != csvcore.EncodingUTF16BE {
		t.Fatal("wide no-header metadata/routing", session.Document.Metadata, session.LargeRead)
	}
	if len(session.Document.Preview) == 0 || len(session.Document.Preview) > (csvcore.DefaultSampleBytes-1)/firstBytes+1 || session.LargeRead.ProcessedBytes > int64(csvcore.DefaultSampleBytes+firstBytes+8192) {
		t.Fatal("preview did not stop after bounded wide record", len(session.Document.Preview), session.LargeRead)
	}
	ctx := context.Background()
	for _, row := range []int{0, rows - 1} {
		search, err := manager.StartLargeSearch(ctx, session.ID, 1, FindOptions{Query: fmt.Sprintf("edge-%03d-255-", row)})
		if err != nil {
			t.Fatal(err)
		}
		found := waitSearch(t, manager, search.QueryIdentity, func(s SearchStatus) bool { return s.TotalFinal })
		page, err := manager.LargeSearchPage(ctx, found.QueryIdentity, 0, 10)
		if err != nil || found.Matches != 1 || len(page.Matches) != 1 || page.Matches[0].Row != row || page.Matches[0].Col != columns-1 {
			t.Fatal(found, page, err)
		}
	}
	for start := 0; start < rows; start += 20 {
		window, err := manager.ReadLargeWindow(ctx, session.ID, 1, start, 20)
		if err != nil || len(window.Rows) != 20 || !window.TotalRowsFinal {
			t.Fatal(window, err)
		}
		for i, record := range window.Rows {
			if window.SourceRows[i] != start+i || !reflect.DeepEqual(record, values(start+i)) {
				t.Fatal("wide source values/mapping differ", start+i)
			}
		}
	}
	column := 1
	filter, err := manager.StartLargeFilter(ctx, session.ID, 1, LargeFilterOptions{Mode: "values", Column: &column, Values: []string{"keep"}})
	if err != nil {
		t.Fatal(err)
	}
	filtered := waitView(t, manager, filter.QueryIdentity, func(s LargeViewStatus) bool { return s.TotalFinal })
	if filtered.Rows != rows/2 {
		t.Fatal(filtered)
	}
	job, err := manager.StartLargeSort(ctx, session.ID, 1, LargeSortOptions{Keys: []SortKey{{Column: 0, Mode: SortNumber, Descending: true}}})
	if err != nil {
		t.Fatal(err)
	}
	sorted := waitSort(t, manager, job.QueryIdentity)
	for start := 0; start < rows/2; start += 10 {
		window, err := manager.ReadLargeViewWindow(ctx, sorted.Result.QueryIdentity, start, 10)
		if err != nil || len(window.Rows) != 10 {
			t.Fatal(window, err)
		}
		for i, record := range window.Rows {
			row := rows - 2 - 2*(start+i)
			if window.SourceRows[i] != row || !reflect.DeepEqual(record, values(row)) {
				t.Fatal("wide sorted values/mapping differ", row)
			}
		}
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	if hashSortSource(t, path) != before {
		t.Fatal("queries modified wide source")
	}
}

func TestNormalizedCSVInvalidSuffixRetainsPrefixAndSourceChecks(t *testing.T) {
	path := normalizedCSVFixture(t, csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE, HasBOM: true}, "\r", "\u4e2d\u6587", ',')
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := file.Write([]byte{0xff})
	if err = errors.Join(writeErr, file.Close()); err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	t.Setenv("TMPDIR", cache)
	manager := largeTestManager(t)
	session, err := manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	failed := waitIndexState(t, manager, session.ID, "failed")
	if failed.TotalRowsFinal || failed.AvailableRows < 160 || failed.AvailableRows > normalizedCSVRows || !strings.Contains(failed.Error, csvcore.ErrStreamEncoding.Error()) {
		t.Fatal(failed)
	}
	window, err := manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1)
	if err != nil || len(window.Rows) != 1 || window.TotalRowsFinal {
		t.Fatal(window, err)
	}
	assertNormalizedValues(t, window.Rows[0], 1, "\u4e2d\u6587")
	changed := time.Now().Add(time.Second)
	if err = os.Chtimes(path, changed, changed); err != nil {
		t.Fatal(err)
	}
	if _, err = manager.ReadLargeWindow(context.Background(), session.ID, 1, 1, 1); !errors.Is(err, ErrLargeSourceStale) {
		t.Fatal(err)
	}
	if _, err = manager.Close(session.ID, true); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(cache)
	if err != nil || len(entries) != 0 {
		t.Fatal("owned normalization cache leaked", entries, err)
	}
}

func TestNormalizedCSVPreviewFailureCleansStore(t *testing.T) {
	path := normalizedCSVFixture(t, csvcore.EncodingInfo{Name: csvcore.EncodingUTF16LE, HasBOM: true}, "\n", "\u4e2d\u6587", ',')
	file, err := os.OpenFile(path, os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, writeErr := file.WriteAt([]byte{0, 0xdc}, 2)
	if err = errors.Join(writeErr, file.Close()); err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	t.Setenv("TMPDIR", cache)
	manager := largeTestManager(t)
	if _, err = manager.OpenPath(path, SourceFile, "", csvcore.OpenOptions{}); !errors.Is(err, csvcore.ErrStreamEncoding) {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(cache)
	if err != nil || len(entries) != 0 {
		t.Fatal("failed preview left storage", entries, err)
	}
}

func TestNormalizedCSVProgressUsesRawBytesNotExpandedStorage(t *testing.T) {
	record := append([]byte("1,"), bytes.Repeat([]byte{0xe9}, 100)...)
	record = append(record, '\r')
	data := bytes.Repeat(record, 3000)
	encoding := csvcore.EncodingInfo{Name: csvcore.EncodingWindows1252}
	_, state, index, err := NewManager().prepareNormalizedCSVPreview(context.Background(), bytes.NewReader(data), "accented.csv", int64(len(data)), csvcore.OpenOptions{Encoding: &encoding})
	if err != nil {
		t.Fatal(err)
	}
	defer state.store.Close()
	if index.ProcessedBytes <= state.readBytes {
		t.Fatal("fixture must expand during decoding", index.ProcessedBytes, state.readBytes)
	}
	session := &Session{LargeRead: &LargeReadStatus{ProcessedBytes: index.ProcessedBytes}}
	setNormalizedCSVStatus(session, state)
	if session.LargeRead.ProcessedBytes != state.readBytes || session.LargeRead.Phase != "decoding" {
		t.Fatal("normalized storage bytes leaked into source progress", session.LargeRead, state.readBytes)
	}
}
