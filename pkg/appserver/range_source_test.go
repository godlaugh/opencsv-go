package appserver

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func TestRangeUploadFirstScreenBeforeFullTransfer(t *testing.T) {
	for _, encoding := range []csvcore.EncodingInfo{{Name: csvcore.EncodingUTF8}, {Name: csvcore.EncodingUTF16LE, HasBOM: true}, {Name: csvcore.EncodingUTF16BE}, {Name: csvcore.EncodingLegacySingleByte}} {
		t.Run(string(encoding.Name), func(t *testing.T) {
			path := largeAPIFixture(t)
			if encoding.Name != csvcore.EncodingUTF8 {
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				encoded, err := csvcore.EncodeFromUTF8(raw, encoding)
				if err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(path, encoded, 0600); err != nil {
					t.Fatal(err)
				}
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}
			server := largeAPIServer(t)
			handler := server.Handler()
			created := postJSON(t, handler, "/api/sources", map[string]any{"name": "browser.csv", "size": info.Size()})
			id := created["id"].(string)
			base := "/api/sources/" + id
			openURL := base + "/open"
			if encoding.Name == csvcore.EncodingLegacySingleByte {
				openURL += "?encodingName=latin1"
			}
			opened := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, openURL, nil))
				opened <- response
			}()
			request := getJSON(t, handler, base+"/requests")
			var pending struct {
				Requests []bytesource.Request `json:"requests"`
			}
			encoded, _ := json.Marshal(request)
			if err := json.Unmarshal(encoded, &pending); err != nil || len(pending.Requests) != 1 || pending.Requests[0].Block != 0 {
				t.Fatal("first demand", request, err)
			}
			putBlock := func(block bytesource.Request) {
				t.Helper()
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, httptest.NewRequest(http.MethodPut, fmt.Sprintf("%s/blocks/%d", base, block.Block), io.NewSectionReader(file, block.Offset, block.Length)))
				if response.Code != http.StatusOK {
					t.Fatalf("upload: %d %s", response.Code, response.Body.String())
				}
			}
			putBlock(pending.Requests[0])
			var session openResponse
			select {
			case response := <-opened:
				session = decodeLargeOpen(t, response)
			case <-time.After(5 * time.Second):
				t.Fatal("preview waited for full upload")
			}
			if session.SourceID != id || session.SourceKind != docstore.SourceUpload {
				t.Fatalf("source identity lost: %+v", session)
			}
			if session.Document.Metadata.Encoding.Name != encoding.Name {
				t.Fatal("range encoding lost", session.Document.Metadata.Encoding)
			}
			server.sourceMu.Lock()
			source := server.sources[id]
			server.sourceMu.Unlock()
			if source.data.Status().Sealed || source.data.Status().Received != bytesource.BlockBytes {
				t.Fatal("preview required full transfer", source.data.Status())
			}
			cell := postJSON(t, handler, "/api/cell/page", map[string]any{"documentId": session.DocumentID, "generation": 1,
				"row": 1, "column": 1, "offset": 3, "limit": 7})
			if cell["value"] != "xxxxxxx" || cell["nextOffset"] != float64(10) || cell["more"] != true || source.data.Status().Received != bytesource.BlockBytes {
				t.Fatal("cell page required whole transfer or changed coordinates", cell, source.data.Status())
			}
			retriedSource := postJSON(t, handler, base+"/retry", nil)
			if retriedSource["id"] != id || retriedSource["received"] != float64(bytesource.BlockBytes) {
				t.Fatal("source retry lost published data", retriedSource)
			}
			snapshot, ok := server.documents.Snapshot(session.DocumentID)
			if !ok || snapshot.OriginalPath != "" || snapshot.WorkingPath != "" {
				t.Fatal("browser source acquired a guessed path")
			}
			for !source.data.Status().Sealed {
				response := getAPIResponse(handler, base+"/requests")
				if response.Code != http.StatusOK {
					t.Fatal(response.Body.String())
				}
				if err := json.Unmarshal(response.Body.Bytes(), &pending); err != nil {
					t.Fatal(err)
				}
				for _, block := range pending.Requests {
					putBlock(block)
				}
			}
			waitAPIReady(t, handler, session.DocumentID, 1)
			originalHash, stagedHash := sha256.New(), sha256.New()
			if _, err := io.Copy(originalHash, io.NewSectionReader(file, 0, info.Size())); err != nil {
				t.Fatal(err)
			}
			staged, err := source.data.Open(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			_, hashErr := io.Copy(stagedHash, io.NewSectionReader(staged, 0, info.Size()))
			_ = staged.Close()
			if hashErr != nil || fmt.Sprintf("%x", originalHash.Sum(nil)) != fmt.Sprintf("%x", stagedHash.Sum(nil)) {
				t.Fatal("staged bytes differ", hashErr)
			}
			window := getJSON(t, handler, fmt.Sprintf("/api/window?id=%s&generation=1&start=%d&count=1", session.DocumentID, largeAPIRows))
			if window["rows"].([]any)[0].([]any)[0] != fmt.Sprint(largeAPIRows) {
				t.Fatal("tail differs", window)
			}
			retryURL := "/api/index-retry"
			retryBody := map[string]any{"documentId": session.DocumentID, "generation": 1}
			if encoding.Name == csvcore.EncodingLegacySingleByte {
				retryURL = "/api/index-encoding"
				retryBody["encodingName"] = "windows-1252"
			}
			retry := postJSON(t, handler, retryURL, retryBody)
			if retry["sourceId"] != id {
				t.Fatal("retry changed source identity")
			}
			waitAPIReady(t, handler, session.DocumentID, 2)
			postJSON(t, handler, "/api/close", map[string]any{"documentId": session.DocumentID, "force": true})
			select {
			case <-source.data.Done():
			case <-time.After(time.Second):
				t.Fatal("source not closed with tab")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatal("test source removed", err)
			}
		})
	}
}

