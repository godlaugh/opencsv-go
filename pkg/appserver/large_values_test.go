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

func TestLargeValuesAPIAndFailedDelivery(t *testing.T) {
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
	var status docstore.LargeValuesStatus
	decode(postJSON(t, server.Handler(), "/api/values/start", map[string]any{"documentId": session.ID, "generation": 1, "column": 0}), &status)
	deadline := time.Now().Add(60 * time.Second)
	for status.State == "running" && time.Now().Before(deadline) {
		decode(postJSON(t, server.Handler(), "/api/values/status", status.QueryIdentity), &status)
		time.Sleep(time.Millisecond)
	}
	if !status.TotalFinal || status.Distinct != largeAPIRows {
		t.Fatal(status)
	}
	var page docstore.LargeValuesPage
	decode(postJSON(t, server.Handler(), "/api/values/page", struct {
		docstore.QueryIdentity
		After int64  `json:"after"`
		Limit int    `json:"limit"`
		Query string `json:"query"`
	}{status.QueryIdentity, 99997, 10, "99999"}), &page)
	if len(page.Values) != 1 || page.Values[0].Value != "99999" || page.Values[0].Count != 1 || page.HasMore {
		t.Fatal(page)
	}
	decode(postJSON(t, server.Handler(), "/api/values/cancel", status.QueryIdentity), &status)
	if status.State != "ready" || !status.TotalFinal {
		t.Fatal("completed values changed on cancel", status)
	}
	postJSON(t, server.Handler(), "/api/values/close", status.QueryIdentity)
	if _, err := server.documents.LargeValuesStatus(status.QueryIdentity); err == nil {
		t.Fatal("closed index retained")
	}
	body, _ := json.Marshal(map[string]any{"documentId": session.ID, "generation": 1, "column": 0})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	response := &searchFailedDelivery{header: make(http.Header), cancel: cancel}
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/values/start", bytes.NewReader(body)).WithContext(ctx))
	if err := json.Unmarshal(response.data, &status); err != nil {
		t.Fatal(err)
	}
	if _, err := server.documents.LargeValuesStatus(status.QueryIdentity); err == nil {
		t.Fatal("failed delivery retained column-value job")
	}
}
