//go:build opencsv_browser_test

package appserver

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

type browserOffsetPlan struct {
	Path       string `json:"path"`
	Kind       string `json:"kind,omitempty"`
	AfterBytes int64  `json:"afterBytes"`
	Failure    string `json:"failure"`
	Block      *int64 `json:"block,omitempty"`
	Stage      string `json:"stage,omitempty"`
}

type browserOffsetProbe struct {
	browserOffsetPlan
	ID             int                                   `json:"id"`
	Started        bool                                  `json:"started"`
	Failed         bool                                  `json:"failed"`
	Closed         bool                                  `json:"closed"`
	Removed        bool                                  `json:"removed"`
	Bytes          int64                                 `json:"bytes"`
	Writes         int                                   `json:"writes"`
	NativeClosed   bool                                  `json:"nativeClosed,omitempty"`
	ScratchBytes   int64                                 `json:"scratchBytes,omitempty"`
	Resolved       bool                                  `json:"resolved,omitempty"`
	RecoveryWrites int                                   `json:"recoveryWrites,omitempty"`
	CreationFiles  int                                   `json:"creationFiles,omitempty"`
	Permission     *queryview.BrowserTestPermissionState `json:"permission,omitempty"`
}

type browserOffsetFault struct {
	mu    sync.Mutex
	probe browserOffsetProbe
	file  *os.File
	dir   string
	files []*os.File
}

func (fault *browserOffsetFault) Write(p []byte) (int, error) {
	fault.mu.Lock()
	defer fault.mu.Unlock()
	fault.probe.Writes++
	size := min(int64(len(p)), max(0, fault.probe.AfterBytes-fault.probe.Bytes))
	n, err := fault.file.Write(p[:size])
	fault.probe.Bytes += int64(n)
	if err != nil || n == len(p) {
		return n, err
	}
	fault.probe.Failed = true
	err = syscall.ENOSPC
	if fault.probe.Failure == "permission" {
		err = syscall.EACCES
	}
	return n, &os.PathError{Op: "write", Path: fault.file.Name(), Err: err}
}

func (fault *browserOffsetFault) WriteAt(p []byte, offset int64) (int, error) {
	fault.mu.Lock()
	defer fault.mu.Unlock()
	block := offset / bytesource.BlockBytes
	if fault.probe.Kind == "source-bitmap" {
		block = offset
	}
	if fault.probe.Block != nil && block != *fault.probe.Block {
		return fault.file.WriteAt(p, offset)
	}
	if fault.probe.Resolved {
		fault.probe.RecoveryWrites++
		return fault.file.WriteAt(p, offset)
	}
	fault.probe.Writes++
	size := min(int64(len(p)), max(0, fault.probe.AfterBytes-fault.probe.Bytes))
	n, err := fault.file.WriteAt(p[:size], offset)
	fault.probe.Bytes += int64(n)
	if err != nil || n == len(p) {
		return n, err
	}
	fault.probe.Failed = true
	err = syscall.ENOSPC
	if fault.probe.Failure == "permission" {
		err = syscall.EACCES
	}
	return n, &os.PathError{Op: "write", Path: fault.file.Name(), Err: err}
}

func (fault *browserOffsetFault) snapshot() browserOffsetProbe {
	fault.mu.Lock()
	defer fault.mu.Unlock()
	probe := fault.probe
	if fault.file != nil {
		_, err := fault.file.Stat()
		probe.Closed = errors.Is(err, os.ErrClosed)
	}
	if fault.dir != "" {
		_, err := os.Stat(fault.dir)
		probe.Removed = errors.Is(err, os.ErrNotExist)
	}
	if probe.Kind == "source-create" && probe.Started {
		probe.Closed = true
		for _, file := range fault.files {
			_, err := file.Stat()
			probe.Closed = probe.Closed && errors.Is(err, os.ErrClosed)
		}
		if fault.dir == "" {
			probe.Removed = true
		}
	}
	return probe
}

type browserOffsetFaults struct {
	mu      sync.Mutex
	all     []*browserOffsetFault
	pending []*browserOffsetFault
}

func (faults *browserOffsetFaults) take(path, kind string) *browserOffsetFault {
	faults.mu.Lock()
	defer faults.mu.Unlock()
	var selected *browserOffsetFault
	for i, fault := range faults.pending {
		if fault.probe.Path == path && fault.probe.Kind == kind {
			selected = fault
			faults.pending = append(faults.pending[:i], faults.pending[i+1:]...)
			break
		}
	}
	return selected
}

