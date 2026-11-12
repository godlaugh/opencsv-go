package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

// The file stays on disk; only multipart framing is built in memory.
func legacyUploadRequest(t *testing.T, path string) *http.Request {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	var framing bytes.Buffer
	writer := multipart.NewWriter(&framing)
	if _, err := writer.CreateFormFile("file", "imported.csv"); err != nil {
		t.Fatal(err)
	}
	prefix := bytes.Clone(framing.Bytes())
	framing.Reset()
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/upload-open", io.MultiReader(bytes.NewReader(prefix), file, &framing))
	request.Header.Set("Content-Type", writer.FormDataContentType())
	return request
}

func TestLegacyLargeImportsQueryAndRelease(t *testing.T) {
	path := largeAPIFixture(t)
	original := fileDigest(t, path)
	for _, transport := range []string{"stdin", "multipart"} {
		t.Run(transport, func(t *testing.T) {
			scratch := t.TempDir()
			t.Setenv("TMPDIR", scratch)
			server := largeAPIServer(t)
			handler := server.Handler()
			var response *httptest.ResponseRecorder
			kind := docstore.SourceStdin
			if transport == "stdin" {
				response = postJSONResponse(t, handler, "/api/open", map[string]any{"path": path, "sourceKind": "stdin", "displayName": "imported.csv"})
			} else {
				kind = docstore.SourceUpload
				response = httptest.NewRecorder()
				handler.ServeHTTP(response, legacyUploadRequest(t, path))
			}
			opened := decodeLargeOpen(t, response)
			snapshot, ok := server.documents.Snapshot(opened.DocumentID)
			if !ok || snapshot.SourceKind != kind || snapshot.OriginalPath != "" || snapshot.DisplayName != "imported.csv" {
				t.Fatal("import provenance changed", snapshot)
			}
			waitAPIReady(t, handler, opened.DocumentID, 1)
			if fileDigest(t, snapshot.WorkingPath) != original {
				t.Fatal("staged bytes differ from source")
			}
			call := func(route string, input, output any) {
				t.Helper()
				response := postJSONResponse(t, handler, route, input)
				if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), output) != nil {
					t.Fatal(route, response.Code, response.Body.String())
				}
			}
			await := func(check func() bool) {
				t.Helper()
				deadline := time.Now().Add(15 * time.Second)
				for !check() {
					if time.Now().After(deadline) {
						t.Fatal("query did not finish")
					}
					time.Sleep(time.Millisecond)
				}
			}
			var view docstore.LargeViewStatus
			call("/api/filter/start", map[string]any{"documentId": opened.DocumentID, "generation": 1,
				"options": map[string]any{"mode": "sql", "expression": "CAST(id AS number) >= 99980"}}, &view)
			await(func() bool {
				call("/api/view/status", view.QueryIdentity, &view)
				return view.State != "running"
			})
			if !view.TotalFinal || view.Rows != 21 {
				t.Fatal("full-source filter", view)
			}
			var sorted docstore.LargeSortStatus
			call("/api/sort/start", map[string]any{"documentId": opened.DocumentID, "generation": 1,
				"options": docstore.LargeSortOptions{Keys: []docstore.SortKey{{Column: 0, Mode: docstore.SortNumber, Descending: true}}}}, &sorted)
			await(func() bool {
				call("/api/sort/status", sorted.QueryIdentity, &sorted)
				return sorted.State != "running"
			})
			if sorted.Result == nil || !sorted.Result.TotalFinal || sorted.Result.Rows != 21 {
				t.Fatal("filtered sort", sorted)
			}
			var window docstore.LargeViewWindow
			call("/api/view/window", struct {
				docstore.QueryIdentity
				Count int `json:"count"`
			}{sorted.Result.QueryIdentity, 160}, &window)
			if len(window.Rows) != 21 || len(window.SourceRows) != 21 {
				t.Fatal("incomplete filtered output", window)
			}
			for index, record := range window.Rows {
				want := largeAPIRows - index
				if len(record) != 2 || record[0] != strconv.Itoa(want) || record[1] != strings.Repeat("x", 112) || window.SourceRows[index] != want {
					t.Fatal("full result oracle", index, record, window.SourceRows[index])
				}
			}
			var found docstore.SearchStatus
			call("/api/search/start", map[string]any{"documentId": opened.DocumentID, "generation": 1,
				"options": map[string]any{"query": "99980", "wholeCell": true}}, &found)
			await(func() bool {
				call("/api/search/status", found.QueryIdentity, &found)
				return found.State != "running"
			})
			if !found.TotalFinal || found.Matches != 1 || found.ViewVersion != sorted.Result.ViewVersion {
				t.Fatal("current-view tail search", found)
			}
			var page docstore.SearchPage
			call("/api/search/page", struct {
				docstore.QueryIdentity
				Limit int `json:"limit"`
			}{found.QueryIdentity, 1}, &page)
			if len(page.Matches) != 1 || page.Matches[0].Row != 99980 || page.Matches[0].ViewRow == nil || *page.Matches[0].ViewRow != 20 {
				t.Fatal("mapped search result", page)
			}
			call("/api/view/clear", indexControlRequest{DocumentID: opened.DocumentID, Generation: 1}, &view)
			if view.Active || !view.TotalFinal || view.Rows != largeAPIRows {
				t.Fatal("clear did not restore source order", view)
			}
			edit := postJSONResponse(t, handler, "/api/edit", map[string]any{"documentId": opened.DocumentID, "row": 1, "col": 0, "value": "changed"})
			if edit.Code != http.StatusBadRequest || !strings.Contains(edit.Body.String(), "large-file-read-only") {
				t.Fatal("import bypassed source protection", edit.Code, edit.Body.String())
			}
			if fileDigest(t, snapshot.WorkingPath) != original {
				t.Fatal("query workflow modified source")
			}
			postJSON(t, handler, "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
			if kind == docstore.SourceUpload {
				if _, err := os.Stat(snapshot.WorkingPath); !os.IsNotExist(err) {
					t.Fatal("upload staging survived close", err)
				}
			} else if fileDigest(t, path) != original {
				t.Fatal("close modified caller-owned stdin source")
			}
			server.Close()
			entries, err := os.ReadDir(scratch)
			if err != nil || len(entries) != 0 {
				t.Fatal("import workflow leaked scratch", entries, err)
			}
		})
	}
}

