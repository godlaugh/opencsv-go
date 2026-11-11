package appserver

import (
	"net/http"
	"runtime"
)

type memoryDiagnostics struct {
	HeapAllocBytes uint64 `json:"heapAllocBytes"`
	HeapInuseBytes uint64 `json:"heapInuseBytes"`
	HeapSysBytes   uint64 `json:"heapSysBytes"`
	SysBytes       uint64 `json:"sysBytes"`
	NumGC          uint32 `json:"numGC"`
	Goroutines     int    `json:"goroutines"`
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
			NumGC: memory.NumGC, Goroutines: runtime.NumGoroutine()})
	})
}
