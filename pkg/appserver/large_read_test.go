package appserver

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

const largeAPIRows = 100000

func largeAPIFixture(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "large.csv")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	writer := bufio.NewWriter(file)
	_, _ = writer.WriteString("id,note\n")
	for row := 1; row <= largeAPIRows; row++ {
		_, _ = fmt.Fprintf(writer, "%d,%s\n", row, strings.Repeat("x", 112))
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Size() <= docstore.LargeFileThreshold {
		t.Fatalf("large fixture: %v %v", info, err)
	}
	return path
}

func largeAPIServer(t *testing.T) *Server {
	t.Helper()
	server := New(t.TempDir())
	t.Cleanup(server.Close)
	return server
}

func decodeLargeOpen(t *testing.T, response *httptest.ResponseRecorder) openResponse {
	t.Helper()
	if response.Code != http.StatusOK || response.Body.Len() > maxLargeSessionResponseBytes || bytes.Contains(response.Body.Bytes(), []byte(`"offsets"`)) {
		t.Fatalf("invalid open response: status=%d bytes=%d body=%.400s", response.Code, response.Body.Len(), response.Body.String())
	}
	var opened openResponse
	if err := json.Unmarshal(response.Body.Bytes(), &opened); err != nil {
		t.Fatal(err)
	}
	if !opened.ReadOnly || opened.LargeRead == nil || opened.LargeRead.Generation == 0 || len(opened.Document.Preview) < 2 {
		t.Fatalf("missing real read-only preview: %+v", opened)
	}
	if opened.Document.Preview[1][0] != "1" || opened.Document.Preview[1][1] != strings.Repeat("x", 112) {
		t.Fatal("preview values differ from generated fixture")
	}
	return opened
}

func getAPIResponse(handler http.Handler, path string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
	return response
}

func waitAPIReady(t *testing.T, handler http.Handler, id string, generation uint64) docstore.LargeReadStatus {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var previous docstore.LargeReadStatus
	for time.Now().Before(deadline) {
		response := getAPIResponse(handler, "/api/index-status?id="+id)
		if response.Code != http.StatusOK || response.Body.Len() > 16<<10 || bytes.Contains(response.Body.Bytes(), []byte(`"offsets"`)) {
			t.Fatalf("invalid status response: %d %.400s", response.Code, response.Body.String())
		}
		var status docstore.LargeReadStatus
		if err := json.Unmarshal(response.Body.Bytes(), &status); err != nil {
			t.Fatal(err)
		}
		if status.Generation != generation || status.ProcessedBytes < previous.ProcessedBytes || status.IndexedRows < previous.IndexedRows {
			t.Fatalf("invalid progress: %+v -> %+v", previous, status)
		}
		if status.State == "ready" {
			if !status.TotalRowsFinal || status.IndexedRows != largeAPIRows+1 || status.ProcessedBytes != status.FileBytes {
				t.Fatalf("invalid completion: %+v", status)
			}
			return status
		}
		if status.State != "queued" && status.State != "indexing" {
			t.Fatalf("unexpected index state: %+v", status)
		}
		if status.TotalRowsFinal {
			t.Fatal("incomplete index has final total")
		}
		previous = status
		time.Sleep(time.Millisecond)
	}
	t.Fatal("index did not finish")
	return docstore.LargeReadStatus{}
}

func TestLargeReadBrowserControlsAreNotProductionRoutes(t *testing.T) {
	server := New(t.TempDir())
	defer server.Close()
	for _, route := range []struct{ method, path string }{
		{"GET", "/__test/reads"},
		{"POST", "/__test/read-plan"},
		{"POST", "/__test/read-release/1"},
	} {
		_, pattern := server.mux.Handler(httptest.NewRequest(route.method, route.path, nil))
		if pattern != "/" {
			t.Fatalf("test control registered by production New: %s %s", route.method, route.path)
		}
	}
}