func TestRangeSourceCreationStorageErrorCode(t *testing.T) {
	server := New("../../web")
	defer server.Close()
	server.sourceStorage = func(string, int64) (*bytesource.Ranges, error) {
		return nil, fmt.Errorf("%w: %w", bytesource.ErrStorage, os.ErrPermission)
	}
	response := httptest.NewRecorder()
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/sources", strings.NewReader(`{"name":"file.csv","size":12000000}`)))
	var payload struct{ Code string }
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil || response.Code != http.StatusBadRequest || payload.Code != "cache-storage" {
		t.Fatal("source creation lost storage error", response.Code, response.Body.String(), err)
	}
	if len(server.sources) != 0 {
		t.Fatal("failed creation retained a source")
	}
	if code := largeReadErrorCode(errors.New("upload failed")); code != "" {
		t.Fatal("unrelated error classified as storage", code)
	}
}

func TestRangeSourceRetryRequiresAdmittedDocument(t *testing.T) {
	server := New("../../web")
	defer server.Close()
	created := postJSON(t, server.Handler(), "/api/sources", map[string]any{"name": "file.csv", "size": 12000000})
	for id, status := range map[string]int{created["id"].(string): http.StatusConflict, "missing": http.StatusNotFound} {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/sources/"+id+"/retry", nil))
		if response.Code != status {
			t.Fatal(response.Code, response.Body.String())
		}
	}
}

func TestRangeOpenDisconnectReclaimsPendingSource(t *testing.T) {
	server := largeAPIServer(t)
	created := postJSON(t, server.Handler(), "/api/sources", map[string]any{"name": "browser.csv", "size": 20_000_000})
	id := created["id"].(string)
	server.sourceMu.Lock()
	source := server.sources[id]
	server.sourceMu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		server.Handler().ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/sources/"+id+"/open", nil).WithContext(ctx))
	}()
	if _, err := source.data.Next(context.Background()); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("open did not cancel")
	}
	select {
	case <-source.data.Done():
	case <-time.After(time.Second):
		t.Fatal("disconnected source not reclaimed")
	}
}

func TestRangeSourceCreationDeliveryFailureReclaimsSource(t *testing.T) {
	for _, mode := range []string{"write-error", "short-write", "flush-error", "cancel-during-write"} {
		t.Run(mode, func(t *testing.T) {
			server := largeAPIServer(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			writer := &disconnectedWriter{header: make(http.Header), short: mode == "short-write", flush: mode == "flush-error"}
			if mode == "cancel-during-write" {
				writer.cancel = cancel
			}
			request := httptest.NewRequest(http.MethodPost, "/api/sources", strings.NewReader(`{"name":"large.csv","size":20000000}`)).WithContext(ctx)
			server.Handler().ServeHTTP(writer, request)
			server.sourceWorkers.Wait()
			server.sourceMu.Lock()
			remaining := len(server.sources)
			server.sourceMu.Unlock()
			if remaining != 0 {
				t.Fatal("undelivered source remains", remaining)
			}
		})
	}
}
