//go:build opencsv_browser_test

package appserver

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"

	"github.com/opencsv/opencsv/pkg/csvcore"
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
	ID      int   `json:"id"`
	Started bool  `json:"started"`
	Failed  bool  `json:"failed"`
	Closed  bool  `json:"closed"`
	Removed bool  `json:"removed"`
	Bytes   int64 `json:"bytes"`
	Writes  int   `json:"writes"`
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

func (fault *browserOffsetFault) snapshot() browserOffsetProbe {
	fault.mu.Lock()
	defer fault.mu.Unlock()
	probe := fault.probe
	if fault.file != nil {
		_, err := fault.file.Stat()
		probe.Closed = errors.Is(err, os.ErrClosed)
		_, err = os.Stat(fault.dir)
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

func (faults *browserOffsetFaults) workbook(ctx context.Context, path string, source io.ReaderAt, size int64) (*xlsx.StreamWorkbook, error) {
	return xlsx.OpenBrowserTestStream(ctx, source, size, "", func(kind string, file *os.File) io.Writer {
		if selected := faults.take(path, kind); selected != nil {
			return selected.attach(file)
		}
		return file
	})
}

func (faults *browserOffsetFaults) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /__test/offset-plan", func(w http.ResponseWriter, r *http.Request) {
		var plan browserOffsetPlan
		if err := json.NewDecoder(r.Body).Decode(&plan); err != nil || plan.Path == "" || plan.AfterBytes < 0 ||
			(plan.Kind != "" && plan.Kind != "row-data" && plan.Kind != "row-offsets" && plan.Kind != "shared-data" && plan.Kind != "shared-offsets") ||
			(plan.Failure != "disk-full" && plan.Failure != "permission") {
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
