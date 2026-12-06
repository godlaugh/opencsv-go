package appserver

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

func workbookAPIBytes(t *testing.T, compressed bool) []byte {
	t.Helper()
	rows := make([][]string, 301)
	rows[0] = []string{"id", "value"}
	for i := 1; i < len(rows); i++ {
		rows[i] = []string{fmt.Sprint(i), "value"}
	}
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{{Name: "Data", Records: rows}, {Name: "Other", Records: [][]string{{"other"}, {"second"}}}})
	if err != nil {
		t.Fatal(err)
	}
	original, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for _, file := range original.File {
		if err := archive.Copy(file); err != nil {
			t.Fatal(err)
		}
	}
	method := uint16(zip.Store)
	if compressed {
		method = zip.Deflate
	}
	padding, err := archive.CreateHeader(&zip.FileHeader{Name: "xl/media/unneeded", Method: method})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = io.Copy(padding, strings.NewReader(strings.Repeat("x", int(docstore.LargeFileThreshold)+1))); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func pumpWorkbookSource(t *testing.T, server *Server, id string, data []byte) func() {
	t.Helper()
	server.sourceMu.Lock()
	source := server.sources[id].data
	server.sourceMu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		for {
			requests, err := source.Next(ctx)
			if err != nil {
				done <- err
				return
			}
			for _, request := range requests {
				if err := source.Write(ctx, request.Block, io.NopCloser(bytes.NewReader(data[request.Offset:request.Offset+request.Length]))); err != nil {
					done <- err
					return
				}
			}
		}
	}()
	stop := sync.OnceFunc(func() { cancel(); <-done })
	t.Cleanup(stop)
	return stop
}

func decodeWorkbookOpen(t *testing.T, response *httptest.ResponseRecorder) openResponse {
	t.Helper()
	var session openResponse
	if response.Code != http.StatusOK {
		t.Fatalf("open: %d %s", response.Code, response.Body.String())
	}
	if err := json.Unmarshal(response.Body.Bytes(), &session); err != nil {
		t.Fatal(err)
	}
	if session.LargeRead == nil || session.Document.Preview[0][0] != "id" {
		t.Fatal(session)
	}
	return session
}

