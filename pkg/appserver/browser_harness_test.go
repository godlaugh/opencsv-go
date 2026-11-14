//go:build opencsv_browser_test

package appserver

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"
)

var browserTestAddr = flag.String("browser-addr", "127.0.0.1:0", "browser harness address")
var browserTestWeb = flag.String("browser-web", "../../web", "browser harness assets")

type browserReadPlan struct {
	Kind       string `json:"kind"`
	Path       string `json:"path"`
	AfterBytes int64  `json:"afterBytes"`
	ChunkBytes int    `json:"chunkBytes"`
	AfterRead  bool   `json:"afterRead"`
}

type browserReadProbe struct {
	ID       int    `json:"id"`
	Kind     string `json:"kind"`
	Path     string `json:"path"`
	Started  bool   `json:"started"`
	Blocked  bool   `json:"blocked"`
	Released bool   `json:"released"`
	Closed   bool   `json:"closed"`
	Reads    int    `json:"reads"`
	Bytes    int64  `json:"bytes"`
	MaxEnd   int64  `json:"maxEnd"`
}

type browserReadGate struct {
	mu       sync.Mutex
	plan     browserReadPlan
	probe    browserReadProbe
	file     *os.File
	release  chan struct{}
	closed   chan struct{}
	closeOne sync.Once
}

func newBrowserReadGate(id int, plan browserReadPlan, released bool) *browserReadGate {
	gate := &browserReadGate{plan: plan, probe: browserReadProbe{ID: id, Kind: plan.Kind, Path: plan.Path}, release: make(chan struct{}), closed: make(chan struct{})}
	if released {
		gate.unblock()
	}
	return gate
}

func (gate *browserReadGate) unblock() {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if !gate.probe.Released {
		gate.probe.Released = true
		close(gate.release)
	}
}

func (gate *browserReadGate) snapshot() browserReadProbe {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	probe := gate.probe
	if gate.file != nil {
		_, err := gate.file.Stat()
		probe.Closed = errors.Is(err, os.ErrClosed)
	}
	return probe
}

func (gate *browserReadGate) beforeRead(ctx context.Context, size int) (int, error) {
	gate.mu.Lock()
	if !gate.probe.Released && gate.probe.Bytes >= gate.plan.AfterBytes {
		gate.probe.Blocked = true
		gate.mu.Unlock()
		var err error
		select {
		case <-gate.release:
		case <-gate.closed:
			err = os.ErrClosed
		case <-ctx.Done():
			err = ctx.Err()
		}
		gate.mu.Lock()
		gate.probe.Blocked = false
		if err != nil {
			gate.mu.Unlock()
			return 0, err
		}
	}
	if !gate.probe.Released {
		size = min(size, int(gate.plan.AfterBytes-gate.probe.Bytes))
	}
	if gate.plan.ChunkBytes > 0 {
		size = min(size, gate.plan.ChunkBytes)
	}
	gate.mu.Unlock()
	return size, nil
}

func (gate *browserReadGate) record(n int, end int64) {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	gate.probe.Reads++
	gate.probe.Bytes += int64(n)
	gate.probe.MaxEnd = max(gate.probe.MaxEnd, end)
}

func (gate *browserReadGate) Read(p []byte) (int, error) {
	size, err := gate.beforeRead(context.Background(), len(p))
	if err != nil {
		return 0, err
	}
	n, err := gate.file.Read(p[:size])
	gate.record(n, 0)
	return n, err
}

func (gate *browserReadGate) Close() error {
	gate.closeOne.Do(func() { close(gate.closed); _ = gate.file.Close() })
	return nil
}

type browserReaderAt struct {
	gate *browserReadGate
	ctx  context.Context
}

func (reader browserReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	if !reader.gate.plan.AfterRead {
		if _, err := reader.gate.beforeRead(reader.ctx, len(p)); err != nil {
			return 0, err
		}
	}
	n, err := reader.gate.file.ReadAt(p, offset)
	reader.gate.record(n, offset+int64(n))
	if reader.gate.plan.AfterRead {
		if _, waitErr := reader.gate.beforeRead(reader.ctx, 0); waitErr != nil {
			return 0, waitErr
		}
	}
	return n, err
}

type browserReadGates struct {
	mu      sync.Mutex
	gates   []*browserReadGate
	pending []*browserReadGate
}

