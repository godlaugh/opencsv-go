package workflowprobe

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
)

type CSVManifest struct {
	Fixture          string `json:"fixture"`
	Generator        string `json:"generator"`
	GeneratorVersion int    `json:"generatorVersion"`
	Rows             int64  `json:"rows"`
	Columns          int    `json:"columns"`
	SourceBytes      int64  `json:"sourceBytes"`
	SourceSHA256     string `json:"sourceSHA256"`
}

func C1Manifest() CSVManifest {
	return CSVManifest{Fixture: "C1", Generator: "csvcore.GenerateSynthetic", GeneratorVersion: 1,
		Rows: 5000000, Columns: 16, SourceBytes: 1090774595,
		SourceSHA256: "9d6b8b2903e9c400fca0dc965aace23bc0575efefd2864f862218ac693ff266b"}
}

func C10Manifest() CSVManifest {
	return CSVManifest{Fixture: "C10", Generator: "csvcore.GenerateSynthetic", GeneratorVersion: 1,
		Rows: 50000000, Columns: 16, SourceBytes: 11307744299,
		SourceSHA256: "2d4d79226edafc3888647d33e92c61017123ea023b76327b7e4ed0e1c7c2861a"}
}

func ReadCSVManifest(path string) (CSVManifest, error) {
	file, err := os.Open(path)
	if err != nil {
		return CSVManifest{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return CSVManifest{}, err
	}
	if info.Size() > 16<<10 {
		return CSVManifest{}, errors.New("manifest exceeds 16 KiB")
	}
	var manifest CSVManifest
	decoder := json.NewDecoder(io.LimitReader(file, 16<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&manifest); err != nil {
		return CSVManifest{}, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return CSVManifest{}, errors.New("manifest has trailing data")
	}
	return manifest, manifest.Validate()
}

func (m CSVManifest) Validate() error {
	hash, err := hex.DecodeString(m.SourceSHA256)
	if err != nil || len(hash) != 32 || m.Generator != "csvcore.GenerateSynthetic" || m.GeneratorVersion != 1 ||
		m.Rows <= 0 || m.Rows > 100000000 || m.Columns != 16 || m.SourceBytes <= 0 || (m.Fixture != "C1" && m.Fixture != "C10") {
		return errors.New("invalid or unsupported CSV fixture manifest")
	}
	if m.Fixture == "C1" && m != C1Manifest() {
		return errors.New("C1 differs from the frozen manifest")
	}
	if m.Fixture == "C10" && m != C10Manifest() {
		return errors.New("C10 differs from the frozen manifest")
	}
	return nil
}
