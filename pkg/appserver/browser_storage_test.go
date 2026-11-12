//go:build opencsv_browser_test

package appserver

import (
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
)

type browserOffsetPlan struct {
	Path       string `json:"path"`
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
		_, err = os.Stat(filepath.Dir(fault.file.Name()))
		probe.Removed = errors.Is(err, os.ErrNotExist)
	}
	return probe
}

type browserOffsetFaults struct {
	mu      sync.Mutex
	all     []*browserOffsetFault
	pending []*browserOffsetFault
}

func (faults *browserOffsetFaults) source(path string) (*csvcore.PagedOffsets, error) {
	faults.mu.Lock()
	var selected *browserOffsetFault
	for i, fault := range faults.pending {
		if fault.probe.Path == path {
			selected = fault
			faults.pending = append(faults.pending[:i], faults.pending[i+1:]...)
			break
		}
	}
	faults.mu.Unlock()
	if selected == nil {
		return csvcore.NewPagedOffsets("")
	}
	return csvcore.NewBrowserTestPagedOffsets("", func(file *os.File) io.Writer {
		selected.mu.Lock()
		selected.file, selected.probe.Started = file, true
		selected.mu.Unlock()
		return selected
	})
}

func (faults *browserOffsetFaults) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /__test/offset-plan", func(w http.ResponseWriter, r *http.Request) {
		var plan browserOffsetPlan
		if err := json.NewDecoder(r.Body).Decode(&plan); err != nil || plan.Path == "" || plan.AfterBytes < 0 ||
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