func TestLargeReadAPITransportAndLifecycle(t *testing.T) {
	path := largeAPIFixture(t)
	server := largeAPIServer(t)
	handler := server.Handler()
	opened := decodeLargeOpen(t, postJSONResponse(t, handler, "/api/open", map[string]any{
		"path": path, "indexRows": -1, "previewRows": 999999999,
	}))
	id := opened.DocumentID
	if len(opened.Document.Preview) > 160 || opened.LargeRead.TotalRowsFinal {
		t.Fatal("open must return a bounded, non-final preview snapshot")
	}
	if response := getAPIResponse(handler, "/api/window?id="+id); response.Code != http.StatusBadRequest {
		t.Fatal("large window accepted missing generation")
	}
	windowURL := "/api/window?id=" + id + "&generation=1&start=1&count=4"
	window := getJSON(t, handler, windowURL)
	if window["generation"] != float64(1) || len(window["rows"].([]any)) != 4 || window["rows"].([]any)[0].([]any)[0] != "1" {
		t.Fatalf("invalid prefix window: %v", window)
	}
	control := map[string]any{"documentId": id, "generation": 1}
	cancelled := postJSON(t, handler, "/api/index-cancel", control)
	if cancelled["state"] != "cancelled" && cancelled["state"] != "ready" {
		t.Fatalf("cancel did not settle: %v", cancelled)
	}
	_ = getJSON(t, handler, windowURL)
	if cancelled["state"] == "cancelled" {
		pending := getJSON(t, handler, "/api/window?id="+id+"&generation=1&start=1000000&count=1")
		if pending["pending"] != true || pending["totalRowsFinal"] != false {
			t.Fatalf("cancelled prefix gave false EOF: %v", pending)
		}
	}
	retried := decodeLargeOpen(t, postJSONResponse(t, handler, "/api/index-retry", control))
	if retried.DocumentID != id || retried.LargeRead.Generation != 2 {
		t.Fatal("retry did not preserve tab and increment generation")
	}
	for _, endpoint := range []string{"/api/index-cancel", "/api/index-retry"} {
		response := postJSONResponse(t, handler, endpoint, control)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "index-generation") {
			t.Fatalf("old generation accepted: %s %s", endpoint, response.Body.String())
		}
	}
	if response := getAPIResponse(handler, windowURL); response.Code != http.StatusBadRequest {
		t.Fatal("old window generation accepted")
	}
	_ = waitAPIReady(t, handler, id, 2)
	for _, start := range []int{1, largeAPIRows / 2, largeAPIRows - 159} {
		window := getJSON(t, handler, fmt.Sprintf("/api/window?id=%s&generation=2&start=%d&count=160", id, start))
		rows := window["rows"].([]any)
		sourceRows := window["sourceRows"].([]any)
		if len(rows) != 160 || window["totalRowsFinal"] != true || window["pending"] != false {
			t.Fatalf("invalid completed window at %d", start)
		}
		for i, row := range rows {
			values := row.([]any)
			if values[0] != strconv.Itoa(start+i) || values[1] != strings.Repeat("x", 112) || sourceRows[i] != float64(start+i) {
				t.Fatalf("incorrect row %d: %v", start+i, row)
			}
		}
	}
	session := getAPIResponse(handler, "/api/session?id="+id)
	if session.Code != http.StatusOK || session.Body.Len() > maxLargeSessionResponseBytes || bytes.Contains(session.Body.Bytes(), []byte(`"offsets"`)) {
		t.Fatal("session response leaks index or exceeds budget")
	}
	_ = postJSON(t, handler, "/api/close", map[string]any{"documentId": id})
	if response := getAPIResponse(handler, "/api/index-status?id="+id); response.Code != http.StatusBadRequest {
		t.Fatal("closed session still exists")
	}
}

