package main

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestXSIndependentOracleAndMutations(t *testing.T) {
	python := os.Getenv("OPENCSV_ORACLE_PYTHON")
	if python == "" {
		var err error
		python, err = exec.LookPath("python3")
		if err != nil {
			t.Skip("independent oracle requires Python 3")
		}
	}
	const rows, columns, dictionary = 301, 24, 2000
	path := filepath.Join(t.TempDir(), "xs.xlsx")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	var shared, sheet strings.Builder
	fmt.Fprintf(&shared, `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" uniqueCount="%d">`, dictionary)
	for index := 0; index < dictionary; index++ {
		fmt.Fprintf(&shared, "<si><t>%s</t></si>", sharedValue(index))
	}
	shared.WriteString("</sst>")
	sheet.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`)
	for row := 0; row <= rows; row++ {
		fmt.Fprintf(&sheet, `<row r="%d">`, row+1)
		for column := 0; column < columns; column++ {
			ref := fmt.Sprintf("%c%d", 'A'+column, row+1)
			switch {
			case row == 0 || column%4 == 2:
				fmt.Fprintf(&sheet, `<c r="%s" t="inlineStr"><is><t>%s</t></is></c>`, ref, xsCellValue(row, column, dictionary))
			case column == 0:
				fmt.Fprintf(&sheet, `<c r="%s"><v>%d</v></c>`, ref, row)
			default:
				fmt.Fprintf(&sheet, `<c r="%s" t="s"><v>%d</v></c>`, ref, xsSharedIndex(row, column, dictionary))
			}
		}
		sheet.WriteString("</row>")
	}
	sheet.WriteString("</sheetData></worksheet>")
	for _, part := range []struct{ name, body string }{
		{"xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="SharedStrings"/></sheets></workbook>`},
		{"xl/sharedStrings.xml", shared.String()}, {"xl/worksheets/sheet1.xml", sheet.String()},
	} {
		writer, err := archive.Create(part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write([]byte(part.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	code := `import importlib.util,json,pathlib,sys,zipfile,warnings
spec=importlib.util.spec_from_file_location('oracle','verify-xs.py')
oracle=importlib.util.module_from_spec(spec);spec.loader.exec_module(oracle)
source=pathlib.Path(sys.argv[1])
contract={'fixture':'XS','generatorVersion':1,'rows':301,'columns':24,'sharedStrings':2000,'sharedStringValueBytes':62000,'sourceBytes':source.stat().st_size,'sourceSHA256':oracle.source_hash(source)}
result=oracle.verify(source,contract,True)
assert result['sheets'][0]['cells']==302*24
bad=dict(contract,sourceSHA256='0'*64)
try: oracle.verify(source,bad,True)
except ValueError: pass
else: raise AssertionError('bad source hash accepted')
try: oracle.verify(source,contract)
except ValueError: pass
else: raise AssertionError('small fixture accepted as frozen XS')
with zipfile.ZipFile(source) as archive: parts={name:archive.read(name) for name in archive.namelist()}
sheet='xl/worksheets/sheet1.xml';shared='xl/sharedStrings.xml'
mutations=[('dictionary',shared,lambda b:b.replace(b'shared-0001999',b'shared-000199X',1)),
 ('reference',sheet,lambda b:b.replace(b'<v>1999</v>',b'<v>2000</v>',1)),
 ('coordinate',sheet,lambda b:b.replace(b'r="X302"',b'r="W302"',1)),
 ('missing-row',sheet,lambda b:b[:b.rfind(b'<row ')]+b[b.rfind(b'</row>')+6:]),
 ('malformed-tail',sheet,lambda b:b[:-5]),
 ('outside-row',sheet,lambda b:b.replace(b'</worksheet>',b'<row r="303"/></worksheet>'))]
for name,part,mutate in mutations:
    target=source.with_name(name+'.xlsx');changed=mutate(parts[part]);assert changed!=parts[part]
    with zipfile.ZipFile(target,'w') as archive:
        for key,value in parts.items(): archive.writestr(key,changed if key==part else value)
    bad=dict(contract,sourceBytes=target.stat().st_size,sourceSHA256=oracle.source_hash(target))
    try: oracle.verify(target,bad,True)
    except (ValueError,oracle.ET.ParseError): pass
    else: raise AssertionError('corrupt workbook accepted: '+name)
target=source.with_name('duplicate.xlsx')
with warnings.catch_warnings():
    warnings.simplefilter('ignore',UserWarning)
    with zipfile.ZipFile(target,'w') as archive:
        for key,value in parts.items(): archive.writestr(key,value)
        archive.writestr(shared,parts[shared])
bad=dict(contract,sourceBytes=target.stat().st_size,sourceSHA256=oracle.source_hash(target))
try: oracle.verify(target,bad,True)
except ValueError: pass
else: raise AssertionError('duplicate part accepted')
assert source.stat().st_size==contract['sourceBytes'] and oracle.source_hash(source)==contract['sourceSHA256']
print(json.dumps(result))`
	output, err := exec.Command(python, "-B", "-c", code, path).CombinedOutput()
	if err != nil {
		t.Fatalf("independent XS oracle: %v\n%s", err, output)
	}
	var result workbookOracle
	if err := json.Unmarshal(output, &result); err != nil || len(result.Actions) != 9 {
		t.Fatal("invalid independent action results", err, string(output))
	}
	for action, expected := range result.Actions {
		order, err := xsActionRows(rows, dictionary, action)
		if err != nil || len(order) != expected.Rows || workbookRowsHash(order) != expected.SourceRowsSHA256 {
			t.Fatal("independent XS action order differs", action, expected, err)
		}
	}
	if _, err := xsActionRows(rows, dictionary, "invalid"); err == nil {
		t.Fatal("unknown action accepted")
	}
}
