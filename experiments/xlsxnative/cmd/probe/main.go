//go:build xlsxnativebench

package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/opencsv/opencsv/experiments/xlsxnative"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

type sheetOracle struct {
	Sheet  string `json:"sheet"`
	Rows   int64  `json:"rowsIncludingHeader"`
	Cells  int64  `json:"cells"`
	Bytes  int64  `json:"decodedValueBytes"`
	Digest string `json:"decodedSHA256"`
}
type oracle struct {
	SourceSHA256  string        `json:"sourceSHA256"`
	SharedStrings int64         `json:"sharedStrings"`
	Sheets        []sheetOracle `json:"sheets"`
}
type workbook interface {
	WalkSheet(context.Context, xlsx.DecodeOptions, func(xlsx.StreamRow) error) error
	SharedStrings() xlsx.SharedStringStats
	Close() error
}

func sourceHash(ctx context.Context, source *os.File) (string, error) {
	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	hash := sha256.New()
	buffer := make([]byte, 1<<20)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, err := source.Read(buffer)
		if n > 0 {
			_, _ = hash.Write(buffer[:n])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

func run(ctx context.Context) (err error) {
	sourcePath := flag.String("source", "", "frozen XLSX source")
	oraclePath := flag.String("oracle", "", "independent full-cell oracle JSON")
	sha := flag.String("sha256", "", "expected source SHA-256 from the frozen contract")
	engine := flag.String("engine", "native", "native or go")
	output := flag.String("output", "", "exclusive report path")
	flag.Parse()
	if *sourcePath == "" || *oraclePath == "" || len(*sha) != 64 || *output == "" || (*engine != "native" && *engine != "go") {
		return errors.New("source, oracle, sha256, output and a valid engine are required")
	}
	if _, err := os.Stat(*output); !errors.Is(err, os.ErrNotExist) {
		return errors.New("report path must not exist")
	}
	data, err := os.ReadFile(*oraclePath)
	if err != nil {
		return err
	}
	var expected oracle
	if err := json.Unmarshal(data, &expected); err != nil {
		return err
	}
	if expected.SourceSHA256 != *sha || len(expected.Sheets) == 0 {
		return errors.New("independent oracle does not match frozen source")
	}
	file, err := os.Open(*sourcePath)
	if err != nil {
		return err
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return err
	}
	initialHash, err := sourceHash(ctx, file)
	if err != nil {
		return err
	}
	if initialHash != *sha {
		return errors.New("source digest differs")
	}
	root, err := os.MkdirTemp(filepath.Dir(*output), "xlsx-native-probe-*")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(root)) }()
	var book workbook
	var native *xlsx.NativeExperimentWorkbook
	started := time.Now()
	if *engine == "native" {
		native, err = xlsx.OpenNativeExperiment(ctx, file, before.Size(), root)
		book = native
	} else {
		book, err = xlsx.OpenStream(ctx, file, before.Size(), root)
	}
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, book.Close()) }()
	openMs := float64(time.Since(started)) / float64(time.Millisecond)
	if book.SharedStrings().Count != expected.SharedStrings {
		return errors.New("dictionary count differs")
	}
	var sheets []map[string]any
	for _, wanted := range expected.Sheets {
		var rows, cells, valueBytes int64
		digest := sha256.New()
		var length [8]byte
		started := time.Now()
		err = book.WalkSheet(ctx, xlsx.DecodeOptions{SheetName: wanted.Sheet}, func(row xlsx.StreamRow) error {
			if int64(row.Index) != rows || len(row.MissingFormulaCache) != 0 {
				return errors.New("row coordinate or formula cache differs")
			}
			for _, value := range row.Values {
				binary.LittleEndian.PutUint64(length[:], uint64(len(value)))
				_, _ = digest.Write(length[:])
				_, _ = io.WriteString(digest, value)
				cells++
				valueBytes += int64(len(value))
			}
			rows++
			return nil
		})
		elapsed := float64(time.Since(started)) / float64(time.Millisecond)
		if err != nil {
			return err
		}
		got := sheetOracle{wanted.Sheet, rows, cells, valueBytes, fmt.Sprintf("%x", digest.Sum(nil))}
		if got != wanted {
			return fmt.Errorf("full sheet oracle mismatch: got %+v; want %+v", got, wanted)
		}
		sheets = append(sheets, map[string]any{"oracle": got, "scanAndDigestMs": elapsed, "exactEOF": true})
	}
	stats := book.SharedStrings()
	if stats.CachedBytes > 4<<20 {
		return errors.New("shared string cache exceeds 4 MiB")
	}
	peakBridge := uint64(0)
	if native != nil {
		peakBridge = native.PeakBridgeBytes
		var expectedCells int64
		for _, sheet := range expected.Sheets {
			expectedCells += sheet.Cells
		}
		if native.DecodedCells != expectedCells {
			return errors.New("native cell transport count differs")
		}
	}
	if err := book.Close(); err != nil {
		return err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	if len(entries) != 0 {
		return errors.New("owned dictionary leaked")
	}
	afterHash, err := sourceHash(ctx, file)
	if err != nil {
		return err
	}
	after, err := file.Stat()
	if err != nil {
		return err
	}
	if afterHash != initialHash || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return errors.New("source changed")
	}
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return err
	}
	if runtime.GOOS != "darwin" {
		return errors.New("this RSS diagnostic requires macOS byte units")
	}
	build, ok := debug.ReadBuildInfo()
	if !ok {
		return errors.New("missing prototype build identity")
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	binaryFile, err := os.Open(executable)
	if err != nil {
		return err
	}
	binaryHash, hashErr := sourceHash(ctx, binaryFile)
	if err := errors.Join(hashErr, binaryFile.Close()); err != nil {
		return err
	}
	report := map[string]any{"acceptance": false, "complete": true, "engine": *engine, "libxmlVersion": xlsxnative.Version(),
		"scope":  "isolated full XLSX decoder; not product preparation/query/UI timing; source prehash warms cache; scan includes identical SHA-256 work",
		"source": *sourcePath, "sourceSHA256": afterHash, "sourceStatUnchanged": true,
		"oracleSHA256": fmt.Sprintf("%x", sha256.Sum256(data)), "openIncludingDictionaryMs": openMs,
		"sheets": sheets, "sharedStrings": stats, "peakBridgeBufferBytes": peakBridge,
		"processMaxRSSBytes": usage.Maxrss, "rssScope": "whole standalone process high water, including source hashing; not a sampled incremental acceptance gate",
		"privateDictionaryRemoved": true, "scratchRoot": root, "goVersion": runtime.Version(),
		"executable": executable, "binarySHA256": binaryHash, "buildInfo": build.String(),
		"gcEnvironment": os.Getenv("GOGC"), "goMemoryLimitEnvironment": os.Getenv("GOMEMLIMIT")}
	if err := os.Remove(root); err != nil {
		return err
	}
	report["scratchRootRemoved"] = true
	encoded, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	result, err := os.OpenFile(*output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, writeErr := result.Write(append(encoded, '\n'))
	if err := errors.Join(writeErr, result.Close()); err != nil {
		return err
	}
	fmt.Println(string(encoded))
	return nil
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
