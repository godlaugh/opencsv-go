// Command duckdb is an isolated feasibility experiment, not a product backend.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"os"
	"os/signal"
	"runtime"
	"syscall"

	"github.com/opencsv/opencsv/internal/workflowprobe"
)

func main() {
	path := flag.String("csv", "", "frozen C1 CSV fixture")
	root := flag.String("cache", "", "existing scratch parent")
	keys := flag.Int("keys", 1, "one or three sort keys")
	memory := flag.String("memory", "256MiB", "DuckDB buffer manager limit, not total RSS")
	threads := flag.Int("threads", 1, "DuckDB worker count")
	wait := flag.Bool("wait", false, "wait for native RSS sampler handshakes")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	input := bufio.NewReader(os.Stdin)
	if *wait {
		emit(map[string]any{"phase": "ready", "pid": os.Getpid(), "go": runtime.Version()})
		if _, err := input.ReadString('\n'); err != nil {
			fail(err)
		}
	}
	var engineVersion string
	var experiment *experimentStore
	result, err := workflowprobe.SortCSV(ctx, *path, *root, *keys, func(ctx context.Context, root string, keys int) (workflowprobe.Store, error) {
		store, err := newStore(ctx, root, keys, *memory, *threads)
		if err == nil {
			engineVersion = store.version
			experiment = store
		}
		return store, err
	}, emit)
	if err != nil {
		fail(err)
	}
	result["phase"], result["experiment"] = "complete", "duckdb-projected-key-sort"
	result["driverVersion"], result["engineVersion"] = "v2.5.6", engineVersion
	result["memoryLimit"], result["threads"] = *memory, *threads
	result["scratchSampling"] = experiment.scratch
	emit(result)
	if *wait {
		_, _ = input.ReadString('\n')
	}
}

func emit(value any) { _ = json.NewEncoder(os.Stdout).Encode(value) }
func fail(err error) { emit(map[string]any{"phase": "failed", "error": err.Error()}); os.Exit(1) }