func TestLargeReadAPIRejectsWholeDocumentOperations(t *testing.T) {
	path := largeAPIFixture(t)
	before := fileDigest(t, path)
	server := largeAPIServer(t)
	handler := server.Handler()
	id := decodeLargeOpen(t, postJSONResponse(t, handler, "/api/open", map[string]any{"path": path})).DocumentID
	cells := []map[string]int{{"row": 1, "col": 0}, {"row": 1, "col": 1}}
	tests := []struct {
		path string
		body map[string]any
	}{
		{"/api/read-only", map[string]any{"readOnly": false}},
		{"/api/edit", map[string]any{"row": 1, "col": 1, "value": "changed"}},
		{"/api/edit-batch", map[string]any{"edits": []map[string]any{{"row": 1, "col": 1, "value": "changed"}}}},
		{"/api/undo", nil}, {"/api/redo", nil},
		{"/api/header-mode", map[string]any{"hasHeader": false}},
		{"/api/delimiter", map[string]any{"delimiter": "\t"}},
		{"/api/encoding", map[string]any{"encodingName": "utf-8"}},
		{"/api/line-ending", map[string]any{"lineEnding": "CRLF"}},
		{"/api/quote-policy", map[string]any{"quoteChar": `"`, "quoteMode": "always"}},
		{"/api/quote-settings", map[string]any{"quoteChar": `"`, "quoteMode": "always"}},
		{"/api/quote-rule", map[string]any{"target": "header", "quoted": true}},
		{"/api/quote-value-rule", map[string]any{"pattern": "x", "action": "quote", "preview": true}},
		{"/api/cell-quote", map[string]any{"row": 1, "col": 1, "quoted": true}},
		{"/api/row/insert", map[string]any{"row": 1}},
		{"/api/row/delete", map[string]any{"row": 1}},
		{"/api/row/move", map[string]any{"row": 1, "delta": 1}},
		{"/api/row/paste", map[string]any{"sourceRow": 1, "targetRow": 2}},
		{"/api/row/hide", map[string]any{"row": 1}},
		{"/api/column/insert", map[string]any{"col": 1}},
		{"/api/column/delete", map[string]any{"col": 1}},
		{"/api/column/move", map[string]any{"col": 1, "delta": 1}},
		{"/api/column/paste", map[string]any{"sourceCol": 1, "targetCol": 2}},
		{"/api/transpose", nil}, {"/api/dedupe-rows", nil}, {"/api/dedupe-columns", nil},
		{"/api/text-transform", map[string]any{"mode": "upper", "cells": cells}},
		{"/api/cells/swap", map[string]any{"cells": cells}},
		{"/api/cells/join", map[string]any{"cells": cells, "separator": ","}},
		{"/api/cells/split", map[string]any{"cells": cells, "separator": "x"}},
		{"/api/save", nil},
		{"/api/save", map[string]any{"path": filepath.Join(t.TempDir(), "save-as.csv")}},
		{"/api/restore-backup", map[string]any{"path": path + ".bak"}},
		{"/api/export-view", nil},
		{"/api/find", map[string]any{"query": "x"}},
		{"/api/replace", map[string]any{"query": "x", "replacement": "y", "preview": true}},
		{"/api/filter", map[string]any{"query": "x"}},
		{"/api/filter", map[string]any{"mode": "sql", "expression": "id = '1'"}},
		{"/api/filter-values", map[string]any{"column": 0, "values": []string{"1"}}},
		{"/api/sort", map[string]any{"column": 0}}, {"/api/view-clear", nil},
		{"/api/sql", map[string]any{"query": "SELECT * FROM current LIMIT 1"}},
		{"/api/sql", map[string]any{"query": "SELECT 1"}},
		{"/api/profile", nil},
	}
	for _, test := range tests {
		t.Run(test.path, func(t *testing.T) {
			body := map[string]any{"documentId": id}
			for key, value := range test.body {
				body[key] = value
			}
			response := postJSONResponse(t, handler, test.path, body)
			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "read-only") {
				t.Fatalf("operation was not rejected by mode guard: %d %s", response.Code, response.Body.String())
			}
		})
	}
	for _, endpoint := range []string{"/api/sql", "/api/profile"} {
		body := map[string]any{"documentId": id, "streamProgress": true}
		if endpoint == "/api/sql" {
			body["query"] = "SELECT 1"
		}
		response := postJSONResponse(t, handler, endpoint, body)
		if !strings.Contains(response.Body.String(), `"type":"error"`) || !strings.Contains(response.Body.String(), "read-only") {
			t.Fatalf("stream bypass: %s", response.Body.String())
		}
	}
	response := getAPIResponse(handler, "/api/column-values?id="+id+"&column=0")
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "read-only") {
		t.Fatalf("column values bypass: %s", response.Body.String())
	}
	if after := fileDigest(t, path); after != before {
		t.Fatal("source bytes changed")
	}
}