func waitWorkbookReady(t *testing.T, server *Server, id string, generation uint64, rows int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		status, err := server.documents.IndexStatus(id)
		if err != nil {
			t.Fatal(err)
		}
		if status.State == "ready" {
			if status.Generation != generation || !status.TotalRowsFinal || status.IndexedRows != rows || status.ProcessedWorkBytes != status.WorkBytes {
				t.Fatal(status)
			}
			return
		}
		if status.State == "failed" {
			t.Fatal(status)
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("worksheet did not finish")
}

func TestRangeWorkbookOpenAndSwitchPreserveSource(t *testing.T) {
	data := workbookAPIBytes(t, false)
	server := largeAPIServer(t)
	handler := server.Handler()
	created := postJSON(t, handler, "/api/sources", map[string]any{"name": "browser.xlsx", "size": len(data)})
	id := created["id"].(string)
	server.sourceMu.Lock()
	source := server.sources[id].data
	server.sourceMu.Unlock()
	pumpWorkbookSource(t, server, id, data)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/sources/"+id+"/open", nil))
	session := decodeWorkbookOpen(t, response)
	if session.SourceID != id || session.SourceKind != docstore.SourceUpload {
		t.Fatal(session)
	}
	waitWorkbookReady(t, server, session.DocumentID, 1, 301)
	if source.Status().Sealed || source.Status().Received >= int64(len(data)) {
		t.Fatal("unrelated ZIP parts transferred", source.Status())
	}
	switched := postJSON(t, handler, "/api/worksheet", map[string]any{"documentId": session.DocumentID, "generation": 1, "sheetIndex": 2})
	if switched["sourceId"] != id || switched["documentId"] != session.DocumentID {
		t.Fatal(switched)
	}
	waitWorkbookReady(t, server, session.DocumentID, 2, 2)
	window := getJSON(t, handler, fmt.Sprintf("/api/window?id=%s&generation=2&start=0&count=2", session.DocumentID))
	if window["rows"].([]any)[0].([]any)[0] != "other" {
		t.Fatal(window)
	}
	stale := getAPIResponse(handler, fmt.Sprintf("/api/window?id=%s&generation=1&start=0&count=1", session.DocumentID))
	if stale.Code == http.StatusOK {
		t.Fatal("old generation accepted")
	}
	postJSON(t, handler, "/api/close", map[string]any{"documentId": session.DocumentID, "force": true})
	select {
	case <-source.Done():
	case <-time.After(time.Second):
		t.Fatal("source leaked")
	}
}

func TestMultipartExpandedWorkbookOwnsAndReleasesStaging(t *testing.T) {
	data := workbookAPIBytes(t, true)
	if len(data) >= int(docstore.LargeFileThreshold) {
		t.Fatal("fixture should be a compressed small upload")
	}
	for _, closeServer := range []bool{false, true} {
		t.Run(fmt.Sprint(closeServer), func(t *testing.T) {
			server := largeAPIServer(t)
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			part, err := writer.CreateFormFile("file", "compressed.xlsx")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = part.Write(data); err != nil {
				t.Fatal(err)
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest(http.MethodPost, "/api/upload-open", &body)
			request.Header.Set("Content-Type", writer.FormDataContentType())
			response := httptest.NewRecorder()
			server.Handler().ServeHTTP(response, request)
			session := decodeWorkbookOpen(t, response)
			if session.LargeRead == nil {
				t.Fatal("expanded workbook was materialized")
			}
			snapshot, _ := server.documents.Snapshot(session.DocumentID)
			if snapshot.OriginalPath != "" {
				t.Fatal("upload masquerades as local save target")
			}
			server.sourceMu.Lock()
			dir := server.uploads[session.DocumentID]
			server.sourceMu.Unlock()
			if dir == "" {
				t.Fatal("unowned upload")
			}
			if closeServer {
				server.Close()
			} else {
				postJSON(t, server.Handler(), "/api/close", map[string]any{"documentId": session.DocumentID, "force": true})
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Fatal("staging leaked", dir, err)
			}
		})
	}
}

func TestWorkbookSwitchResponseDisconnectStopsNewGeneration(t *testing.T) {
	data := workbookAPIBytes(t, false)
	server := largeAPIServer(t)
	created := postJSON(t, server.Handler(), "/api/sources", map[string]any{"name": "book.xlsx", "size": len(data)})
	id := created["id"].(string)
	pumpWorkbookSource(t, server, id, data)
	opened := httptest.NewRecorder()
	server.Handler().ServeHTTP(opened, httptest.NewRequest(http.MethodPost, "/api/sources/"+id+"/open", nil))
	session := decodeWorkbookOpen(t, opened)
	body, _ := json.Marshal(map[string]any{"documentId": session.DocumentID, "generation": 1, "sheetIndex": 2})
	response := &failedWorkbookDelivery{ResponseRecorder: httptest.NewRecorder()}
	server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/worksheet", bytes.NewReader(body)))
	snapshot, ok := server.documents.Snapshot(session.DocumentID)
	if !ok || snapshot.LargeRead.Generation != 2 || snapshot.LargeRead.State == "indexing" || snapshot.LargeRead.State == "queued" {
		t.Fatal(snapshot)
	}
}

type failedWorkbookDelivery struct{ *httptest.ResponseRecorder }

func (writer *failedWorkbookDelivery) Write(data []byte) (int, error) { return 0, io.ErrClosedPipe }

func TestCloseInterruptsWorksheetSwitchWaitingForRange(t *testing.T) {
	data, err := xlsx.EncodeWorkbookSheets([]xlsx.WorkbookSheet{
		{Name: "Data", Records: [][]string{{"id"}, {"1"}}},
		{Name: "Other", Records: [][]string{{"id"}, {"2"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	original, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	var other *zip.File
	for _, part := range original.File {
		if part.Name == "xl/worksheets/sheet2.xml" {
			other = part
			continue
		}
		if err := archive.Copy(part); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"before", "after"} {
		padding, err := archive.CreateHeader(&zip.FileHeader{Name: "xl/media/" + name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(padding, strings.Repeat("x", 5<<20)); err != nil {
			t.Fatal(err)
		}
		if name == "before" {
			input, err := other.Open()
			if err != nil {
				t.Fatal(err)
			}
			body, err := io.ReadAll(input)
			_ = input.Close()
			if err != nil {
				t.Fatal(err)
			}
			// Header discovery may fetch the first block. Keep the data tail in
			// a different block so switching still exercises an unserved range.
			body = bytes.Replace(body, []byte("</row>"), []byte("</row><!--"+strings.Repeat("x", 5<<20)+"-->"), 1)
			output, err := archive.CreateHeader(&zip.FileHeader{Name: other.Name, Method: zip.Store})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := output.Write(body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	data = buffer.Bytes()
	server := largeAPIServer(t)
	created := postJSON(t, server.Handler(), "/api/sources", map[string]any{"name": "book.xlsx", "size": len(data)})
	id := created["id"].(string)
	stopPump := pumpWorkbookSource(t, server, id, data)
	opened := httptest.NewRecorder()
	server.Handler().ServeHTTP(opened, httptest.NewRequest(http.MethodPost, "/api/sources/"+id+"/open", nil))
	session := decodeWorkbookOpen(t, opened)
	waitWorkbookReady(t, server, session.DocumentID, 1, 2)
	stopPump()
	body, _ := json.Marshal(map[string]any{"documentId": session.DocumentID, "generation": 1, "sheetIndex": 2})
	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/worksheet", bytes.NewReader(body)))
		finished <- response
	}()
	server.sourceMu.Lock()
	source := server.sources[id].data
	server.sourceMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	requests, err := source.Next(ctx)
	if err != nil || len(requests) != 1 || requests[0].Block != 2 {
		t.Fatal("switch did not await uncached sheet", requests, err)
	}
	closed := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		body, _ := json.Marshal(map[string]any{"documentId": session.DocumentID, "force": true})
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/close", bytes.NewReader(body)))
		closed <- response
	}()
	select {
	case response := <-closed:
		if response.Code != http.StatusOK {
			t.Fatal(response.Body.String())
		}
	case <-time.After(time.Second):
		_ = source.Close()
		t.Fatal("close waited for missing browser bytes")
	}
	select {
	case response := <-finished:
		if response.Code == http.StatusOK {
			t.Fatal("closed switch published")
		}
	case <-time.After(time.Second):
		t.Fatal("switch worker leaked")
	}
}
