package appserver

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestStaticAssetsMissingFavicon(t *testing.T) {
	webDir := t.TempDir()
	handler := newStaticAssetHandler(webDir)
	check := func(method, path string, status int, body string) {
		t.Helper()
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		if rec.Code != status || (status != http.StatusNotFound && rec.Body.String() != body) {
			t.Fatalf("%s %s: got %d %q, want %d %q", method, path, rec.Code, rec.Body.String(), status, body)
		}
	}
	check(http.MethodGet, "/favicon.ico", http.StatusNoContent, "")
	check(http.MethodHead, "/favicon.ico", http.StatusNoContent, "")
	check(http.MethodGet, "/other/favicon.ico", http.StatusNotFound, "")
	check(http.MethodGet, "/missing.js", http.StatusNotFound, "")
	if err := os.WriteFile(filepath.Join(webDir, "favicon.ico"), []byte("icon"), 0o600); err != nil {
		t.Fatal(err)
	}
	check(http.MethodGet, "/favicon.ico", http.StatusOK, "icon")
}

func TestStaticAssetsGzipETagAndReload(t *testing.T) {
	webDir := t.TempDir()
	body := strings.Repeat("console.log('opencsv-static-cache');\n", 120)
	jsPath := filepath.Join(webDir, "app.js")
	if err := os.WriteFile(jsPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html><html><body>ok</body></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := New(webDir)
	defer server.Close()

	// 1. Gzipped fetch with strong ETag.
	req := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	req.Header.Set("Accept-Encoding", "gzip, deflate")
	rec := httptest.NewRecorder()
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding, got %q", rec.Header().Get("Content-Encoding"))
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected non-empty ETag")
	}
	if rec.Body.Len() >= len(body) {
		t.Fatalf("expected compressed payload smaller than raw (%d >= %d)", rec.Body.Len(), len(body))
	}
	zr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := io.ReadAll(zr)
	_ = zr.Close()
	if err != nil || string(decoded) != body {
		t.Fatalf("gzip payload mismatch: err=%v len=%d", err, len(decoded))
	}

	// 2. If-None-Match returns 304 with empty body.
	req304 := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	req304.Header.Set("Accept-Encoding", "gzip")
	req304.Header.Set("If-None-Match", etag)
	rec304 := httptest.NewRecorder()
	server.Handler().ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified || rec304.Body.Len() != 0 {
		t.Fatalf("expected 304 empty body, got code=%d len=%d", rec304.Code, rec304.Body.Len())
	}

	// 3. File edit invalidates ETag immediately.
	updated := body + "// updated\n"
	if err := os.WriteFile(jsPath, []byte(updated), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(jsPath, future, future)
	reqReload := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	reqReload.Header.Set("If-None-Match", etag)
	recReload := httptest.NewRecorder()
	server.Handler().ServeHTTP(recReload, reqReload)
	if recReload.Code != http.StatusOK || recReload.Header().Get("ETag") == etag || recReload.Body.String() != updated {
		t.Fatalf("expected fresh 200 with new ETag after file update, got code=%d etag=%q", recReload.Code, recReload.Header().Get("ETag"))
	}

	// 4. Path traversal is rejected.
	reqTraversal := httptest.NewRequest(http.MethodGet, "/../etc/passwd", nil)
	recTraversal := httptest.NewRecorder()
	newStaticAssetHandler(webDir).ServeHTTP(recTraversal, reqTraversal)
	if recTraversal.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for traversal, got %d", recTraversal.Code)
	}
}

