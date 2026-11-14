package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeViewAPIMapsRowsAndSearchesCurrentView(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	started := postJSON(t, server.Handler(), "/api/filter/start", map[string]any{"documentId": session.ID, "generation": 1,
		"options": map[string]any{"mode": "sql", "expression": "CAST(id AS number) >= 99980"}})
	decode := func(input any, output any) {
		t.Helper()
		data, err := json.Marshal(input)
		if err != nil || json.Unmarshal(data, output) != nil {
			t.Fatal(input, err)
		}
	}
	var status docstore.LargeViewStatus
	decode(started, &status)
	deadline := time.Now().Add(5 * time.Second)
	for status.State == "running" && time.Now().Before(deadline) {
		decode(postJSON(t, server.Handler(), "/api/view/status", struct {
			docstore.QueryIdentity
			WaitForMs int `json:"waitForMs"`
		}{status.QueryIdentity, 200}), &status)
		time.Sleep(time.Millisecond)
	}
	if !status.Active || !status.TotalFinal || status.Rows != 21 {
		t.Fatal(status)
	}
	windowReply := postJSON(t, server.Handler(), "/api/view/window", struct {
		docstore.QueryIdentity
		Start int `json:"start"`
		Count int `json:"count"`
	}{status.QueryIdentity, 19, 10})
	var window docstore.LargeViewWindow
	decode(windowReply, &window)
	if len(window.Rows) != 2 || window.Rows[0][0] != "99999" || window.SourceRows[1] != 100000 || window.TotalRows != 21 {
		t.Fatal(window)
	}
	var search docstore.SearchStatus
	decode(postJSON(t, server.Handler(), "/api/search/start", map[string]any{"documentId": session.ID, "generation": 1,
		"options": map[string]any{"query": "x"}}), &search)
	deadline = time.Now().Add(5 * time.Second)
	for search.State == "running" && time.Now().Before(deadline) {
		decode(postJSON(t, server.Handler(), "/api/search/status", search.QueryIdentity), &search)
		time.Sleep(time.Millisecond)
	}
	if search.Matches != 21 || !search.TotalFinal || search.ViewVersion != status.ViewVersion {
		t.Fatal(search)
	}
	pageReply := postJSON(t, server.Handler(), "/api/search/page", struct {
		docstore.QueryIdentity
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}{search.QueryIdentity, 20, 1})
	var page docstore.SearchPage
	decode(pageReply, &page)
	if len(page.Matches) != 1 || page.Matches[0].Row != 100000 || page.Matches[0].ViewRow == nil || *page.Matches[0].ViewRow != 20 {
		t.Fatal(page)
	}
	var reused docstore.LargeViewStatus
	decode(postJSON(t, server.Handler(), "/api/filter/start", map[string]any{"documentId": session.ID, "generation": 1,
		"options": map[string]any{"mode": "sql", "expression": "CAST(id AS number) >= 99980"}}), &reused)
	if reused.QueryIdentity != status.QueryIdentity || reused.State != "ready" || reused.Rows != 21 || !reused.TotalFinal {
		t.Fatal("HTTP repeat replaced the completed filter", reused)
	}
	if _, err := server.documents.LargeSearchStatus(search.QueryIdentity); !errors.Is(err, docstore.ErrQueryIdentity) {
		t.Fatal("repeat retained the previous view search", err)
	}
	snapshot, ok := server.documents.Snapshot(session.ID)
	if !ok || snapshot.LargeView == nil || snapshot.LargeView.Rows != 21 || snapshot.LargeView.QueryIdentity != status.QueryIdentity {
		t.Fatal(snapshot)
	}
	var cleared docstore.LargeViewStatus
	decode(postJSON(t, server.Handler(), "/api/view/clear", indexControlRequest{DocumentID: session.ID, Generation: 1}), &cleared)
	if cleared.Active || cleared.Rows != largeAPIRows || cleared.ViewVersion <= status.ViewVersion {
		t.Fatal(cleared)
	}
	for _, invalid := range []any{status.QueryIdentity, map[string]any{"documentId": session.ID, "generation": 2, "viewVersion": cleared.ViewVersion}} {
		data, _ := json.Marshal(invalid)
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/view/status", bytes.NewReader(data)))
		if response.Code != http.StatusBadRequest {
			t.Fatal("stale identity accepted", response.Code)
		}
	}
}

func TestLargeViewStatusWaitAPIValidation(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	status, err := server.documents.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	encode := func(value any) []byte {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	waitRequest := func(value any) []byte {
		return encode(struct {
			docstore.QueryIdentity
			WaitForMs any `json:"waitForMs"`
		}{status.QueryIdentity, value})
	}
	for _, value := range []any{-1, 1001, 1.5, json.Number("9223372036854775807"), json.Number("9223372036854775808"), "200", true} {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/view/status", bytes.NewReader(waitRequest(value))))
		if response.Code != http.StatusBadRequest {
			t.Fatal(value, response.Code, response.Body.String())
		}
	}
	identity := encode(status.QueryIdentity)
	for _, body := range [][]byte{identity, waitRequest(0), waitRequest(1000)} {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/view/status", bytes.NewReader(body)))
		if response.Code != http.StatusOK {
			t.Fatal(response.Code, response.Body.String())
		}
	}
	unknown := struct {
		docstore.QueryIdentity
		Extra int `json:"extra"`
	}{status.QueryIdentity, 1}
	oversized := status.QueryIdentity
	oversized.Worksheet = strings.Repeat("x", 4096)
	for _, body := range [][]byte{encode(unknown), encode(oversized)} {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/view/status", bytes.NewReader(body)))
		if response.Code != http.StatusBadRequest {
			t.Fatal("unknown/oversized request accepted", response.Code)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/view/status", bytes.NewReader(identity)).WithContext(ctx))
	if response.Code != statusClientClosedRequest {
		t.Fatal(response.Code, response.Body.String())
	}
}

func TestLargeFilterFailedResponseJoinsWorker(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"documentId": session.ID, "generation": 1, "options": map[string]any{"query": "x"}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	response := &searchFailedDelivery{header: make(http.Header), cancel: cancel}
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/filter/start", bytes.NewReader(body)).WithContext(ctx))
	var identity docstore.LargeViewStatus
	if err := json.Unmarshal(response.data, &identity); err != nil {
		t.Fatal(err)
	}
	status, err := server.documents.LargeViewStatus(identity.QueryIdentity)
	if err != nil || status.State == "running" {
		t.Fatal(status, err)
	}
}