func fileDigest(t *testing.T, path string) [32]byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return sha256.Sum256(data)
}

func TestLargeReadAPIRawPathAndSourceLabelGuards(t *testing.T) {
	path := largeAPIFixture(t)
	before := fileDigest(t, path)
	server := largeAPIServer(t)
	handler := server.Handler()
	small := filepath.Join(t.TempDir(), "small.csv")
	if err := os.WriteFile(small, []byte("id,note\n1,small\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	smallOpen := postJSON(t, handler, "/api/open", map[string]any{"path": small, "indexRows": -1})
	id := smallOpen["documentId"]
	if bytes.Contains(postJSONResponse(t, handler, "/api/open", map[string]any{"path": small, "indexRows": -1}).Body.Bytes(), []byte(`"offsets"`)) {
		t.Fatal("small open still transports offsets")
	}
	alias := filepath.Join(t.TempDir(), "alias.xlsx")
	if err := os.Link(path, alias); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{path, alias} {
		requests := []struct {
			endpoint string
			body     map[string]any
		}{
			{"/api/sql", map[string]any{"documentId": id, "query": "SELECT * FROM '" + source + "' LIMIT 1"}},
			{"/api/diff", map[string]any{"leftPath": source, "rightPath": small}},
			{"/api/diff", map[string]any{"leftPath": small, "rightPath": source}},
			{"/api/diff-merge", map[string]any{"leftPath": source, "rightPath": small}},
			{"/api/diff-merge", map[string]any{"leftPath": small, "rightPath": source, "direction": "left-to-right"}},
			{"/api/diff-edit-cell", map[string]any{"path": source, "row": 1, "col": 1, "value": "changed"}},
			{"/api/save", map[string]any{"documentId": id, "path": source, "allowExternalOverwrite": true}},
		}
		for _, request := range requests {
			response := postJSONResponse(t, handler, request.endpoint, request.body)
			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "read-only") {
				t.Fatalf("raw-path bypass %s: %d %s", request.endpoint, response.Code, response.Body.String())
			}
		}
	}
	response := postJSONResponse(t, handler, "/api/open", map[string]any{"path": path, "sourceKind": "stdin"})
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "large-import-unsupported") {
		t.Fatal("source label removed large-file protection")
	}
	if after := fileDigest(t, path); before != after {
		t.Fatal("raw-path operation changed source bytes")
	}
	large := decodeLargeOpen(t, postJSONResponse(t, handler, "/api/open", map[string]any{"path": path}))
	if err := os.WriteFile(path, []byte("id,note\n1,replaced\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	status := getJSON(t, handler, "/api/index-status?id="+large.DocumentID)
	if status["state"] != "stale" || status["availableRows"] != float64(0) {
		t.Fatalf("changed source not invalidated: %v", status)
	}
	session := getJSON(t, handler, "/api/session?id="+large.DocumentID)
	if session["document"].(map[string]any)["preview"] != nil {
		t.Fatal("stale session exposed old preview")
	}
	for _, source := range []string{path, alias} {
		response := postJSONResponse(t, handler, "/api/diff-edit-cell", map[string]any{"path": source, "row": 1, "col": 1, "value": "changed"})
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "read-only") {
			t.Fatalf("shrunk active source bypassed protection: %s", response.Body.String())
		}
	}
}

type disconnectedWriter struct {
	header http.Header
	cancel context.CancelFunc
	short  bool
	flush  bool
}

func (w *disconnectedWriter) Header() http.Header { return w.header }
func (w *disconnectedWriter) WriteHeader(int)     {}
func (w *disconnectedWriter) Write(data []byte) (int, error) {
	if w.cancel != nil {
		w.cancel()
		return len(data), nil
	}
	if w.short {
		return len(data) / 2, nil
	}
	if w.flush {
		return len(data), nil
	}
	return 0, io.ErrClosedPipe
}

func (w *disconnectedWriter) FlushError() error {
	if w.flush {
		return io.ErrClosedPipe
	}
	return nil
}

func TestLargeReadAPIOpenDeliveryOwnership(t *testing.T) {
	path := largeAPIFixture(t)
	data, _ := json.Marshal(map[string]any{"path": path})
	for _, mode := range []string{"write-error", "short-write", "flush-error", "cancel-during-write", "cancel-before-open"} {
		t.Run(mode, func(t *testing.T) {
			server := largeAPIServer(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			writer := &disconnectedWriter{header: make(http.Header), short: mode == "short-write", flush: mode == "flush-error"}
			if mode == "cancel-during-write" {
				writer.cancel = cancel
			}
			if mode == "cancel-before-open" {
				cancel()
			}
			request := httptest.NewRequest(http.MethodPost, "/api/open", bytes.NewReader(data)).WithContext(ctx)
			server.Handler().ServeHTTP(writer, request)
			if _, ok := server.documents.Snapshot("1"); ok {
				t.Fatal("undelivered open left an orphan session")
			}
		})
	}
	server := largeAPIServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/open", bytes.NewReader(data)).WithContext(ctx))
	opened := decodeLargeOpen(t, response)
	cancel()
	_ = waitAPIReady(t, server.Handler(), opened.DocumentID, 1)
	retry, _ := json.Marshal(indexControlRequest{DocumentID: opened.DocumentID, Generation: 1})
	server.Handler().ServeHTTP(&disconnectedWriter{header: make(http.Header)}, httptest.NewRequest(http.MethodPost, "/api/index-retry", bytes.NewReader(retry)))
	status, err := server.documents.IndexStatus(opened.DocumentID)
	if err != nil || status.Generation != 2 || (status.State != "cancelled" && status.State != "ready") {
		t.Fatalf("failed retry delivery left work or closed the tab: %+v %v", status, err)
	}
	server.Close()
	if _, ok := server.documents.Snapshot(opened.DocumentID); ok {
		t.Fatal("server close retained session")
	}
}

func TestLargeReadAPIUnsupportedFormatsAndUploadBoundary(t *testing.T) {
	path := largeAPIFixture(t)
	server := largeAPIServer(t)
	for _, options := range []map[string]any{
		{"quoteEscape": "backslash"},
	} {
		options["path"] = path
		response := postJSONResponse(t, server.Handler(), "/api/open", options)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "large-format-unsupported") {
			t.Fatalf("unsupported format did not fail clearly: %s", response.Body.String())
		}
	}
	for _, options := range []map[string]any{{"delimiter": ";"}, {"lineEnding": "CR"}} {
		options["path"] = path
		response := postJSONResponse(t, server.Handler(), "/api/open", options)
		var opened openResponse
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &opened) != nil || opened.LargeRead == nil {
			t.Fatal("supported interpretation rejected", response.Code, response.Body.String())
		}
		if options["delimiter"] == ";" && (len(opened.Document.Preview[0]) != 1 || !strings.Contains(opened.Document.Preview[0][0], ",")) {
			t.Fatal("delimiter override ignored", opened.Document.Preview[0])
		}
		postJSON(t, server.Handler(), "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
	}
	// The existing UTF-8 fixture is not valid UTF-16. Its rejection must now be
	// a decode/record error, not a blanket prohibition of that supported codec.
	wrongEncoding := postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": path, "encodingName": "utf-16le"})
	if wrongEncoding.Code != http.StatusBadRequest || strings.Contains(wrongEncoding.Body.String(), "large-format-unsupported") {
		t.Fatal("invalid input/encoding combination was not distinguished", wrongEncoding.Code, wrongEncoding.Body.String())
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "large.csv")
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = io.Copy(part, file)
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	_ = writer.Close()
	request := httptest.NewRequest(http.MethodPost, "/api/upload-open", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "large-import-unsupported") {
		t.Fatalf("large upload bypass: %s", response.Body.String())
	}
	if _, ok := server.documents.Snapshot("1"); ok {
		t.Fatal("rejected imports created a session")
	}
	server.Close()
	_, err = server.documents.OpenPath(path, docstore.SourceFile, "", csvcore.OpenOptions{})
	if !errors.Is(err, docstore.ErrManagerClosed) {
		t.Fatalf("closed manager accepted admission: %v", err)
	}
}