type interruptedUploadBody struct {
	io.ReadCloser
	read, stop int
	cancel     context.CancelFunc
	closed     bool
}

func (body *interruptedUploadBody) Read(buffer []byte) (int, error) {
	if body.closed {
		return 0, os.ErrClosed
	}
	if body.read >= body.stop {
		if body.cancel != nil {
			body.cancel()
		} else {
			return 0, io.ErrUnexpectedEOF
		}
	}
	n, err := body.ReadCloser.Read(buffer)
	body.read += n
	return n, err
}

func (body *interruptedUploadBody) Close() error {
	body.closed = true
	return body.ReadCloser.Close()
}

func TestLegacyLargeUploadFailureCleanup(t *testing.T) {
	path := largeAPIFixture(t)
	for _, mode := range []string{"broken-body", "cancel-body", "disconnect", "shutdown"} {
		t.Run(mode, func(t *testing.T) {
			scratch := t.TempDir()
			t.Setenv("TMPDIR", scratch)
			server := largeAPIServer(t)
			request := legacyUploadRequest(t, path)
			ctx, cancel := context.WithCancel(request.Context())
			defer cancel()
			request = request.WithContext(ctx)
			body := &interruptedUploadBody{ReadCloser: request.Body, stop: 1 << 30}
			if mode == "broken-body" || mode == "cancel-body" {
				body.stop = 64 << 10
			}
			if mode == "cancel-body" {
				body.cancel = cancel
			}
			request.Body = body
			var response http.ResponseWriter = httptest.NewRecorder()
			if mode == "disconnect" {
				response = &disconnectedWriter{header: make(http.Header)}
			}
			server.Handler().ServeHTTP(response, request)
			if !body.closed {
				t.Fatal("request body left open")
			}
			if mode == "shutdown" {
				decodeLargeOpen(t, response.(*httptest.ResponseRecorder))
				server.Close()
			} else {
				if _, ok := server.documents.Snapshot("1"); ok {
					t.Fatal("failed upload retained a session")
				}
				if mode == "cancel-body" && (!errors.Is(ctx.Err(), context.Canceled) || body.read > body.stop+(32<<10)) {
					t.Fatal("cancellation drained the remaining upload", body.read, ctx.Err())
				}
			}
			server.sourceMu.Lock()
			owned := len(server.uploads)
			server.sourceMu.Unlock()
			entries, err := os.ReadDir(scratch)
			if err != nil || len(entries) != 0 || owned != 0 {
				t.Fatal("failed/closed upload leaked resources", entries, owned, err)
			}
		})
	}
}
