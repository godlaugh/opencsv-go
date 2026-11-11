"""Independent stdlib ZIP/XML oracle for the frozen workload generator, not app code."""
import argparse
import datetime
import hashlib
import json
import pathlib
import struct
import sys
import time
import xml.etree.ElementTree as ET
import zipfile

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
HEADERS = ['id', 'segment', 'date', 'amount', 'name', 'precision', 'flag', 'marker', 'cached', 'note', 'status', 'blank']
SHAPES = {'X250': (250000, 24, ['Data']), 'X1': (1000000, 32, ['Data']), 'XM': (500000, 32, ['North', 'Central', 'South'])}
DATES = [(datetime.date(2026, 1, 1) + datetime.timedelta(days=i)).isoformat() for i in range(365)]
MASK = (1 << 64) - 1


def shared_value(index):
    value = ((index + 31) * 0x9e3779b97f4a7c15) & MASK
    value = ((value ^ (value >> 30)) * 0xbf58476d1ce4e5b9) & MASK
    value = ((value ^ (value >> 27)) * 0x94d049bb133111eb) & MASK
    return f'name-{index:07d}-{value ^ (value >> 31):016x}'


def column_name(column):
    value = ''
    column += 1
    while column:
        column, digit = divmod(column - 1, 26)
        value = chr(65 + digit) + value
    return value