func (fault *browserOffsetFault) attach(file *os.File) io.Writer {
	fault.mu.Lock()
	defer fault.mu.Unlock()
	fault.file, fault.probe.Started = file, true
	fault.dir = filepath.Dir(file.Name())
	if fault.probe.Kind == "row-offsets" {
		fault.dir = filepath.Dir(fault.dir)
	}
	return fault
}

func (faults *browserOffsetFaults) source(path string) (*csvcore.PagedOffsets, error) {
	selected := faults.take(path, "source-offsets")
	if selected == nil {
		selected = faults.take(path, "")
	}
	if selected == nil {
		return csvcore.NewPagedOffsets("")
	}
	return csvcore.NewBrowserTestPagedOffsets("", selected.attach)
}

func (faults *browserOffsetFaults) rows(path string) (*csvcore.RowStore, error) {
	return csvcore.NewBrowserTestRowStore("", func(kind string, file *os.File) io.Writer {
		if selected := faults.take(path, kind); selected != nil {
			return selected.attach(file)
		}
		return file
	})
}

func (faults *browserOffsetFaults) ranges(name string, size int64) (*bytesource.Ranges, error) {
	if selected := faults.take(name, "source-create"); selected != nil {
		failure := syscall.ENOSPC
		if selected.probe.Failure == "permission" {
			failure = syscall.EACCES
		}
		return bytesource.NewBrowserTestRangeCreationFault("", size, selected.probe.Stage, failure, func(state bytesource.BrowserTestRangeCreationState) {
			selected.mu.Lock()
			defer selected.mu.Unlock()
			selected.dir, selected.files = state.Dir, state.Files
			selected.probe.Started, selected.probe.Failed = true, true
			selected.probe.CreationFiles = len(state.Files)
			if state.Stage == "manifest" {
				selected.probe.Bytes = 3
			}
		})
	}
	return bytesource.NewBrowserTestRanges("", size, func(kind string, file *os.File) io.WriterAt {
		if selected := faults.take(name, kind); selected != nil {
			selected.attach(file)
			return selected
		}
		return file
	})
}

func (faults *browserOffsetFaults) workbook(ctx context.Context, path string, source io.ReaderAt, size int64) (*xlsx.StreamWorkbook, error) {
	return xlsx.OpenBrowserTestStream(ctx, source, size, "", func(kind string, file *os.File) io.Writer {
		if selected := faults.take(path, kind); selected != nil {
			return selected.attach(file)
		}
		return file
	})
}

func (faults *browserOffsetFaults) sort(ctx context.Context, id string, keys int) (*queryview.Store, error) {
	selected := faults.take(id, "sort-spill")
	var wrap func(*os.File) io.Writer
	failure := ""
	if selected != nil {
		failure = selected.probe.Failure
	} else if selected = faults.take(id, "sort-rows"); selected != nil {
		wrap = selected.attach
	} else {
		return queryview.New(ctx, "", keys)
	}
	return queryview.NewBrowserTestStore(ctx, "", keys, failure, os.Getenv("OPENCSV_BROWSER_PERMISSION_GATE_ROOT"), wrap, func(state queryview.BrowserTestStoreState) {
		selected.mu.Lock()
		defer selected.mu.Unlock()
		selected.dir, selected.probe.Started = state.Dir, true
		selected.probe.Closed, selected.probe.NativeClosed = state.Closed, state.NativeClosed
		selected.probe.ScratchBytes = max(selected.probe.ScratchBytes, state.DiskBytes)
		selected.probe.Permission = state.Permission
	})
}

