package appserver

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/opencsv/opencsv/internal/appruntime"
	"github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/queryview"
)

func TestMemoryDiagnosticsAreOptInAndReadOnly(t *testing.T) {
	server := New(t.TempDir())
	defer server.Close()
	request := httptest.NewRequest(http.MethodGet, "/api/debug/memory", nil)
	before := httptest.NewRecorder()
	server.Handler().ServeHTTP(before, request)
	if before.Code != http.StatusNotFound {
		t.Fatalf("diagnostics enabled by default: %d", before.Code)
	}
	server.EnableDiagnostics()
	storage := httptest.NewRecorder()
	server.Handler().ServeHTTP(storage, httptest.NewRequest(http.MethodGet, "/api/debug/native-storage", nil))
	if storage.Code != http.StatusNotFound || server.documents.NativeStorageMetrics() != (queryview.NativeStorageMetrics{}) {
		t.Fatal("memory diagnostics enabled native profiling")
	}
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, request)
	var stats memoryDiagnostics
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &stats) != nil {
		t.Fatalf("invalid diagnostics: %d %s", response.Code, response.Body.String())
	}
	if stats.HeapAllocBytes == 0 || stats.HeapInuseBytes < stats.HeapAllocBytes || stats.HeapSysBytes < stats.HeapInuseBytes || stats.SysBytes < stats.HeapSysBytes || stats.Goroutines < 1 {
		t.Fatalf("invalid memory counters: %+v", stats)
	}
	if stats.HeapReleasedBytes > stats.HeapSysBytes || stats.GoManagedBytes != stats.SysBytes-stats.HeapReleasedBytes || stats.Runtime != appruntime.Snapshot() {
		t.Fatalf("invalid runtime accounting: %+v", stats)
	}
	if response.Header().Get("Cache-Control") != "no-store" || response.Body.Len() > 4096 {
		t.Fatal("diagnostics must be uncached and compact")
	}
	post := httptest.NewRecorder()
	server.Handler().ServeHTTP(post, httptest.NewRequest(http.MethodPost, "/api/debug/memory", nil))
	// Unmatched methods use this server's static-file fallback (404).
	if post.Code != http.StatusNotFound {
		t.Fatalf("diagnostics accepted a write method: %d", post.Code)
	}
	if _, exists := server.documents.Snapshot("1"); exists {
		t.Fatal("diagnostics created a document session")
	}
}

func TestNativeStorageDiagnosticsHTTPRetainsClosedQueries(t *testing.T) {
	cache := t.TempDir()
	t.Setenv("TMPDIR", cache)
	server := NewWithNativeStorageDiagnostics(t.TempDir())
	defer server.Close()
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	client := &http.Client{Timeout: 30 * time.Second}
	readMetric := func() queryview.NativeStorageMetrics {
		t.Helper()
		response, err := client.Get(httpServer.URL + "/api/debug/native-storage")
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		data, err := io.ReadAll(io.LimitReader(response.Body, 4097))
		var metric queryview.NativeStorageMetrics
		if err != nil || response.StatusCode != http.StatusOK || len(data) > 4096 ||
			response.Header.Get("Cache-Control") != "no-store" || json.Unmarshal(data, &metric) != nil {
			t.Fatal("invalid diagnostics response", response.Status, string(data), err)
		}
		return metric
	}
	post := func(path string, request, target any) {
		t.Helper()
		body, err := json.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Post(httpServer.URL+path, "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			data, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
			t.Fatal(path, response.Status, string(data))
		}
		if err := json.NewDecoder(response.Body).Decode(target); err != nil {
			t.Fatal(err)
		}
	}
	if readMetric() != (queryview.NativeStorageMetrics{Enabled: true}) {
		t.Fatal("initial metrics are not empty")
	}
	var opened openResponse
	post("/api/open", map[string]any{"path": largeAPIFixture(t)}, &opened)
	var status document.LargeSortStatus
	post("/api/sort/start", map[string]any{"documentId": opened.DocumentID, "generation": opened.LargeRead.Generation,
		"options": document.LargeSortOptions{Keys: []document.SortKey{{Column: 0, Mode: document.SortNumber, Descending: true}}}}, &status)
	deadline := time.Now().Add(30 * time.Second)
	for status.State == "running" && time.Now().Before(deadline) {
		post("/api/sort/status", status.QueryIdentity, &status)
		metric := readMetric()
		if !metric.Enabled || metric.EnginesClosed > metric.EnginesOpened {
			t.Fatal("invalid running metrics", metric)
		}
		time.Sleep(time.Millisecond)
	}
	if status.Result == nil || status.Result.Rows != largeAPIRows || !status.Result.TotalFinal {
		t.Fatal(status)
	}
	metric := readMetric()
	if metric.EnginesOpened != 2 || metric.EnginesClosed != 2 || metric.CaptureErrors != 0 || metric.SumProfileBytes == 0 {
		t.Fatal("sort/map engines were not measured", metric)
	}
	var closed map[string]any
	post("/api/close", map[string]any{"documentId": opened.DocumentID, "force": true}, &closed)
	server.Close()
	if readMetric() != metric {
		t.Fatal("tab/server close lost or double-counted metrics")
	}
	response, err := client.Post(httpServer.URL+"/api/debug/native-storage", "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatal("diagnostics accepts mutation", response.Status)
	}
	if entries, err := os.ReadDir(cache); err != nil || len(entries) != 0 {
		t.Fatal("HTTP workflow retained owned storage", entries, err)
	}
}