func TestPreencodedCommandsAndHealthEndpoints(t *testing.T) {
	server := New(t.TempDir())
	defer server.Close()

	healthRec := httptest.NewRecorder()
	server.Handler().ServeHTTP(healthRec, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if healthRec.Code != http.StatusOK || !strings.Contains(healthRec.Body.String(), `"ok"`) {
		t.Fatalf("unexpected health response: code=%d body=%q", healthRec.Code, healthRec.Body.String())
	}

	cmdReq := httptest.NewRequest(http.MethodGet, "/api/commands", nil)
	cmdReq.Header.Set("Accept-Encoding", "gzip")
	cmdRec := httptest.NewRecorder()
	server.Handler().ServeHTTP(cmdRec, cmdReq)
	if cmdRec.Code != http.StatusOK || cmdRec.Header().Get("Content-Encoding") != "gzip" || cmdRec.Header().Get("ETag") == "" {
		t.Fatalf("expected gzipped commands with ETag, got code=%d enc=%q etag=%q",
			cmdRec.Code, cmdRec.Header().Get("Content-Encoding"), cmdRec.Header().Get("ETag"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(cmdRec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Commands []map[string]any `json:"commands"`
	}
	if err := json.NewDecoder(zr).Decode(&payload); err != nil || len(payload.Commands) == 0 {
		t.Fatalf("expected non-empty commands payload, len=%d err=%v", len(payload.Commands), err)
	}
	_ = zr.Close()

	cmd304Req := httptest.NewRequest(http.MethodGet, "/api/commands", nil)
	cmd304Req.Header.Set("If-None-Match", cmdRec.Header().Get("ETag"))
	cmd304Rec := httptest.NewRecorder()
	server.Handler().ServeHTTP(cmd304Rec, cmd304Req)
	if cmd304Rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for matching commands ETag, got %d", cmd304Rec.Code)
	}
}

func TestPersistentCacheHTTPEndpointsAndCrossRestartReopen(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	csvPath := filepath.Join(dir, "large.csv")
	file, err := os.Create(csvPath)
	if err != nil {
		t.Fatal(err)
	}
	bw := bufio.NewWriterSize(file, 256<<10)
	_, _ = bw.WriteString("id,bucket,payload\n")
	for i := 0; i < 180000; i++ {
		fmt.Fprintf(bw, "%d,bucket-%02d,record-padding-abcdefghijklmnopqrstuvwxyz-%06d\n", i, i%10, i)
	}
	_ = bw.Flush()
	_ = file.Close()

	cache1, err := docstore.NewPersistentCache(cacheDir, 256<<20)
	if err != nil {
		t.Fatal(err)
	}
	s1 := New(t.TempDir())
	s1.SetPersistentCache(cache1)
	openBody, _ := json.Marshal(map[string]any{"path": csvPath, "previewRows": 160})
	openRec1 := httptest.NewRecorder()
	s1.Handler().ServeHTTP(openRec1, httptest.NewRequest(http.MethodPost, "/api/open", bytes.NewReader(openBody)))
	if openRec1.Code != http.StatusOK {
		t.Fatalf("open 1 failed: %d %s", openRec1.Code, openRec1.Body.String())
	}
	var opened1 openResponse
	if err := json.Unmarshal(openRec1.Body.Bytes(), &opened1); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		rec := httptest.NewRecorder()
		s1.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/index-status?id="+opened1.DocumentID, nil))
		var st docstore.LargeReadStatus
		_ = json.Unmarshal(rec.Body.Bytes(), &st)
		if st.State == "ready" && st.TotalRowsFinal {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	s1.Close()

	// Restart into server #2 backed by the same cacheDir.
	cache2, err := docstore.NewPersistentCache(cacheDir, 256<<20)
	if err != nil {
		t.Fatal(err)
	}
	s2 := New(t.TempDir())
	defer s2.Close()
	s2.SetPersistentCache(cache2)
	openRec2 := httptest.NewRecorder()
	s2.Handler().ServeHTTP(openRec2, httptest.NewRequest(http.MethodPost, "/api/open", bytes.NewReader(openBody)))
	if openRec2.Code != http.StatusOK {
		t.Fatalf("open 2 failed: %d %s", openRec2.Code, openRec2.Body.String())
	}
	var opened2 openResponse
	if err := json.Unmarshal(openRec2.Body.Bytes(), &opened2); err != nil {
		t.Fatal(err)
	}
	if opened2.LargeRead == nil || opened2.LargeRead.State != "ready" || !opened2.LargeRead.TotalRowsFinal || opened2.LargeRead.IndexedRows != 180001 {
		t.Fatalf("expected immediate cached open on restart, got %+v", opened2.LargeRead)
	}
	statusRec := httptest.NewRecorder()
	s2.Handler().ServeHTTP(statusRec, httptest.NewRequest(http.MethodGet, "/api/cache/status", nil))
	var cacheStatus map[string]any
	if err := json.Unmarshal(statusRec.Body.Bytes(), &cacheStatus); err != nil || cacheStatus["enabled"] != true || cacheStatus["pinned"].(float64) < 1 {
		t.Fatalf("unexpected cache status: %s (err=%v)", statusRec.Body.String(), err)
	}
	// Close document so cache entry unpins, then clear via HTTP.
	closeBody, _ := json.Marshal(map[string]any{"documentId": opened2.DocumentID, "force": true})
	closeRec := httptest.NewRecorder()
	s2.Handler().ServeHTTP(closeRec, httptest.NewRequest(http.MethodPost, "/api/close", bytes.NewReader(closeBody)))
	clearRec := httptest.NewRecorder()
	s2.Handler().ServeHTTP(clearRec, httptest.NewRequest(http.MethodPost, "/api/cache/clear", nil))
	if err := json.Unmarshal(clearRec.Body.Bytes(), &cacheStatus); err != nil || cacheStatus["entries"].(float64) != 0 {
		t.Fatalf("expected empty cache after clear, got %s (err=%v)", clearRec.Body.String(), err)
	}
}
