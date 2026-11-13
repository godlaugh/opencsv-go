package appserver

import (
	"net/http"
	"runtime"

	"github.com/opencsv/opencsv/internal/appruntime"
	"github.com/opencsv/opencsv/pkg/document"
)

type memoryDiagnostics struct {
	HeapAllocBytes    uint64              `json:"heapAllocBytes"`
	HeapInuseBytes    uint64              `json:"heapInuseBytes"`
	HeapSysBytes      uint64              `json:"heapSysBytes"`
	HeapReleasedBytes uint64              `json:"heapReleasedBytes"`
	GoManagedBytes    uint64              `json:"goManagedBytes"`
	SysBytes          uint64              `json:"sysBytes"`
	NumGC             uint32              `json:"numGC"`
	Goroutines        int                 `json:"goroutines"`
	Runtime           appruntime.Settings `json:"runtime"`
}

// NewWithNativeStorageDiagnostics opts into native profiling before accepting
// documents. GET snapshots are read-only and never trigger a capture or a scan.
func NewWithNativeStorageDiagnostics(webDir string) *Server {
	server := newServer(webDir, document.NewManagerWithNativeStorageMetrics())
	server.mux.HandleFunc("GET /api/debug/native-storage", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, server.documents.NativeStorageMetrics())
	})
	return server
}

// EnableDiagnostics installs read-only runtime metrics before serving requests.
// It does not trigger GC, inspect document values or change index scheduling.
func (server *Server) EnableDiagnostics() {
	server.mux.HandleFunc("GET /api/debug/memory", func(w http.ResponseWriter, r *http.Request) {
		var memory runtime.MemStats
		runtime.ReadMemStats(&memory)
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, memoryDiagnostics{HeapAllocBytes: memory.HeapAlloc,
			HeapInuseBytes: memory.HeapInuse, HeapSysBytes: memory.HeapSys, SysBytes: memory.Sys,
			HeapReleasedBytes: memory.HeapReleased, GoManagedBytes: memory.Sys - memory.HeapReleased,
			NumGC: memory.NumGC, Goroutines: runtime.NumGoroutine(), Runtime: appruntime.Snapshot()})
	})
}
