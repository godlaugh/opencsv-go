package workflowprobe

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCSVManifestFrozenIdentity(t *testing.T) {
	for _, manifest := range []CSVManifest{C1Manifest(), C10Manifest()} {
		if err := manifest.Validate(); err != nil {
			t.Fatal(err)
		}
		for _, change := range []func(*CSVManifest){
			func(m *CSVManifest) { m.SourceSHA256 = strings.Repeat("0", 64) },
			func(m *CSVManifest) { m.SourceBytes++ },
			func(m *CSVManifest) { m.Rows++ },
			func(m *CSVManifest) { m.Columns++ },
			func(m *CSVManifest) { m.GeneratorVersion++ },
			func(m *CSVManifest) { m.Generator = "unknown" },
			func(m *CSVManifest) { m.Fixture = "unknown" },
		} {
			modified := manifest
			change(&modified)
			if modified.Validate() == nil {
				t.Fatalf("accepted modified fixture: %+v", modified)
			}
		}
	}
}

func TestReadCSVManifest(t *testing.T) {
	data, _ := json.Marshal(C10Manifest())
	path := filepath.Join(t.TempDir(), "fixture.json")
	for _, input := range []string{string(data), string(data) + " {}", `{"unknown":true}`, string(data) + strings.Repeat(" ", 16<<10)} {
		if err := os.WriteFile(path, []byte(input), 0600); err != nil {
			t.Fatal(err)
		}
		manifest, err := ReadCSVManifest(path)
		if input == string(data) {
			if err != nil || manifest != C10Manifest() {
				t.Fatalf("manifest=%+v error=%v", manifest, err)
			}
		} else if err == nil {
			t.Fatal("accepted invalid manifest")
		}
	}
}
