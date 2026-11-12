package appserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeDisplayOpenHeadersAndTransport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "long.csv")
	header := strings.Repeat("header", 2000)
	value := strings.Repeat("<&>\u2028", 900000) + "tail"
	if err := os.WriteFile(path, []byte(header+",value\n1,"+value+"\n2,"+value+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	server := largeAPIServer(t)
	response := postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": path, "hasHeader": true})
	var opened openResponse
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &opened) != nil {
		t.Fatal("open failed", response.Code, response.Body.String())
	}
	if response.Body.Len() > 256<<10 || len(opened.Document.Preview) < 2 || len(opened.Document.PreviewTruncated) != 2 || strings.Contains(response.Body.String(), header) {
		t.Fatal("unbounded/missing preview", response.Body.Len())
	}
	waitWorkbookReady(t, server, opened.DocumentID, 1, 3)
	response = httptest.NewRecorder()
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/window?id="+opened.DocumentID+"&generation=1&start=1&count=160&display=true", nil))
	var window docstore.LargeWindow
	if response.Code != http.StatusOK || response.Body.Len() > 4<<20 || json.Unmarshal(response.Body.Bytes(), &window) != nil || len(window.Rows) != 2 || len(window.TruncatedCells) != 2 {
		t.Fatal(response.Code, response.Body.Len())
	}
	view, err := server.documents.CurrentLargeView(opened.DocumentID, 1)
	if err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"documentId": opened.DocumentID, "generation": 1, "viewVersion": view.ViewVersion, "header": true, "columns": []int{0}, "maxBytes": 1 << 20}
	response = postJSONResponse(t, server.Handler(), "/api/copy/window", request)
	var copy docstore.LargeCopyWindow
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &copy) != nil || len(copy.Rows) != 1 || copy.Rows[0][0] != header || copy.SourceRows[0] != 0 {
		t.Fatal("header copied a display prefix", response.Code)
	}
	request["maxBytes"] = len(header) - 1
	if response := postJSONResponse(t, server.Handler(), "/api/copy/window", request); response.Code != http.StatusBadRequest {
		t.Fatal("header budget bypassed")
	}
	filter, err := server.documents.StartLargeFilter(context.Background(), opened.DocumentID, 1, docstore.LargeFilterOptions{Mode: "sql", Expression: `"` + header + `" = 2`})
	if err != nil {
		t.Fatal("full header no longer resolves", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for filter.State == "running" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
		filter, err = server.documents.LargeViewStatus(filter.QueryIdentity)
		if err != nil {
			t.Fatal(err)
		}
	}
	if !filter.TotalFinal || filter.Rows != 1 {
		t.Fatal("complete header query", filter)
	}
	mapped, err := server.documents.ReadLargeViewDisplayWindow(context.Background(), filter.QueryIdentity, 0, 1)
	if err != nil || len(mapped.Rows) != 1 || mapped.Rows[0][0] != "2" || mapped.SourceRows[0] != 2 {
		t.Fatal("header query mapping", err)
	}
	request["maxBytes"] = 1 << 20
	if response := postJSONResponse(t, server.Handler(), "/api/copy/window", request); response.Code != http.StatusBadRequest {
		t.Fatal("stale header identity accepted")
	}
}