def expected_row(row, count, columns, sheet, shared):
    if row == 0:
        return [HEADERS[col] if col < len(HEADERS) else f'field_{col:02d}' for col in range(columns)]
    unique = ((row - 1) * 104729 + 31) % count + 1
    marker = {1: 'prefix-hit', count // 2: 'middle-hit', count: 'tail-hit'}.get(row, 'many-hit' if row % 5 == 0 else 'ordinary')
    result = [str(unique), f'group_{(row - 1) % 100:02d}', DATES[(row - 1) % 365],
              f'{unique % 100000}.{row % 100:02d}', shared[sheet * count + row - 1],
              f'9007199254740993.{row:06d}', 'TRUE' if row % 2 == 0 else 'FALSE', marker,
              str(unique + 1), f'sheet {sheet + 1} row {row}: \u4e2d\u6587 & <value>\nnext',
              '#N/A' if row % 10000 == 0 else 'ok', '' if row % 2 == 0 else 'present']
    for col in range(12, columns):
        result.append(str(unique * (col + 3) % 10000019) if col % 3 == 0 else
                      shared[sheet * count + (row - 1 + col * 7919) % count] if col % 3 == 1 else
                      f's{sheet + 1}-r{row}-c{col + 1}')
    return result


def decode_cell(cell, shared):
    kind = cell.get('t', '')
    raw = cell.findtext(NS + 'v', '')
    if kind == 's':
        index = int(raw)
        if not 0 <= index < len(shared):
            raise ValueError('shared-string reference outside table')
        return shared[index]
    if kind == 'inlineStr':
        return ''.join(node.text or '' for node in cell.iter(NS + 't'))
    if kind == 'b':
        if raw not in ('0', '1'):
            raise ValueError('invalid boolean')
        return 'TRUE' if raw == '1' else 'FALSE'
    if cell.get('s') == '1':
        return (datetime.date(1899, 12, 30) + datetime.timedelta(days=int(raw))).isoformat()
    return raw


def action_oracles(count):
    def marker(row):
        return {1: 'prefix-hit', count // 2: 'middle-hit', count: 'tail-hit'}.get(row, 'many-hit' if row % 5 == 0 else 'ordinary')

    orders = {
        'open': range(count + 1),
        'search-prefix': [1], 'search-tail': [count], 'search-absent': [],
        'search-many': (row for row in range(1, count + 1) if marker(row) == 'many-hit'),
        'filter': range(4, count + 1, 100),
        'sort1': sorted(range(1, count + 1), key=lambda row: -(((row - 1) * 104729 + 31) % count + 1)),
        'sort3': sorted(range(1, count + 1), key=lambda row: ((row - 1) % 100, (row - 1) % 365, marker(row))),
    }
    result = {}
    for action, rows in orders.items():
        digest = hashlib.sha256()
        total = 0
        for row in rows:
            digest.update(struct.pack('<Q', row))
            total += 1
        result[action] = {'rows': total, 'sourceRowsSHA256': digest.hexdigest()}
    return result


def verify(source, manifest, allow_test_shape=False):
    started = time.monotonic()
    if manifest['generator'] != 'opencsv.workbook-workload' or manifest['generatorVersion'] != 1 or manifest['seed'] != 31:
        raise ValueError('unsupported generator contract')
    specs = manifest['sheets']
    if not allow_test_shape:
        rows, columns, names = SHAPES[manifest['fixture']]
        if [(s['name'], s['rows'], s['columns']) for s in specs] != [(name, rows, columns) for name in names]:
            raise ValueError('workload shape differs from frozen definition')
    count = specs[0]['rows']
    if manifest['sharedStrings'] != count * len(specs):
        raise ValueError('incorrect shared-string count')
    source_hash = hashlib.sha256()
    with open(source, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            source_hash.update(block)
    if pathlib.Path(source).stat().st_size != manifest['sourceBytes'] or source_hash.hexdigest() != manifest['sourceSHA256']:
        raise ValueError('source bytes/hash differ from manifest')
    results = []
    with zipfile.ZipFile(source) as archive:
        shared = []
        byte_counts = [0] * len(specs)
        with archive.open('xl/sharedStrings.xml') as stream:
            iterator = ET.iterparse(stream, events=('start', 'end'))
            _, root = next(iterator)
            for event, elem in iterator:
                if event != 'end' or elem.tag != NS + 'si':
                    continue
                actual = ''.join(node.text or '' for node in elem.iter(NS + 't'))
                if actual != shared_value(len(shared)):
                    raise ValueError(f'shared string differs at {len(shared)}')
                byte_counts[len(shared) // count] += len(actual.encode('utf8'))
                shared.append(actual)
                root.remove(elem)
        if len(shared) != manifest['sharedStrings'] or sum(byte_counts) != manifest['sharedStringValueBytes']:
            raise ValueError('shared-string totals differ')
        if archive.getinfo('xl/sharedStrings.xml').file_size != manifest['sharedStringXMLBytes']:
            raise ValueError('shared-string XML byte count differs')
        workbook = ET.fromstring(archive.read('xl/workbook.xml'))
        if [node.get('name') for node in workbook.findall(f'{NS}sheets/{NS}sheet')] != [s['name'] for s in specs]:
            raise ValueError('worksheet list differs')
        for sheet, spec in enumerate(specs):
            digest = hashlib.sha256()
            actual_rows = cell_count = value_bytes = 0
            if archive.getinfo(spec['path']).file_size != spec['xmlBytes']:
                raise ValueError('worksheet XML byte count differs')
            with archive.open(spec['path']) as stream:
                sheet_data = None
                for event, elem in ET.iterparse(stream, events=('start', 'end')):
                    if event == 'start' and elem.tag == NS + 'sheetData':
                        sheet_data = elem
                    if event != 'end' or elem.tag != NS + 'row':
                        continue
                    if int(elem.get('r')) != actual_rows + 1 or len(elem) != spec['columns']:
                        raise ValueError('row/cell coordinates differ')
                    expected = expected_row(actual_rows, spec['rows'], spec['columns'], sheet, shared)
                    for column, cell in enumerate(elem):
                        if cell.tag != NS + 'c' or cell.get('r') != f'{column_name(column)}{actual_rows + 1}':
                            raise ValueError('cell coordinates differ')
                        value = decode_cell(cell, shared)
                        if value != expected[column]:
                            raise ValueError(f'{spec["name"]} cell {actual_rows}:{column} differs: {value!r} != {expected[column]!r}')
                        if actual_rows and column == 8 and cell.findtext(NS + 'f') != f'A{actual_rows + 1}+1':
                            raise ValueError('formula/cache contract differs')
                        encoded = value.encode('utf8')
                        digest.update(struct.pack('<Q', len(encoded)))
                        digest.update(encoded)
                        cell_count += 1
                        value_bytes += len(encoded)
                    actual_rows += 1
                    sheet_data.remove(elem)
                    if actual_rows % 100000 == 0:
                        print(json.dumps({'phase': 'oracle-progress', 'sheet': spec['name'], 'rows': actual_rows}), flush=True)
            if (actual_rows != spec['rows'] + 1 or cell_count != spec['storedCells'] or value_bytes != spec['decodedValueBytes'] or
                    digest.hexdigest() != spec['decodedSHA256'] or byte_counts[sheet] != spec['sharedStringValueBytes']):
                raise ValueError('complete decoded sheet totals/digest differ')
            results.append({'sheet': spec['name'], 'rowsIncludingHeader': actual_rows, 'cells': cell_count,
                            'decodedValueBytes': value_bytes, 'decodedSHA256': digest.hexdigest()})
    return {'acceptance': False, 'oracle': 'independent Python stdlib ZIP/XML, every coordinate/value/formula cache, length-prefixed UTF-8 digest',
            'fixture': manifest['fixture'], 'sourceSHA256': source_hash.hexdigest(), 'sharedStrings': len(shared), 'sheets': results,
            'actions': action_oracles(count), 'python': sys.version, 'elapsedSeconds': time.monotonic() - started}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    manifest = json.loads(pathlib.Path(args.source + '.manifest.json').read_text())
    result = verify(args.source, manifest)
    with open(args.output, 'x') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    print(json.dumps(result), flush=True)
