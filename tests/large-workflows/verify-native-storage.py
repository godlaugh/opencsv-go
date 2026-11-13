"""Independent stdlib value/byte oracle for the existing native-recovery fixture."""
import csv
import hashlib
import json
import pathlib
import sys
import xml.etree.ElementTree as ET
import zipfile

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
TOTAL = 20000


def expected_row(index):
    if index == 0:
        return ['id', 'category', 'note']
    return [str(index), f'group_{index % 3}', 'x' * 8192 + f'key-{index:06d}']


def verify_rows(rows):
    decoded = 0
    digest = hashlib.sha256()
    window = []
    count = 0
    for index, row in enumerate(rows):
        if index > TOTAL or row != expected_row(index):
            raise ValueError(f'full value/row mismatch at {index}')
        decoded += sum(len(value.encode('utf-8')) for value in row)
        if index:
            window.append(row)
            if len(window) == 160:
                digest.update(json.dumps(window, ensure_ascii=False, separators=(',', ':')).encode())
                window.clear()
        count += 1
    if count != TOTAL + 1:
        raise ValueError(f'incomplete source: {count} rows')
    # Match the UI oracle's final EOF window even for an exact 160-row multiple.
    digest.update(json.dumps(window, ensure_ascii=False, separators=(',', ':')).encode())
    return decoded, digest.hexdigest()


def xml_rows(archive):
    names = archive.namelist()
    if len(set(names)) != len(names) or 'xl/sharedStrings.xml' in names:
        raise ValueError('unexpected shared strings or duplicated package parts')
    workbook = ET.fromstring(archive.read('xl/workbook.xml'))
    sheets = workbook.findall(f'{NS}sheets/{NS}sheet')
    if len(sheets) != 1 or sheets[0].get('name') != 'Data':
        raise ValueError('unexpected worksheet manifest')
    with archive.open('xl/worksheets/sheet1.xml') as source:
        count = 0
        for _, row in ET.iterparse(source, events=('end',)):
            if row.tag != NS + 'row':
                continue
            count += 1
            if row.get('r') != str(count):
                raise ValueError('noncontiguous worksheet row')
            cells = row.findall(NS + 'c')
            if [cell.get('r') for cell in cells] != [f'{column}{count}' for column in 'ABC']:
                raise ValueError('wrong worksheet coordinates')
            values = []
            for cell in cells:
                kind = cell.get('t', '')
                if kind not in ('', 'inlineStr'):
                    raise ValueError('unexpected worksheet cell type')
                values.append(''.join(node.text or '' for node in cell.iter(NS + 't'))
                              if kind == 'inlineStr' else cell.findtext(NS + 'v', ''))
            yield values
            row.clear()


def verify(path):
    path = pathlib.Path(path)
    format = path.suffix[1:]
    if format not in ('csv', 'xlsx'):
        raise ValueError('expected CSV or XLSX fixture')
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    if format == 'csv':
        with path.open(encoding='utf-8', newline='') as source:
            decoded, values = verify_rows(csv.reader(source))
        # All cells are unquoted ASCII; include two delimiters and LF per row.
        if path.stat().st_size != decoded + 3 * (TOTAL + 1):
            raise ValueError('unexpected CSV serialization bytes')
    else:
        with zipfile.ZipFile(path) as archive:
            decoded, values = verify_rows(xml_rows(archive))
    return {'sourceBytes': path.stat().st_size, 'sourceSHA256': digest.hexdigest(),
            'rows': TOTAL, 'columns': 3, 'decodedValueBytes': decoded,
            'sharedStringValueBytes': 0, 'valuesSHA256': values,
            'sheet': 'Data' if format == 'xlsx' else None,
            'worksheetPath': 'xl/worksheets/sheet1.xml' if format == 'xlsx' else None}


if __name__ == '__main__':
    print(json.dumps({pathlib.Path(path).suffix[1:]: verify(path) for path in sys.argv[1:]}, indent=2))