func (faults *browserOffsetFaults) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /__test/offset-plan", func(w http.ResponseWriter, r *http.Request) {
		var plan browserOffsetPlan
		err := json.NewDecoder(r.Body).Decode(&plan)
		valid := (plan.Kind == "" || plan.Kind == "source-offsets" || plan.Kind == "row-data" || plan.Kind == "row-offsets" || plan.Kind == "shared-data" || plan.Kind == "shared-offsets" || plan.Kind == "sort-rows" || plan.Kind == "source-data" || plan.Kind == "source-bitmap") &&
			(plan.Failure == "disk-full" || plan.Failure == "permission")
		if plan.Kind == "sort-spill" {
			valid = plan.AfterBytes == 0 && (plan.Failure == "quota" || plan.Failure == "permission" || plan.Failure == "permission-path")
		}
		if plan.Kind == "source-create" {
			valid = plan.AfterBytes == 0 && (plan.Failure == "disk-full" || plan.Failure == "permission") &&
				(plan.Stage == "directory" || plan.Stage == "data-create" || plan.Stage == "data-size" ||
					plan.Stage == "available-create" || plan.Stage == "available-size" || plan.Stage == "manifest")
		} else {
			valid = valid && plan.Stage == ""
		}
		if plan.Block != nil {
			valid = valid && *plan.Block >= 0 && (plan.Kind == "source-data" || plan.Kind == "source-bitmap")
		}
		if err != nil || plan.Path == "" && plan.Kind != "source-offsets" || plan.AfterBytes < 0 || !valid {
			http.Error(w, "invalid offset plan", http.StatusBadRequest)
			return
		}
		faults.mu.Lock()
		fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: plan, ID: len(faults.all) + 1}}
		faults.all, faults.pending = append(faults.all, fault), append(faults.pending, fault)
		faults.mu.Unlock()
		writeJSON(w, http.StatusOK, fault.snapshot())
	})
	mux.HandleFunc("POST /__test/offset-resolve", func(w http.ResponseWriter, r *http.Request) {
		var request struct{ ID int }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "invalid fault identity", http.StatusBadRequest)
			return
		}
		faults.mu.Lock()
		defer faults.mu.Unlock()
		for _, fault := range faults.all {
			fault.mu.Lock()
			valid := fault.probe.ID == request.ID && fault.probe.Failed &&
				(fault.probe.Kind == "source-data" || fault.probe.Kind == "source-bitmap")
			if valid {
				fault.probe.Resolved = true
			}
			fault.mu.Unlock()
			if valid {
				writeJSON(w, http.StatusOK, fault.snapshot())
				return
			}
		}
		http.Error(w, "failed source writer not found", http.StatusNotFound)
	})
	mux.HandleFunc("GET /__test/offsets", func(w http.ResponseWriter, r *http.Request) {
		faults.mu.Lock()
		probes := make([]browserOffsetProbe, 0, len(faults.all))
		for _, fault := range faults.all {
			probes = append(probes, fault.snapshot())
		}
		faults.mu.Unlock()
		writeJSON(w, http.StatusOK, probes)
	})
}

func TestBrowserSourceOffsetPlanConsumedOnce(t *testing.T) {
	for _, scenario := range []struct{ name, path, kind string }{
		{"legacy", "source", ""}, {"named", "source", "source-offsets"}, {"range", "", "source-offsets"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{
				Path: scenario.path, Kind: scenario.kind, AfterBytes: 5, Failure: "permission"}}}
			faults := &browserOffsetFaults{all: []*browserOffsetFault{fault}, pending: []*browserOffsetFault{fault}}
			other, err := faults.source("other")
			if err != nil {
				t.Fatal(err)
			}
			if err := other.Close(); err != nil {
				t.Fatal(err)
			}
			if fault.snapshot().Started || len(faults.pending) != 1 {
				t.Fatal("unrelated source consumed plan")
			}
			store, err := faults.source(scenario.path)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			if len(faults.pending) != 0 || !fault.snapshot().Started {
				t.Fatal("source plan not attached")
			}
			if n, err := fault.Write([]byte("123456")); n != 5 || !errors.Is(err, syscall.EACCES) {
				t.Fatal(n, err)
			}
			if err := store.CloseWriter(); err != nil || !fault.snapshot().Closed || fault.snapshot().Removed {
				t.Fatal(err, fault.snapshot())
			}
			if err := store.Close(); err != nil || !fault.snapshot().Removed {
				t.Fatal(err, fault.snapshot())
			}
			retry, err := faults.source(scenario.path)
			if err != nil {
				t.Fatal(err)
			}
			if err := retry.Close(); err != nil {
				t.Fatal(err)
			}
			if fault.snapshot().Writes != 1 {
				t.Fatal("consumed source plan was reused")
			}
		})
	}
}

