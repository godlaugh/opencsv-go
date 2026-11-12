package appruntime

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestRuntimeEnvironment(t *testing.T) {
	if os.Getenv("OPENCSV_RUNTIME_TEST_CHILD") == "1" {
		Configure()
		first := Snapshot()
		Configure()
		if second := Snapshot(); second != first {
			t.Fatal("startup configuration is not idempotent", first, second)
		}
		if err := json.NewEncoder(os.Stdout).Encode(first); err != nil {
			t.Fatal(err)
		}
		os.Exit(0)
	}
	for _, test := range []struct {
		name, gc, limit string
		want            Settings
	}{
		{"defaults", "", "", Settings{400, math.MaxInt64}},
		{"explicit-gc", "67", "", Settings{67, math.MaxInt64}},
		{"gc-off", "off", "", Settings{-1, math.MaxInt64}},
		{"explicit-limit", "", "96MiB", Settings{400, 96 << 20}},
		{"explicit-both", "150", "128MiB", Settings{150, 128 << 20}},
		{"invalid-gc-runtime-fallback", "invalid", "", Settings{100, math.MaxInt64}},
	} {
		t.Run(test.name, func(t *testing.T) {
			command := exec.Command(os.Args[0], "-test.run=^TestRuntimeEnvironment$")
			for _, variable := range os.Environ() {
				name, _, _ := strings.Cut(variable, "=")
				if name != "GOGC" && name != "GOMEMLIMIT" && name != "OPENCSV_RUNTIME_TEST_CHILD" {
					command.Env = append(command.Env, variable)
				}
			}
			command.Env = append(command.Env, "OPENCSV_RUNTIME_TEST_CHILD=1", "GOGC="+test.gc, "GOMEMLIMIT="+test.limit)
			output, err := command.CombinedOutput()
			if err != nil {
				t.Fatal(err, string(output))
			}
			var actual Settings
			if err := json.Unmarshal(output, &actual); err != nil || actual != test.want {
				t.Fatal(actual, test.want, err, string(output))
			}
			if !strings.Contains(string(output), fmt.Sprintf(`"memoryLimitBytes":"%d"`, test.want.MemoryLimitBytes)) {
				t.Fatal("large runtime setting loses JSON integer precision", string(output))
			}
		})
	}
}
