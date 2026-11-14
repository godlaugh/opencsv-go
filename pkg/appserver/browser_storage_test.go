//go:build opencsv_browser_test

package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

type browserOffsetPlan struct {
	Path       string `json:"path"`
	Kind       string `json:"kind,omitempty"`
	AfterBytes int64  `json:"afterBytes"`
	Failure    string `json:"failure"`
}

type browserOffsetProbe struct {
	browserOffsetPlan
	ID           int   `json:"id"`
	Started      bool  `json:"started"`
	Failed       bool  `json:"failed"`
	Closed       bool  `json:"closed"`
	Removed      bool  `json:"removed"`
	Bytes        int64 `json:"bytes"`
	Writes       int   `json:"writes"`
	NativeClosed bool  `json:"nativeClosed,omitempty"`
	ScratchBytes int64 `json:"scratchBytes,omitempty"`
}

type browserOffsetFault struct {
	mu    sync.Mutex
	probe browserOffsetProbe
	file  *os.File
	dir   string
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
	selected := faults.take(path, "")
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
	return queryview.NewBrowserTestStore(ctx, "", keys, failure, wrap, func(state queryview.BrowserTestStoreState) {
		selected.mu.Lock()
		defer selected.mu.Unlock()
		selected.dir, selected.probe.Started = state.Dir, true
		selected.probe.Closed, selected.probe.NativeClosed = state.Closed, state.NativeClosed
		selected.probe.ScratchBytes = max(selected.probe.ScratchBytes, state.DiskBytes)
	})
}

func (faults *browserOffsetFaults) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /__test/offset-plan", func(w http.ResponseWriter, r *http.Request) {
		var plan browserOffsetPlan
		err := json.NewDecoder(r.Body).Decode(&plan)
		valid := (plan.Kind == "" || plan.Kind == "row-data" || plan.Kind == "row-offsets" || plan.Kind == "shared-data" || plan.Kind == "shared-offsets" || plan.Kind == "sort-rows" || plan.Kind == "source-data" || plan.Kind == "source-bitmap") &&
			(plan.Failure == "disk-full" || plan.Failure == "permission")
		if plan.Kind == "sort-spill" {
			valid = plan.AfterBytes == 0 && (plan.Failure == "quota" || plan.Failure == "permission")
		}
		if err != nil || plan.Path == "" || plan.AfterBytes < 0 || !valid {
			http.Error(w, "invalid offset plan", http.StatusBadRequest)
			return
		}
		faults.mu.Lock()
		fault := &browserOffsetFault{probe: browserOffsetProbe{browserOffsetPlan: plan, ID: len(faults.all) + 1}}
		faults.all, faults.pending = append(faults.all, fault), append(faults.pending, fault)
		faults.mu.Unlock()
		writeJSON(w, http.StatusOK, fault.snapshot())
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
