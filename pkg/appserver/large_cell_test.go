package appserver

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeCellPageAPIBudgetsAndValidation(t *testing.T) {
	path := largeAPIFixture(t)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	value := strings.Repeat("<&>\u2028\x00", 1_000_000) + "long-record-tail"
	if _, err = file.WriteString("last," + value + "\n"); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	server := largeAPIServer(t)
	opened := decodeLargeOpen(t, postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": path}))
	waitWorkbookReady(t, server, opened.DocumentID, 1, largeAPIRows+2)
	request := map[string]any{"documentId": opened.DocumentID, "generation": 1, "row": largeAPIRows + 1, "column": 1, "offset": 0, "limit": 4096}
	response := postJSONResponse(t, server.Handler(), "/api/cell/page", request)
	var page docstore.LargeCellPage
	if response.Code != http.StatusOK || response.Body.Len() > 32<<10 || json.Unmarshal(response.Body.Bytes(), &page) != nil {
		t.Fatal(response.Code, response.Body.Len(), response.Body.String())
	}
	if page.DocumentID != opened.DocumentID || page.Generation != 1 || page.Row != largeAPIRows+1 || page.Column != 1 || page.NextOffset != 4096 || page.TotalBytes != int64(len(value)) || !page.More {
		t.Fatal(page)
	}
	if response.Header().Get("Cache-Control") != "no-store" || strings.Contains(response.Body.String(), `"rows"`) {
		t.Fatal("whole-row or cacheable response", response.Header())
	}
	started := postJSONResponse(t, server.Handler(), "/api/search/start", map[string]any{"documentId": opened.DocumentID, "generation": 1,
		"options": map[string]any{"query": "long-record-tail", "column": 1, "caseSensitive": true}})
	var search docstore.SearchStatus
	if started.Code != http.StatusOK || json.Unmarshal(started.Body.Bytes(), &search) != nil {
		t.Fatal(started.Code, started.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for search.State == "running" && time.Now().Before(deadline) {
		reply := postJSONResponse(t, server.Handler(), "/api/search/status", search.QueryIdentity)
		if reply.Code != http.StatusOK || reply.Body.Len() > 16<<10 || json.Unmarshal(reply.Body.Bytes(), &search) != nil {
			t.Fatal(reply.Code, reply.Body.Len())
		}
		time.Sleep(time.Millisecond)
	}
	if !search.TotalFinal || search.Matches != 1 {
		t.Fatal(search)
	}
	reply := postJSONResponse(t, server.Handler(), "/api/search/page", struct {
		docstore.QueryIdentity
		Offset int64 `json:"offset"`
		Limit  int   `json:"limit"`
	}{search.QueryIdentity, 0, 1})
	var matches docstore.SearchPage
	if reply.Code != http.StatusOK || reply.Body.Len() > 4096 || json.Unmarshal(reply.Body.Bytes(), &matches) != nil || len(matches.Matches) != 1 {
		t.Fatal(reply.Code, reply.Body.Len())
	}
	match := matches.Matches[0]
	if match.Row != largeAPIRows+1 || match.Col != 1 || match.Value != "" || len(match.Ranges) != 1 || match.Ranges[0].Start != 5_000_000 {
		t.Fatal("long-value locator was truncated or serialized", match)
	}
	for _, change := range []struct {
		key   string
		value any
	}{{"generation", 0}, {"generation", 2}, {"row", -1}, {"column", -1}, {"offset", -1}, {"offset", 10_000_000}, {"limit", 1}, {"limit", 4097}} {
		original := request[change.key]
		request[change.key] = change.value
		invalid := postJSONResponse(t, server.Handler(), "/api/cell/page", request)
		if invalid.Code != http.StatusBadRequest {
			t.Fatal(change, invalid.Code, invalid.Body.String())
		}
		request[change.key] = original
	}
	postJSON(t, server.Handler(), "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
	if closed := postJSONResponse(t, server.Handler(), "/api/cell/page", request); closed.Code != http.StatusBadRequest {
		t.Fatal("closed cell session remained readable", closed.Code)
	}
}