func TestBrowserSortPlanConsumedOnce(t *testing.T) {
	ctx := context.Background()
	fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{
		Path: "document", Kind: "sort-rows", AfterBytes: 5, Failure: "permission"}}}
	faults := &browserOffsetFaults{all: []*browserOffsetFault{fault}, pending: []*browserOffsetFault{fault}}
	other, err := faults.sort(ctx, "other", 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := other.Close(); err != nil {
		t.Fatal(err)
	}
	if fault.snapshot().Started || len(faults.pending) != 1 {
		t.Fatal("unrelated sort consumed plan")
	}
	for attempt := 0; attempt < 2; attempt++ {
		store, err := faults.sort(ctx, "document", 1)
		if err != nil {
			t.Fatal(err)
		}
		defer store.Close()
		if len(faults.pending) != 0 {
			t.Fatal("sort plan not consumed")
		}
		if err := store.Append(ctx, 9, []byte("x")); err != nil {
			t.Fatal(err)
		}
		err = store.Seal(ctx)
		if attempt == 0 && !errors.Is(err, syscall.EACCES) || attempt == 1 && err != nil {
			t.Fatal(attempt, err)
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
		probe := fault.snapshot()
		if !probe.Failed || probe.Bytes != 5 || !probe.Closed || !probe.Removed || !probe.NativeClosed {
			t.Fatal(probe)
		}
	}
}

func TestBrowserSourceStorageFaultCodesAndConsumedPlans(t *testing.T) {
	for _, kind := range []string{"source-data", "source-bitmap"} {
		for _, failure := range []string{"disk-full", "permission"} {
			t.Run(kind+"/"+failure, func(t *testing.T) {
				limit := int64(5)
				if kind == "source-bitmap" {
					limit = 0
				}
				fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{
					Path: "source.csv", Kind: kind, AfterBytes: limit, Failure: failure}}}
				faults := &browserOffsetFaults{all: []*browserOffsetFault{fault}, pending: []*browserOffsetFault{fault}}
				other, err := faults.ranges("other.csv", 10)
				if err != nil {
					t.Fatal(err)
				}
				if err := other.Close(); err != nil || fault.snapshot().Started || len(faults.pending) != 1 {
					t.Fatal("unrelated source consumed plan", err)
				}
				server := New("../../web")
				defer server.Close()
				server.sourceStorage = faults.ranges
				for attempt := 0; attempt < 2; attempt++ {
					created := postJSON(t, server.Handler(), "/api/sources", map[string]any{"name": "source.csv", "size": 12000000})
					id := created["id"].(string)
					server.sourceMu.Lock()
					source := server.sources[id].data
					server.sourceMu.Unlock()
					if len(faults.pending) != 0 {
						t.Fatal("source plan not consumed")
					}
					if err := source.RequestBlock(0); err != nil {
						t.Fatal(err)
					}
					response := httptest.NewRecorder()
					server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPut, "/api/sources/"+id+"/blocks/0",
						bytes.NewReader(bytes.Repeat([]byte{'x'}, int(bytesource.BlockBytes)))))
					if attempt == 0 {
						var payload struct{ Code string }
						if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil || response.Code != http.StatusBadRequest || payload.Code != "cache-storage" {
							t.Fatal("lost storage classification", response.Code, response.Body.String(), err)
						}
						if source.Status().Received != 0 || source.Status().Sealed {
							t.Fatal("failed block published")
						}
					} else if response.Code != http.StatusOK || source.Status().Received != bytesource.BlockBytes {
						t.Fatal("fresh source reused consumed fault", response.Code, response.Body.String())
					}
					closed := httptest.NewRecorder()
					server.Handler().ServeHTTP(closed, httptest.NewRequest(http.MethodDelete, "/api/sources/"+id, nil))
					probe := fault.snapshot()
					if closed.Code != http.StatusNoContent || !probe.Started || !probe.Failed || !probe.Closed || !probe.Removed || probe.Bytes != limit {
						t.Fatal("failed source not reclaimed", closed.Code, probe)
					}
				}
			})
		}
	}
}