func (gates *browserReadGates) source(kind string, file *os.File) *browserReadGate {
	gates.mu.Lock()
	defer gates.mu.Unlock()
	var selected *browserReadGate
	for index, gate := range gates.pending {
		if gate.plan.Kind == kind && gate.plan.Path == file.Name() {
			selected = gate
			gates.pending = append(gates.pending[:index], gates.pending[index+1:]...)
			break
		}
	}
	if selected == nil {
		selected = newBrowserReadGate(len(gates.gates)+1, browserReadPlan{Kind: kind, Path: file.Name()}, true)
		gates.gates = append(gates.gates, selected)
	}
	selected.mu.Lock()
	selected.file, selected.probe.Started = file, true
	selected.mu.Unlock()
	return selected
}

func TestBrowserReadPlanConsumedOnce(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "source")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	index := newBrowserReadGate(1, browserReadPlan{Kind: "index", Path: file.Name()}, false)
	window := newBrowserReadGate(2, browserReadPlan{Kind: "window", Path: file.Name()}, false)
	gates := &browserReadGates{gates: []*browserReadGate{index, window}, pending: []*browserReadGate{index, window}}
	if actual := gates.source("window", file); actual != window || len(gates.pending) != 1 {
		t.Fatal("window plan not consumed independently")
	}
	for count := 0; count < 10000; count++ {
		actual := gates.source("window", file)
		if actual == window || !actual.snapshot().Released {
			t.Fatal("consumed plan was reused")
		}
	}
	if actual := gates.source("index", file); actual != index || len(gates.pending) != 0 {
		t.Fatal("unrelated pending plan was lost")
	}
	if len(gates.gates) != 10002 || !window.snapshot().Started || window.snapshot().Released {
		t.Fatal("read evidence or explicit blocking semantics changed")
	}
}

func (gates *browserReadGates) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /__test/read-plan", func(w http.ResponseWriter, r *http.Request) {
		var plan browserReadPlan
		if err := json.NewDecoder(r.Body).Decode(&plan); err != nil || (plan.Kind != "index" && plan.Kind != "window") || plan.Path == "" || plan.AfterBytes < 0 || plan.ChunkBytes < 0 ||
			(plan.Kind == "window" && (plan.AfterBytes != 0 || plan.ChunkBytes != 0)) || (plan.Kind == "index" && plan.AfterRead) {
			http.Error(w, "invalid read plan", http.StatusBadRequest)
			return
		}
		gates.mu.Lock()
		gate := newBrowserReadGate(len(gates.gates)+1, plan, false)
		gates.gates = append(gates.gates, gate)
		gates.pending = append(gates.pending, gate)
		gates.mu.Unlock()
		writeJSON(w, http.StatusOK, gate.snapshot())
	})
	mux.HandleFunc("GET /__test/reads", func(w http.ResponseWriter, r *http.Request) {
		gates.mu.Lock()
		probes := make([]browserReadProbe, 0, len(gates.gates))
		for _, gate := range gates.gates {
			probes = append(probes, gate.snapshot())
		}
		gates.mu.Unlock()
		writeJSON(w, http.StatusOK, probes)
	})
	mux.HandleFunc("POST /__test/read-release/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, _ := strconv.Atoi(r.PathValue("id"))
		gates.mu.Lock()
		defer gates.mu.Unlock()
		if id < 1 || id > len(gates.gates) {
			http.NotFound(w, r)
			return
		}
		gates.gates[id-1].unblock()
		writeJSON(w, http.StatusOK, gates.gates[id-1].snapshot())
	})
}

func TestLargeReadBrowserHarness(t *testing.T) {
	if os.Getenv("OPENCSV_BROWSER_TEST_HARNESS") != "1" {
		t.Skip("only the deterministic Playwright lifecycle project starts this harness")
	}
	listener, err := net.Listen("tcp", *browserTestAddr)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	server := New(*browserTestWeb)
	defer server.Close()
	gates := &browserReadGates{}
	server.documents.SetBrowserTestSources(
		func(file *os.File) io.ReaderAt {
			return browserReaderAt{gates.source("preview", file), context.Background()}
		},
		func(file *os.File) io.ReadCloser { return gates.source("index", file) },
		func(ctx context.Context, file *os.File) io.ReaderAt {
			return browserReaderAt{gates.source("window", file), ctx}
		},
	)
	gates.routes(server.mux)
	faults := &browserOffsetFaults{}
	server.sourceStorage = faults.ranges
	server.documents.SetBrowserTestOffsets(faults.source)
	server.documents.SetBrowserTestRows(faults.rows)
	server.documents.SetBrowserTestWorkbooks(faults.workbook)
	server.documents.SetBrowserTestSorts(faults.sort)
	faults.routes(server.mux)
	httpServer := &http.Server{Handler: server.Handler()}
	done := make(chan error, 1)
	go func() { done <- httpServer.Serve(listener) }()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	select {
	case <-ctx.Done():
	case err := <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			t.Error(err)
		}
	}
	server.Close()
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdown); err != nil {
		t.Error(err)
	}
}
