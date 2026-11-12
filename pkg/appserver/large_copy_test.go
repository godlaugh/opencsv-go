package appserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeCopyAPIProjectionLimitsAndIdentity(t *testing.T) {
	path := largeAPIFixture(t)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	value := strings.Repeat("\x00", 900000)
	if _, err = file.WriteString("last," + value + "\n"); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	server := largeAPIServer(t)
	opened := decodeLargeOpen(t, postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": path}))
	waitWorkbookReady(t, server, opened.DocumentID, 1, largeAPIRows+2)
	view, err := server.documents.CurrentLargeView(opened.DocumentID, 1)
	if err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"documentId": opened.DocumentID, "generation": 1, "viewVersion": view.ViewVersion,
		"start": largeAPIRows, "count": 1, "columns": []int{0, 9}, "maxBytes": 4}
	response := postJSONResponse(t, server.Handler(), "/api/copy/window", request)
	var window docstore.LargeCopyWindow
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &window) != nil ||
		!reflect.DeepEqual(window.Rows, [][]string{{"last", ""}}) || window.Bytes != 4 || window.SourceRows[0] != largeAPIRows+1 ||
		window.Status.QueryIdentity != view.QueryIdentity || response.Body.Len() > 1024 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(response.Code, response.Body.Len(), window)
	}
	request["columns"], request["maxBytes"] = []int{1}, csvcore.MaxSelectedCellBytes
	response = postJSONResponse(t, server.Handler(), "/api/copy/window", request)
	if response.Code != http.StatusOK || response.Body.Len() <= 4<<20 || response.Body.Len() > 8<<20 ||
		json.Unmarshal(response.Body.Bytes(), &window) != nil || window.Rows[0][0] != value || window.Bytes != int64(len(value)) {
		t.Fatal("complete escaped value did not survive transport", response.Code, response.Body.Len())
	}
	for _, change := range []struct {
		key   string
		value any
	}{
		{"start", -1}, {"start", largeAPIRows + 1}, {"count", 0}, {"count", 161}, {"count", 2},
		{"generation", 0}, {"generation", 2}, {"viewVersion", view.ViewVersion + 1}, {"worksheet", "wrong"}, {"jobId", 5},
		{"columns", []int{}}, {"columns", []int{-1}}, {"columns", []int{0, 0}},
		{"maxBytes", -1}, {"maxBytes", len(value) - 1}, {"maxBytes", csvcore.MaxSelectedCellBytes + 1},
	} {
		original := request[change.key]
		request[change.key] = change.value
		invalid := postJSONResponse(t, server.Handler(), "/api/copy/window", request)
		if invalid.Code != http.StatusBadRequest || strings.Contains(invalid.Body.String(), `"rows":`) {
			t.Fatal("invalid or partial copy escaped", change, invalid.Code, invalid.Body.String())
		}
		if original == nil {
			delete(request, change.key)
		} else {
			request[change.key] = original
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	data, _ := json.Marshal(request)
	cancelled := httptest.NewRecorder()
	server.Handler().ServeHTTP(cancelled, httptest.NewRequest(http.MethodPost, "/api/copy/window", strings.NewReader(string(data))).WithContext(ctx))
	if cancelled.Code != statusClientClosedRequest {
		t.Fatal("cancelled copy was delivered", cancelled.Code)
	}
	if _, err = server.documents.ClearLargeView(opened.DocumentID, 1); err != nil {
		t.Fatal(err)
	}
	if old := postJSONResponse(t, server.Handler(), "/api/copy/window", request); old.Code != http.StatusBadRequest {
		t.Fatal("old view accepted", old.Code)
	}
	oversized := httptest.NewRecorder()
	server.Handler().ServeHTTP(oversized, httptest.NewRequest(http.MethodPost, "/api/copy/window", strings.NewReader(strings.Repeat(" ", 64<<10)+"{}")))
	if oversized.Code != http.StatusBadRequest {
		t.Fatal("unbounded request body", oversized.Code)
	}
	postJSON(t, server.Handler(), "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
	if closed := postJSONResponse(t, server.Handler(), "/api/copy/window", request); closed.Code != http.StatusBadRequest {
		t.Fatal("closed source accepted", closed.Code)
	}
}
