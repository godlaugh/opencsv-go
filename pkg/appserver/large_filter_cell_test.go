package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeFilterCellAPIBoundedRequestsAndResponses(t *testing.T) {
	path := largeAPIFixture(t)
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	value := strings.Repeat("x", 5<<20) + "unique%_tail"
	for _, row := range []string{"long-1," + value, "long-2,before" + value + "after", "long-3," + strings.Repeat("x", 5<<20) + "different"} {
		if _, err := file.WriteString(row + "\n"); err != nil {
			t.Fatal(err)
		}
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	server := largeAPIServer(t)
	opened := decodeLargeOpen(t, postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": path}))
	waitWorkbookReady(t, server, opened.DocumentID, 1, largeAPIRows+4)
	for _, sort := range []bool{false, true} {
		view, err := server.documents.ClearLargeView(opened.DocumentID, 1)
		if err != nil {
			t.Fatal(err)
		}
		column := 1
		options := docstore.LargeFilterOptions{Mode: "contains", Column: &column,
			QueryCell: &docstore.LargeQueryCell{QueryIdentity: view.QueryIdentity, Row: largeAPIRows, Column: 1}}
		request := map[string]any{"documentId": opened.DocumentID, "generation": 1, "options": options}
		path := "/api/filter/start"
		if sort {
			path = "/api/sort/start"
			request["options"] = docstore.LargeSortOptions{Keys: []docstore.SortKey{{Column: 0, Mode: docstore.SortText, Descending: true}}, Filter: &options}
		}
		body, err := json.Marshal(request)
		if err != nil || len(body) > 1024 {
			t.Fatal("unbounded seed request", len(body), err)
		}
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
		if response.Code != http.StatusOK || response.Body.Len() > 16<<10 || strings.Contains(response.Body.String(), "unique%_tail") {
			t.Fatal(response.Code, response.Body.Len())
		}
		var result docstore.LargeViewStatus
		if sort {
			var status docstore.LargeSortStatus
			if err := json.Unmarshal(response.Body.Bytes(), &status); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(10 * time.Second)
			for status.Result == nil && time.Now().Before(deadline) {
				response = postJSONResponse(t, server.Handler(), "/api/sort/status", status.QueryIdentity)
				if response.Code != http.StatusOK || response.Body.Len() > 16<<10 || json.Unmarshal(response.Body.Bytes(), &status) != nil {
					t.Fatal(response.Code, response.Body.Len())
				}
				if status.State != "running" && status.State != "ready" {
					t.Fatal(status)
				}
				time.Sleep(time.Millisecond)
			}
			if status.Result == nil {
				t.Fatal("sort did not finish")
			}
			result = *status.Result
		} else {
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(10 * time.Second)
			for result.State == "running" && time.Now().Before(deadline) {
				response = postJSONResponse(t, server.Handler(), "/api/view/status", result.QueryIdentity)
				if response.Code != http.StatusOK || response.Body.Len() > 16<<10 || json.Unmarshal(response.Body.Bytes(), &result) != nil {
					t.Fatal(response.Code, response.Body.Len())
				}
				time.Sleep(time.Millisecond)
			}
		}
		if result.State != "ready" || !result.TotalFinal || result.Rows != 2 {
			t.Fatal(result)
		}
		window, err := server.documents.ReadLargeCopyWindow(context.Background(), result.QueryIdentity, 0, 2, []int{0}, 100)
		want := [][]string{{"long-1"}, {"long-2"}}
		if sort {
			want = [][]string{{"long-2"}, {"long-1"}}
		}
		if err != nil || !reflect.DeepEqual(window.Rows, want) {
			t.Fatal(window.Rows, err)
		}
		// The same transient reference cannot be reinterpreted against a later view.
		stale := httptest.NewRecorder()
		server.Handler().ServeHTTP(stale, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
		if stale.Code != http.StatusBadRequest {
			t.Fatal("stale seed admitted", stale.Code)
		}
		current, err := server.documents.CurrentLargeView(opened.DocumentID, 1)
		if err != nil || current.QueryIdentity != result.QueryIdentity {
			t.Fatal("failed seed changed the view", current, err)
		}
	}
}
