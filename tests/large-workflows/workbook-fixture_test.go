package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/opencsv/opencsv/pkg/xlsx"
)

func TestSharedWorksheetUIFixtureValuesAndOwnership(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shared.xlsx")
	result, err := generateSharedSheetUIFixture(path)
	if err != nil || result["rows"] != 20001 || result["sheets"] != 2 || result["acceptance"] != false {
		t.Fatal(result, err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() < 10_000_000 {
		t.Fatal(info, err)
	}
	book, err := xlsx.OpenStream(context.Background(), file, info.Size(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	if book.SharedStrings().Count != 40000 {
		t.Fatal("fixture has no full shared dictionary", book.SharedStrings())
	}
	shape := workbookShape{"shared-storage-ui-only", 20000, 12, []string{"Data", "Other"}}
	for sheet, name := range shape.Sheets {
		count := 0
		err := book.WalkSheet(context.Background(), xlsx.DecodeOptions{SheetName: name}, func(row xlsx.StreamRow) error {
			if row.Index != count || len(row.Values) != 12 {
				return fmt.Errorf("invalid row %d: %+v", count, row)
			}
			for col, value := range row.Values {
				if want := workloadValue(shape, sheet, count, col); value != want {
					return fmt.Errorf("cell %s/%d/%d: %q != %q", name, count, col, value, want)
				}
			}
			count++
			return nil
		})
		if err != nil || count != 20001 {
			t.Fatal(sheet, count, err)
		}
	}
	if _, err := generateSharedSheetUIFixture(path); err == nil {
		t.Fatal("overwrote existing fixture")
	}
}

func TestCSVWorksheetUIFixtureValuesAndOwnership(t *testing.T) {
	for _, variant := range []struct{ padded, stored bool }{{false, false}, {true, false}, {true, true}} {
		padded, stored := variant.padded, variant.stored
		t.Run(fmt.Sprint("padded-", padded, "-stored-", stored), func(t *testing.T) {
			rows := [][]string{{"id", "value", "group", "payload"}, {"1", "001", "keep", ""},
				{"2", "9007199254740993", "drop", "comma,quote\"\n\u4e2d\U0001f600"}, {"3", " ", "keep", "tail"}}
			var input strings.Builder
			writer := csv.NewWriter(&input)
			writer.WriteAll(rows)
			if err := writer.Error(); err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			source, path := filepath.Join(root, "input.csv"), filepath.Join(root, "output.xlsx")
			if err := os.WriteFile(source, []byte(input.String()), 0600); err != nil {
				t.Fatal(err)
			}
			result, err := generateCSVSheetUIFixture(source, path, padded, stored)
			if err != nil || result["rows"] != len(rows) || result["sheets"] != 2 || result["acceptance"] != false {
				t.Fatal(result, err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if (len(raw) > 10<<20) != padded {
				t.Fatal("incorrect route size", padded, len(raw))
			}
			if stored {
				archive, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
				if err != nil {
					t.Fatal(err)
				}
				for _, part := range archive.File {
					if part.Method != zip.Store {
						t.Fatal("compressed part in stored fixture", part.Name)
					}
				}
			}
			book, err := xlsx.OpenStream(context.Background(), bytes.NewReader(raw), int64(len(raw)), t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer book.Close()
			count := 0
			err = book.WalkSheet(context.Background(), xlsx.DecodeOptions{SheetName: "Data"}, func(row xlsx.StreamRow) error {
				if row.Index != count || !reflect.DeepEqual(row.Values, rows[count]) {
					return fmt.Errorf("cell values changed: %+v", row)
				}
				count++
				return nil
			})
			if err != nil || count != len(rows) {
				t.Fatal(count, err)
			}
			if _, err := generateCSVSheetUIFixture(source, path, padded, stored); err == nil {
				t.Fatal("existing workbook overwritten")
			}
			if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, raw) {
				t.Fatal("existing workbook changed", err)
			}
			if after, err := os.ReadFile(source); err != nil || string(after) != input.String() {
				t.Fatal("source CSV changed", err)
			}
		})
	}
}

func TestWorkbookWorkloadDeterminismAndAllCellValues(t *testing.T) {
	shape := workbookShape{"test", 301, 32, []string{"North", "Central", "South"}}
	var first, second bytes.Buffer
	manifest, err := writeWorkloadWorkbook(context.Background(), &first, shape)
	if err != nil {
		t.Fatal(err)
	}
	other, err := writeWorkloadWorkbook(context.Background(), &second, shape)
	if err != nil || !bytes.Equal(first.Bytes(), second.Bytes()) || !reflect.DeepEqual(manifest, other) {
		t.Fatal("non-deterministic fixture", err)
	}
	book, err := xlsx.OpenStream(context.Background(), bytes.NewReader(first.Bytes()), int64(first.Len()), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	for sheet, name := range shape.Sheets {
		digest := sha256.New()
		rows, size := 0, int64(0)
		err := book.WalkSheet(context.Background(), xlsx.DecodeOptions{SheetName: name}, func(row xlsx.StreamRow) error {
			if row.Index != rows || len(row.Values) != shape.Columns {
				return fmt.Errorf("row coordinates: %+v", row)
			}
			for column, value := range row.Values {
				if value != workloadValue(shape, sheet, row.Index, column) {
					return fmt.Errorf("cell %d:%d: %q", row.Index, column, value)
				}
				hashWorkloadValue(digest, value)
				size += int64(len(value))
			}
			rows++
			return nil
		})
		if err != nil || rows != shape.Rows+1 || size != manifest.Sheets[sheet].DecodedValueBytes || fmt.Sprintf("%x", digest.Sum(nil)) != manifest.Sheets[sheet].DecodedSHA256 {
			t.Fatal(name, rows, size, err)
		}
	}
}

func TestWorkbookWorkloadOwnershipAndErrors(t *testing.T) {
	shape := workbookShape{"test", 17, 24, []string{"Data"}}
	root := t.TempDir()
	path := filepath.Join(root, "test.xlsx")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := generateWorkbookShape(ctx, shape, path); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
		t.Fatal(files, err)
	}
	if err := os.WriteFile(path, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := generateWorkbookShape(context.Background(), shape, path); err == nil {
		t.Fatal("overwrite accepted")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "existing" {
		t.Fatal(string(data), err)
	}
	if _, err := writeWorkloadWorkbook(context.Background(), failingFixtureWriter{}, shape); err == nil {
		t.Fatal("write failure ignored")
	}
	if _, err := workloadShape("unfrozen"); err == nil {
		t.Fatal("unknown workload accepted")
	}
	for _, name := range []string{"X250", "X1", "XM"} {
		shape, err := workloadShape(name)
		if err != nil {
			t.Fatal(err)
		}
		seen := make([]bool, shape.Rows)
		for row := 1; row <= shape.Rows; row++ {
			id := workloadID(row, shape.Rows)
			if seen[id-1] {
				t.Fatal("non-unique permutation", name, row)
			}
			seen[id-1] = true
		}
	}
}

func TestWorkbookIndependentOracle(t *testing.T) {
	python := os.Getenv("OPENCSV_ORACLE_PYTHON")
	if python == "" {
		var err error
		python, err = exec.LookPath("python3")
		if err != nil {
			t.Skip("independent oracle requires Python 3")
		}
	}
	path := filepath.Join(t.TempDir(), "oracle.xlsx")
	if _, err := generateWorkbookShape(context.Background(), workbookShape{"test", 301, 32, []string{"North", "South"}}, path); err != nil {
		t.Fatal(err)
	}
	code := `import importlib.util,json,pathlib,sys,copy,zipfile
spec=importlib.util.spec_from_file_location('oracle','verify-workbook.py')
oracle=importlib.util.module_from_spec(spec);spec.loader.exec_module(oracle)
source=sys.argv[1];manifest=json.loads(pathlib.Path(source+'.manifest.json').read_text())
result=oracle.verify(source,manifest,True)
assert len(result['sheets'])==2 and result['sheets'][1]['cells']==302*32
for field in ('decodedValueBytes','decodedSHA256','storedCells','xmlBytes','sharedStringValueBytes'):
    bad=copy.deepcopy(manifest);bad['sheets'][0][field]='bad' if field=='decodedSHA256' else -1
    try: oracle.verify(source,bad,True)
    except ValueError: pass
    else: raise AssertionError('bad manifest accepted: '+field)
assert oracle.decode_cell(oracle.ET.fromstring('<c xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" t="b"><v>1</v></c>'),[])=='TRUE'
result['tieActions']=oracle.action_oracles(15001)
print(json.dumps(result))`
	output, err := exec.Command(python, "-B", "-c", code, path).CombinedOutput()
	if err != nil {
		t.Fatalf("independent oracle: %v\n%s", err, output)
	}
	var oracle struct {
		workbookOracle
		TieActions map[string]workbookActionOracle `json:"tieActions"`
	}
	if err := json.Unmarshal(output, &oracle); err != nil {
		t.Fatal(err, string(output))
	}
	for count, actions := range map[int]map[string]workbookActionOracle{301: oracle.Actions, 15001: oracle.TieActions} {
		if len(actions) != 8 {
			t.Fatal("missing action oracle", actions)
		}
		for action, expected := range actions {
			rows, err := workbookActionRows(workbookShape{"test", count, 32, []string{"North", "South"}}, action)
			if err != nil || len(rows) != expected.Rows || workbookRowsHash(rows) != expected.SourceRowsSHA256 {
				t.Fatal("independent action order differs", count, action, expected, err)
			}
		}
	}
	if _, err := workbookActionRows(workbookShape{Rows: 301}, "invalid"); err == nil {
		t.Fatal("invalid action accepted")
	}
}

func TestFrozenWorkbookActionOracles(t *testing.T) {
	fixtures, err := readFrozenWorkbooks()
	if err != nil || len(fixtures) != 4 {
		t.Fatal(fixtures, err)
	}
	for name, fixture := range fixtures {
		shape, err := workbookProbeShape(name)
		actions := 8
		if name == "XS" {
			actions = 9
		}
		if err != nil || fixture.Manifest.Fixture != name || len(fixture.Manifest.Sheets) != len(shape.Sheets) || len(fixture.Actions) != actions {
			t.Fatal("invalid frozen workload", name, err)
		}
		for action, expected := range fixture.Actions {
			rows, err := workbookActionRows(shape, action)
			if err != nil || len(rows) != expected.Rows || workbookRowsHash(rows) != expected.SourceRowsSHA256 {
				t.Fatal("frozen action changed", name, action, err)
			}
		}
	}
}
