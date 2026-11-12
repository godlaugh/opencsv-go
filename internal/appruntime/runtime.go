// Package appruntime owns process settings for application entry points, not
// document managers embedded in other programs.
package appruntime

import (
	"os"
	"runtime/debug"
	"runtime/metrics"
)

const defaultGCPercent = 400

// Configure is called before server workers start. Larger collection intervals
// reduce XLSX token-allocation overhead; explicit runtime settings take priority.
func Configure() {
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(defaultGCPercent)
	}
}

type Settings struct {
	GCPercent int64 `json:"gcPercent"`
	// The Go-managed soft limit excludes native allocations and is not an input cap.
	MemoryLimitBytes int64 `json:"memoryLimitBytes,string"`
}

// Snapshot reads settings without changing GC state or requesting a collection.
func Snapshot() Settings {
	samples := []metrics.Sample{{Name: "/gc/gogc:percent"}, {Name: "/gc/gomemlimit:bytes"}}
	metrics.Read(samples)
	return Settings{GCPercent: int64(samples[0].Value.Uint64()), MemoryLimitBytes: int64(samples[1].Value.Uint64())}
}
