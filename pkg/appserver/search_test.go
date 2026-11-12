package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestLargeSearchAPICompactPagesAndIdentity(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	start := postJSON(t, server.Handler(), "/api/search/start", map[string]any{"documentId": session.ID, "generation": 1,
		"options": map[string]any{"query": "x"}})
	encoded, _ := json.Marshal(start)
	var status docstore.SearchStatus
	if err = json.Unmarshal(encoded, &status); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for status.State == "running" && time.Now().Before(deadline) {
		response := postJSON(t, server.Handler(), "/api/search/status", status.QueryIdentity)
		encoded, _ = json.Marshal(response)
		if len(encoded) > 2048 {
			t.Fatal("unbounded status", len(encoded))
		}
		if err = json.Unmarshal(encoded, &status); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}
	if !status.TotalFinal || status.Matches != largeAPIRows {
		t.Fatal(status)
	}
	postJSON(t, server.Handler(), "/api/search/cancel", status.QueryIdentity)
	repeated := postJSON(t, server.Handler(), "/api/search/start", map[string]any{"documentId": session.ID, "generation": 1,
		"options": map[string]any{"query": "x", "scope": "view", "cells": []any{}}})
	encoded, _ = json.Marshal(repeated)
	var reused docstore.SearchStatus
	if err := json.Unmarshal(encoded, &reused); err != nil || reused != status {
		t.Fatal("completed HTTP search was not reused after work cancellation", reused, err)
	}
	page := postJSON(t, server.Handler(), "/api/search/page", struct {
		docstore.QueryIdentity
		Offset int64 `json:"offset"`
		Limit  int   `json:"limit"`
	}{status.QueryIdentity, 10001, 2})
	encoded, _ = json.Marshal(page)
	var decoded docstore.SearchPage
	if err = json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Matches[0].Row != 10002 || decoded.Matches[1].Row != 10003 || len(encoded) > 4096 {
		t.Fatal(decoded, len(encoded))
	}
	for _, invalid := range []map[string]any{
		{"documentId": session.ID, "generation": 1, "viewVersion": 1, "jobId": status.JobID + 1, "offset": 0, "limit": 1},
		{"documentId": session.ID, "generation": 1, "viewVersion": 1, "jobId": status.JobID, "offset": 0, "limit": 10000000},
	} {
		body, _ := json.Marshal(invalid)
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/search/page", bytes.NewReader(body)))
		if response.Code == http.StatusOK {
			t.Fatal("invalid query page accepted")
		}
	}
}

func TestLargeSearchFailedDeliveryJoinsWorker(t *testing.T) {
	server := largeAPIServer(t)
	session, err := server.documents.OpenPath(largeAPIFixture(t), docstore.SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"documentId": session.ID, "generation": 1, "options": map[string]any{"query": "x"}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	response := &searchFailedDelivery{header: make(http.Header), cancel: cancel}
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/search/start", bytes.NewReader(body)).WithContext(ctx))
	var identity docstore.SearchStatus
	if err := json.Unmarshal(response.data, &identity); err != nil {
		t.Fatal(err)
	}
	status, err := server.documents.LargeSearchStatus(identity.QueryIdentity)
	if err != nil || status.State == "running" {
		t.Fatal("disconnected search retained work", status, err)
	}
}

type searchFailedDelivery struct {
	header http.Header
	data   []byte
	cancel context.CancelFunc
}

func (w *searchFailedDelivery) Header() http.Header { return w.header }
func (w *searchFailedDelivery) WriteHeader(int)     {}
func (w *searchFailedDelivery) Write(data []byte) (int, error) {
	w.data = bytes.Clone(data)
	w.cancel()
	return len(data), nil
}
