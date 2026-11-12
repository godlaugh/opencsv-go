package appserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/opencsv/opencsv/internal/appruntime"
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
