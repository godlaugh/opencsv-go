package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeSortAPICompleteMapAndFailedDelivery(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	decode := func(value, target any) {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil || json.Unmarshal(data, target) != nil {
			t.Fatal(value, err)
		}
	}
	start := map[string]any{"documentId": session.ID, "generation": 1, "options": docstore.LargeSortOptions{Keys: []docstore.SortKey{{Column: 0, Mode: docstore.SortNumber, Descending: true}}}}
	var status docstore.LargeSortStatus
	decode(postJSON(t, server.Handler(), "/api/sort/start", start), &status)
	deadline := time.Now().Add(30 * time.Second)
	for status.State == "running" && time.Now().Before(deadline) {
		decode(postJSON(t, server.Handler(), "/api/sort/status", status.QueryIdentity), &status)
		time.Sleep(time.Millisecond)
	}
	if status.Result == nil || !status.Result.TotalFinal || status.Result.Rows != largeAPIRows {
		t.Fatal(status)
	}
	previous := *status.Result
	for start := 0; start < largeAPIRows; start += 160 {
		var window docstore.LargeViewWindow
		decode(postJSON(t, server.Handler(), "/api/view/window", struct {
			docstore.QueryIdentity
			Start int `json:"start"`
			Count int `json:"count"`
		}{previous.QueryIdentity, start, 160}), &window)
		if len(window.Rows) != min(160, largeAPIRows-start) {
			t.Fatal("incomplete window", start)
		}
		for index, record := range window.Rows {
			want := largeAPIRows - start - index
			if record[0] != strconv.Itoa(want) || window.SourceRows[index] != want {
				t.Fatal("full API oracle", start, index, record)
			}
		}
	}
	decode(postJSON(t, server.Handler(), "/api/sort/cancel", status.QueryIdentity), &status)
	if status.Result == nil || status.State != "ready" {
		t.Fatal("cancel changed a published view", status)
	}
	for _, invalid := range []any{map[string]any{"documentId": session.ID, "generation": 1}, docstore.QueryIdentity{DocumentID: session.ID, Generation: 2, JobID: status.JobID, ViewVersion: status.ViewVersion}} {
		body, _ := json.Marshal(invalid)
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/sort/status", bytes.NewReader(body)))
		if response.Code != http.StatusBadRequest {
			t.Fatal("incomplete identity accepted", response.Code)
		}
	}
	// Failed start delivery cancels the private candidate, not the current view.
	for _, path := range []string{"/api/sort/start", "/api/filter/start"} {
		var body []byte
		if path == "/api/sort/start" {
			body, _ = json.Marshal(map[string]any{"documentId": session.ID, "generation": 1,
				"options": docstore.LargeSortOptions{Keys: []docstore.SortKey{{Column: 0, Mode: docstore.SortNumber}}}})
		} else {
			body, _ = json.Marshal(map[string]any{"documentId": session.ID, "generation": 1,
				"options": docstore.LargeFilterOptions{Mode: "sql", Expression: "CAST(id AS number) >= 99990"}})
		}
		ctx, cancel := context.WithCancel(context.Background())
		response := &searchFailedDelivery{header: make(http.Header), cancel: cancel}
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)).WithContext(ctx))
		cancel()
		var identity docstore.QueryIdentity
		if path == "/api/sort/start" {
			if err := json.Unmarshal(response.data, &status); err != nil {
				t.Fatal(err)
			}
			identity = status.QueryIdentity
		} else {
			var pending docstore.LargeViewStatus
			if err := json.Unmarshal(response.data, &pending); err != nil || pending.PendingSort == nil {
				t.Fatal(pending, err)
			}
			identity = *pending.PendingSort
		}
		cancelled, err := server.documents.LargeSortStatus(identity)
		if err != nil || cancelled.State != "cancelled" || cancelled.Result != nil {
			t.Fatal(cancelled, err)
		}
		current, err := server.documents.CurrentLargeView(session.ID, 1)
		if err != nil || current.QueryIdentity != previous.QueryIdentity || current.Rows != largeAPIRows || current.PendingSort != nil {
			t.Fatal("failed delivery replaced previous view", current, err)
		}
	}
}
