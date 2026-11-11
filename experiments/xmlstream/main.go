//go:build xmlstreambench

// A parser-only diagnostic. Not imported by the application or normal tests.
package main

/*
#cgo LDFLAGS: -lxml2
#include "probe.h"
*/
import "C"

import (
	"archive/zip"
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"encoding/xml"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"time"
	"unsafe"
)

type fingerprint struct {
	Hash       uint64 `json:"fnv64,string"`
	Starts     uint64 `json:"starts"`
	Ends       uint64 `json:"ends"`
	Attributes uint64 `json:"attributes"`
	TextBytes  uint64 `json:"textBytes"`
	Rows       uint64 `json:"rows"`
	Cells      uint64 `json:"cells"`
}

type trial struct {
	Engine       string      `json:"engine"`
	Milliseconds float64     `json:"milliseconds"`
	Fingerprint  fingerprint `json:"fingerprint"`
}

func (f *fingerprint) add(value string) {
	for i := range len(value) {
		f.Hash = (f.Hash ^ uint64(value[i])) * 1099511628211
	}
}

func (f *fingerprint) name(name xml.Name) {
	f.add(name.Space)
	f.add("\x00")
	f.add(name.Local)
	f.add("\x00")
}

func scanGo(path string) (fingerprint, error) {
	f := fingerprint{Hash: 14695981039346656037}
	file, err := os.Open(path)
	if err != nil {
		return f, err
	}
	defer file.Close()
	decoder := xml.NewDecoder(bufio.NewReaderSize(file, 64<<10))
	inText := false
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return f, nil
		}
		if err != nil {
			return f, err
		}
		switch value := token.(type) {
		case xml.StartElement:
			inText = false
			f.Starts++
			f.add("S")
			f.name(value.Name)
			if value.Name.Local == "row" {
				f.Rows++
			}
			if value.Name.Local == "c" {
				f.Cells++
			}
			for _, attr := range value.Attr {
				if attr.Name.Space == "xmlns" || (attr.Name.Space == "" && attr.Name.Local == "xmlns") {
					continue
				}
				f.Attributes++
				f.add("A")
				f.name(attr.Name)
				f.add(attr.Value)
				f.add("\x00")
			}
		case xml.EndElement:
			inText = false
			f.Ends++
			f.add("E")
			f.name(value.Name)
		case xml.CharData:
			if len(value) > 0 {
				if !inText {
					f.add("D")
					inText = true
				}
				f.TextBytes += uint64(len(value))
				f.add(string(value))
			}
		case xml.Directive:
			return f, errors.New("DTD/directives are outside this experiment")
		}
	}
}

func scanNative(path string) (fingerprint, error) {
	return scanNativeMode(path, false)
}

func scanSAX(path string) (fingerprint, error) {
	return scanNativeMode(path, true)
}

func scanNativeMode(path string, sax bool) (fingerprint, error) {
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))
	var result C.probe_result
	if sax {
		result = C.scan_sax(name)
	} else {
		result = C.scan_xml(name)
	}
	f := fingerprint{uint64(result.hash), uint64(result.starts), uint64(result.ends), uint64(result.attributes), uint64(result.text_bytes), uint64(result.rows), uint64(result.cells)}
	if result.status != 0 {
		return f, fmt.Errorf("native parser failed (%d)", result.status)
	}
	return f, nil
}

func run() error {
	source := flag.String("source", "", "frozen XLSX source")
	expected := flag.String("sha256", "", "required frozen source digest")
	partName := flag.String("part", "xl/worksheets/sheet1.xml", "one selected package part")
	cache := flag.String("cache", ".cache/large-workflows", "owned scratch parent")
	report := flag.String("output", "", "optional exclusive JSON report")
	flag.Parse()
	if *source == "" || len(*expected) != 64 {
		return errors.New("source and its frozen sha256 are required")
	}
	codeHashes := make(map[string]string)
	for _, path := range []string{"experiments/xmlstream/main.go", "experiments/xmlstream/main_test.go", "experiments/xmlstream/probe.h"} {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		codeHashes[path] = fmt.Sprintf("%x", sha256.Sum256(data))
	}
	file, err := os.Open(*source)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err = io.Copy(hash, file); err != nil {
		return err
	}
	sourceHash := fmt.Sprintf("%x", hash.Sum(nil))
	if sourceHash != *expected {
		return errors.New("source digest differs from frozen workload")
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	archive, err := zip.NewReader(file, info.Size())
	if err != nil {
		return err
	}
	var selected *zip.File
	for _, part := range archive.File {
		if part.Name == *partName {
			if selected != nil {
				return errors.New("duplicate package part")
			}
			selected = part
		}
	}
	if selected == nil {
		return errors.New("part not found")
	}
	dir, err := os.MkdirTemp(*cache, "xmlstream-probe-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "selected.xml")
	output, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	input, err := selected.Open()
	if err != nil {
		output.Close()
		return err
	}
	hash.Reset()
	bytes, copyErr := io.Copy(io.MultiWriter(output, hash), input)
	if err = errors.Join(copyErr, input.Close(), output.Close()); err != nil {
		return err
	}
	var trials []trial
	var baseline fingerprint
	for repetition := range 3 {
		engines := []string{"go", "libxml2-reader", "libxml2-sax"}
		engines = append(engines[repetition:], engines[:repetition]...)
		for _, engine := range engines {
			start := time.Now()
			var result fingerprint
			if engine == "go" {
				result, err = scanGo(path)
			} else if engine == "libxml2-reader" {
				result, err = scanNative(path)
			} else {
				result, err = scanSAX(path)
			}
			elapsed := time.Since(start)
			if err != nil {
				return err
			}
			if len(trials) == 0 {
				baseline = result
			} else if result != baseline {
				return fmt.Errorf("token stream mismatch: %s: %+v != %+v", engine, result, baseline)
			}
			trials = append(trials, trial{engine, float64(elapsed) / float64(time.Millisecond), result})
		}
	}
	build, _ := debug.ReadBuildInfo()
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	after := sha256.New()
	if _, err = io.Copy(after, file); err != nil {
		return err
	}
	if fmt.Sprintf("%x", after.Sum(nil)) != sourceHash {
		return errors.New("source changed during diagnostic")
	}
	result := map[string]any{
		"acceptance": false, "scope": "parser-only; extracted XML, OS-cache-warm; no ZIP, SST, row store, queries, UI, or Go/native bridge in timing",
		"sourceSHA256": sourceHash, "part": *partName, "xmlBytes": bytes, "xmlSHA256": fmt.Sprintf("%x", hash.Sum(nil)),
		"go": runtime.Version(), "nativeCompiledVersion": C.GoString(C.probe_compiled_version()), "nativeRuntimeVersion": C.GoString(C.probe_runtime_version()),
		"trials":    trials,
		"buildInfo": build, "comparison": "noncryptographic canonical token fingerprint; not a decoded-cell oracle",
		"codeHashes": codeHashes, "sourceUnchanged": true,
	}
	if *report != "" {
		file, err := os.OpenFile(*report, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		if err = errors.Join(json.NewEncoder(file).Encode(result), file.Close()); err != nil {
			return err
		}
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
