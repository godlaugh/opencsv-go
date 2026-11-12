package appserver

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestEncodingOverrideOpenTransportsAndValidation(t *testing.T) {
	server := largeAPIServer(t)
	handler := server.Handler()
	path := filepath.Join(t.TempDir(), "input.csv")
	data := []byte("id,label\n1,\x80\n")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, transport := range []string{"path", "multipart"} {
		for _, encoding := range []string{"windows-1252", "invalid"} {
			var response *httptest.ResponseRecorder
			if transport == "path" {
				response = postJSONResponse(t, handler, "/api/open", map[string]any{"path": path, "encodingName": encoding})
			} else {
				var body bytes.Buffer
				writer := multipart.NewWriter(&body)
				part, err := writer.CreateFormFile("file", "input.csv")
				if err != nil {
					t.Fatal(err)
				}
				if _, err = part.Write(data); err != nil {
					t.Fatal(err)
				}
				if err = writer.Close(); err != nil {
					t.Fatal(err)
				}
				request := httptest.NewRequest(http.MethodPost, "/api/upload-open?encodingName="+encoding, &body)
				request.Header.Set("Content-Type", writer.FormDataContentType())
				response = httptest.NewRecorder()
				handler.ServeHTTP(response, request)
			}
			if encoding == "invalid" {
				if response.Code != http.StatusBadRequest {
					t.Fatal("invalid encoding accepted", transport, response.Code)
				}
				continue
			}
			var opened openResponse
			if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &opened) != nil {
				t.Fatal(transport, response.Code, response.Body.String())
			}
			if opened.Document.Preview[1][1] != "\u20ac" || opened.Document.Metadata.Encoding.Confidence != 1 {
				t.Fatal(transport, opened.Document)
			}
			postJSON(t, handler, "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
		}
	}
	created := postJSON(t, handler, "/api/sources", map[string]any{"name": "range.csv", "size": 20_000_000})
	base := "/api/sources/" + created["id"].(string)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, base+"/open?encodingName=invalid", nil))
	if response.Code != http.StatusBadRequest {
		t.Fatal("invalid range encoding accepted", response.Code)
	}
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodDelete, base, nil))
	for _, request := range []map[string]any{
		{}, {"documentId": "missing", "generation": 0}, {"documentId": "missing", "generation": 1, "encodingName": "unknown"},
	} {
		if response := postJSONResponse(t, handler, "/api/index-encoding", request); response.Code != http.StatusBadRequest {
			t.Fatal("invalid re-read accepted", request, response.Code)
		}
	}
}

func TestWorkbookRegionValidationBeforeOpeningSource(t *testing.T) {
	server := largeAPIServer(t)
	handler := server.Handler()
	path := filepath.Join(t.TempDir(), "input.csv")
	if err := os.WriteFile(path, []byte("id,name\n1,unchanged\n"), 0600); err != nil {
		t.Fatal(err)
	}
	response := postJSONResponse(t, handler, "/api/open", map[string]any{"path": path, "numberFormatRegion": "unknown"})
	if response.Code != http.StatusBadRequest || !bytes.Contains(response.Body.Bytes(), []byte("unsupported XLSX number format region")) {
		t.Fatal(response.Code, response.Body.String())
	}
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/upload-open?numberFormatRegion=unknown", nil))
	if response.Code != http.StatusBadRequest || !bytes.Contains(response.Body.Bytes(), []byte("unsupported XLSX number format region")) {
		t.Fatal(response.Code, response.Body.String())
	}
	created := postJSON(t, handler, "/api/sources", map[string]any{"name": "region.xlsx", "size": 20_000_000})
	id := created["id"].(string)
	base := "/api/sources/" + id
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, base+"/open?numberFormatRegion=unknown", nil))
	if response.Code != http.StatusBadRequest || !bytes.Contains(response.Body.Bytes(), []byte("unsupported XLSX number format region")) {
		t.Fatal(response.Code, response.Body.String())
	}
	if source := server.sources[id]; source == nil || source.opening || source.opened {
		t.Fatal("invalid region consumed the source")
	}
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodDelete, base, nil))
	opened := postJSON(t, handler, "/api/open", map[string]any{"path": path})
	response = postJSONResponse(t, handler, "/api/index-workbook-region", map[string]any{"documentId": opened["documentId"], "numberFormatRegion": "ja-jp"})
	if response.Code != http.StatusBadRequest || !bytes.Contains(response.Body.Bytes(), []byte("workbook session required")) {
		t.Fatal("CSV accepted workbook reinterpretation", response.Code, response.Body.String())
	}
}