func TestBrowserLateSourceStorageRetry(t *testing.T) {
	path := largeAPIFixture(t)
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"source-data", "source-bitmap"} {
		for _, failure := range []string{"disk-full", "permission"} {
			t.Run(kind+"/"+failure, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				block, limit := int64(1), int64(17)
				if kind == "source-bitmap" {
					limit = 0
				}
				fault := &browserOffsetFault{probe: browserOffsetProbe{ID: 1, browserOffsetPlan: browserOffsetPlan{
					Path: "late.csv", Kind: kind, AfterBytes: limit, Failure: failure, Block: &block}}}
				faults := &browserOffsetFaults{all: []*browserOffsetFault{fault}, pending: []*browserOffsetFault{fault}}
				server := largeAPIServer(t)
				server.sourceStorage = faults.ranges
				faults.routes(server.mux)
				handler := server.Handler()
				created := postJSON(t, handler, "/api/sources", map[string]any{"name": "late.csv", "size": len(original)})
				id := created["id"].(string)
				base := "/api/sources/" + id
				server.sourceMu.Lock()
				source := server.sources[id].data
				server.sourceMu.Unlock()
				put := func(block int64, status int) *httptest.ResponseRecorder {
					t.Helper()
					start := block * bytesource.BlockBytes
					end := min(start+bytesource.BlockBytes, int64(len(original)))
					response := httptest.NewRecorder()
					handler.ServeHTTP(response, httptest.NewRequest(http.MethodPut, fmt.Sprintf("%s/blocks/%d", base, block),
						bytes.NewReader(original[start:end])).WithContext(ctx))
					if response.Code != status {
						t.Fatal("block response", response.Code, response.Body.String())
					}
					return response
				}
				resolve := func(id, status int) {
					t.Helper()
					response := postJSONResponse(t, handler, "/__test/offset-resolve", map[string]any{"id": id})
					if response.Code != status {
						t.Fatal("resolve response", response.Code, response.Body.String())
					}
				}
				resolve(1, http.StatusNotFound)
				if err := source.RequestBlock(0); err != nil {
					t.Fatal(err)
				}
				put(0, http.StatusOK)
				opened := decodeLargeOpen(t, postJSONResponse(t, handler, base+"/open", nil))
				if opened.SourceID != id || source.Status().Sealed || source.Status().Received != bytesource.BlockBytes {
					t.Fatal("preview required whole source", opened.SourceID, source.Status())
				}
				if probe := fault.snapshot(); probe.Failed || probe.Writes != 0 {
					t.Fatal("selected-block fault affected preview", probe)
				}
				waitFailure := func(generation uint64) {
					t.Helper()
					for ctx.Err() == nil {
						response := getAPIResponse(handler, "/api/index-status?id="+opened.DocumentID)
						var state docstore.LargeReadStatus
						if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &state) != nil {
							t.Fatal("index status", response.Code, response.Body.String())
						}
						if state.State == "failed" {
							if state.Generation != generation || state.ErrorCode != "index_storage" || state.TotalRowsFinal || state.IndexedRows < 201 {
								t.Fatal("lost partial index or storage classification", state)
							}
							return
						}
						time.Sleep(time.Millisecond)
					}
					t.Fatal("storage failure did not terminate indexing", ctx.Err())
				}
				for generation := uint64(1); generation <= 2; generation++ {
					if generation == 2 {
						postJSON(t, handler, base+"/retry", nil)
						postJSON(t, handler, "/api/index-retry", indexControlRequest{DocumentID: opened.DocumentID, Generation: 1})
					}
					requests, err := source.Next(ctx)
					if err != nil || len(requests) != 1 || requests[0].Block != 1 {
						t.Fatal("index did not demand missing block", requests, err)
					}
					response := put(1, http.StatusBadRequest)
					var payload struct{ Code string }
					if json.Unmarshal(response.Body.Bytes(), &payload) != nil || payload.Code != "cache-storage" {
						t.Fatal("lost storage error", response.Body.String())
					}
					waitFailure(generation)
					window := getJSON(t, handler, fmt.Sprintf("/api/window?id=%s&generation=%d&start=200&count=1", opened.DocumentID, generation))
					if window["rows"].([]any)[0].([]any)[0] != "200" || window["totalRowsFinal"] != false {
						t.Fatal("failed source lost published prefix or claimed final count", window)
					}
					if source.Status().Received != bytesource.BlockBytes || source.Status().Sealed {
						t.Fatal("failed block published", source.Status())
					}
					if probe := fault.snapshot(); !probe.Failed || probe.Closed || probe.Removed || probe.Bytes != limit {
						t.Fatal("failed source retired before document close", probe)
					}
				}
				resolve(2, http.StatusNotFound)
				resolve(1, http.StatusOK)
				retried := postJSON(t, handler, base+"/retry", nil)
				if retried["id"] != id || retried["received"] != float64(bytesource.BlockBytes) {
					t.Fatal("retry replaced immutable source", retried)
				}
				postJSON(t, handler, "/api/index-retry", indexControlRequest{DocumentID: opened.DocumentID, Generation: 2})
				for !source.Status().Sealed {
					requests, err := source.Next(ctx)
					if err != nil {
						t.Fatal(err)
					}
					for _, request := range requests {
						put(request.Block, http.StatusOK)
					}
				}
				waitAPIReady(t, handler, opened.DocumentID, 3)
				reader, err := source.Open(ctx)
				if err != nil {
					t.Fatal(err)
				}
				hash := sha256.New()
				n, hashErr := io.Copy(hash, io.NewSectionReader(reader, 0, int64(len(original))))
				closeErr := reader.Close()
				expected := sha256.Sum256(original)
				if hashErr != nil || closeErr != nil || n != int64(len(original)) || !bytes.Equal(hash.Sum(nil), expected[:]) {
					t.Fatal("recovery changed source bytes", n, hashErr, closeErr)
				}
				postJSON(t, handler, "/api/close", map[string]any{"documentId": opened.DocumentID, "force": true})
				select {
				case <-source.Done():
				default:
					t.Fatal("document close did not join source cleanup")
				}
				if probe := fault.snapshot(); !probe.Resolved || probe.RecoveryWrites == 0 || !probe.Closed || !probe.Removed {
					t.Fatal("recovered source not released", probe)
				}
			})
		}
	}
}

