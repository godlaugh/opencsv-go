package appserver

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/bytesource"
	docstore "github.com/opencsv/opencsv/pkg/document"
)

func stageOptions(t *testing.T, server *Server, data []byte, purpose string, complete bool) string {
	t.Helper()
	created := postJSONResponse(t, server.Handler(), "/api/sources", map[string]any{"name": "query.json", "size": len(data), "purpose": purpose})
	if created.Code != http.StatusOK {
		t.Fatal(created.Code, created.Body.String())
	}
	var source bytesource.Status
	if err := json.Unmarshal(created.Body.Bytes(), &source); err != nil {
		t.Fatal(err)
	}
	if complete {
		for offset := 0; offset < len(data); offset += int(bytesource.BlockBytes) {
			end := min(len(data), offset+int(bytesource.BlockBytes))
			response := httptest.NewRecorder()
			server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPut,
				"/api/sources/"+source.ID+"/blocks/"+strconv.Itoa(offset/int(bytesource.BlockBytes)), bytes.NewReader(data[offset:end])))
			if response.Code != http.StatusOK {
				t.Fatal(response.Code, response.Body.String())
			}
		}
	}
	return source.ID
}

func TestQueryOptionsSealedPurposeOwnershipAndExactDecode(t *testing.T) {
	server := largeAPIServer(t)
	value := strings.Repeat("x", 5<<20) + "\u4e2d\U0001f680\n\x00%_"
	data, err := json.Marshal(docstore.LargeFilterOptions{Query: value})
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct {
		name            string
		data            []byte
		complete, valid bool
	}{
		{"full", data, true, true},
		{"unsealed", data, false, false},
		{"unknown", []byte(`{"unknown":true}`), true, false},
		{"trailing", append(append([]byte(nil), data...), []byte(` {}`)...), true, false},
	} {
		t.Run(sample.name, func(t *testing.T) {
			id := stageOptions(t, server, sample.data, "query-options", sample.complete)
			request := httptest.NewRequest(http.MethodPost, "/", nil)
			var options docstore.LargeFilterOptions
			err := server.readQueryOptions(request, id, &options)
			if (err == nil) != sample.valid || (sample.valid && options.Query != value) {
				t.Fatal("literal changed or invalid source accepted", len(options.Query), err)
			}
			if sample.complete {
				if err := server.readQueryOptions(request, id, &options); err == nil {
					t.Fatal("query source consumed twice")
				}
			} else {
				server.sourceMu.Lock()
				source := server.sources[id]
				server.sourceMu.Unlock()
				if source == nil || source.opening {
					t.Fatal("unsealed source lost retry ownership")
				}
				_ = source.data.Close()
			}
		})
	}
	fileID := stageOptions(t, server, []byte(strings.Repeat("x", 11<<20)), "", false)
	var options docstore.LargeFilterOptions
	if err := server.readQueryOptions(httptest.NewRequest(http.MethodPost, "/", nil), fileID, &options); err == nil {
		t.Fatal("file upload consumed as query")
	}
	server.sourceMu.Lock()
	source := server.sources[fileID]
	server.sourceMu.Unlock()
	if source == nil || source.opening {
		t.Fatal("file ownership changed")
	}
	_ = source.data.Close()
}

func TestLargeFilterLiteralPagesAndStagedReplay(t *testing.T) {
	server := largeAPIServer(t)
	opened := decodeLargeOpen(t, postJSONResponse(t, server.Handler(), "/api/open", map[string]any{"path": largeAPIFixture(t)}))
	waitWorkbookReady(t, server, opened.DocumentID, 1, largeAPIRows+1)
	value := strings.Repeat("x", (5<<20)-1) + "\u4e2d\U0001f680\x00\n%_"
	for _, sort := range []bool{false, true} {
		var options any = docstore.LargeFilterOptions{Query: value}
		path := "/api/filter/start"
		if sort {
			path = "/api/sort/start"
			options = docstore.LargeSortOptions{Keys: []docstore.SortKey{{Column: 0}}, Filter: &docstore.LargeFilterOptions{Query: value}}
		}
		data, _ := json.Marshal(options)
		id := stageOptions(t, server, data, "query-options", true)
		// Query staging is not a new document/open route.
		denied := postJSONResponse(t, server.Handler(), "/api/sources/"+id+"/open", map[string]any{})
		if denied.Code != http.StatusConflict {
			t.Fatal(denied.Code)
		}
		response := postJSONResponse(t, server.Handler(), path, map[string]any{"documentId": opened.DocumentID, "generation": 1, "optionsSource": id})
		var identity docstore.QueryIdentity
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &identity) != nil {
			t.Fatal(response.Code, response.Body.String())
		}
		var result strings.Builder
		for offset := 0; offset < len(value); {
			response = postJSONResponse(t, server.Handler(), "/api/filter/literal", map[string]any{"documentId": identity.DocumentID,
				"generation": identity.Generation, "worksheet": identity.Worksheet, "viewVersion": identity.ViewVersion, "jobId": identity.JobID,
				"sort": sort, "offset": offset, "limit": 256 << 10})
			if response.Code != http.StatusOK || response.Body.Len() > 256<<10 || response.Header().Get("X-Query-Bytes") != strconv.Itoa(len(value)) ||
				response.Header().Get("X-Query-Offset") != strconv.Itoa(offset) || response.Body.Len() == 0 {
				t.Fatal(response.Code, response.Body.Len(), response.Header())
			}
			result.Write(response.Body.Bytes())
			offset += response.Body.Len()
		}
		if result.String() != value {
			t.Fatal("paged literal changed")
		}
		if _, err := server.documents.ClearLargeView(opened.DocumentID, 1); err != nil {
			t.Fatal(err)
		}
		if _, _, err := server.documents.ReadLargeFilterLiteral(nil, identity, sort, 0, 100); err == nil {
			t.Fatal("retired predicate accepted")
		}
	}
	deadline := time.Now().Add(time.Second)
	for {
		server.sourceMu.Lock()
		count := len(server.sources)
		server.sourceMu.Unlock()
		if count == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("query sources leaked", count)
		}
		time.Sleep(time.Millisecond)
	}
}