func TestBrowserRowPlanConsumedOnce(t *testing.T) {
	data := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{Path: "source", Kind: "row-data", AfterBytes: 5, Failure: "permission"}}}
	offsets := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{Path: "source", Kind: "row-offsets", AfterBytes: 3, Failure: "disk-full"}}}
	faults := &browserOffsetFaults{all: []*browserOffsetFault{data, offsets}, pending: []*browserOffsetFault{data, offsets}}
	if faults.take("other", "row-data") != nil || faults.take("source", "") != nil || len(faults.pending) != 2 {
		t.Fatal("unrelated storage consumed row plans")
	}
	store, err := faults.rows("source")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if len(faults.pending) != 0 || !data.snapshot().Started || !offsets.snapshot().Started || data.dir != offsets.dir {
		t.Fatal("row plans not independently attached to the owned directory")
	}
	for _, item := range []struct {
		fault *browserOffsetFault
		err   error
	}{{data, syscall.EACCES}, {offsets, syscall.ENOSPC}} {
		if n, err := item.fault.Write(make([]byte, 16)); int64(n) != item.fault.probe.AfterBytes || !errors.Is(err, item.err) {
			t.Fatalf("n=%d err=%v", n, err)
		}
	}
	if err := store.CloseWriter(); err != nil || !data.snapshot().Closed || !offsets.snapshot().Closed {
		t.Fatal("row writers not closed", err)
	}
	if data.snapshot().Removed || offsets.snapshot().Removed {
		t.Fatal("prefix retired before readers joined")
	}
	retry, err := faults.rows("source")
	if err != nil {
		t.Fatal(err)
	}
	defer retry.Close()
	if !data.snapshot().Closed || !offsets.snapshot().Closed {
		t.Fatal("consumed row plan reused")
	}
	if err := store.Close(); err != nil || !data.snapshot().Removed || !offsets.snapshot().Removed {
		t.Fatal("owned row directory not removed", err)
	}
}

func TestBrowserOffsetPlanConsumedOnce(t *testing.T) {
	fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: browserOffsetPlan{Path: "source", AfterBytes: 5, Failure: "disk-full"}}}
	faults := &browserOffsetFaults{all: []*browserOffsetFault{fault}, pending: []*browserOffsetFault{fault}}
	other, err := faults.source("other")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if len(faults.pending) != 1 || fault.snapshot().Started {
		t.Fatal("unrelated source consumed plan")
	}
	store, err := faults.source("source")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if n, err := fault.Write(make([]byte, 8)); n != 5 || !errors.Is(err, syscall.ENOSPC) {
		t.Fatalf("partial write n=%d err=%v", n, err)
	}
	if err := store.CloseWriter(); err != nil {
		t.Fatal(err)
	}
	probe := fault.snapshot()
	if !probe.Started || !probe.Failed || !probe.Closed || probe.Removed || probe.Bytes != 5 || probe.Writes != 1 {
		t.Fatalf("probe=%+v", probe)
	}
	retry, err := faults.source("source")
	if err != nil {
		t.Fatal(err)
	}
	defer retry.Close()
	if len(faults.pending) != 0 || fault.snapshot() != probe {
		t.Fatal("retry reused consumed plan")
	}
	if err := store.Close(); err != nil || !fault.snapshot().Removed {
		t.Fatal("owned storage not removed", err)
	}
}
