"""Independent stdlib oracle for the original high-cardinality XS fixture."""
import argparse
import hashlib
import json
import pathlib
import struct
import sys
import time
import xml.etree.ElementTree as ET
import zipfile

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
MASK = (1 << 64) - 1
FROZEN = {'fixture': 'XS', 'generatorVersion': 1, 'rows': 250000, 'columns': 24,
          'sharedStrings': 2000000, 'sharedStringValueBytes': 62000000,
          'sourceBytes': 71424731,
          'sourceSHA256': 'bc71c2dac780c126e26fac7e9cb63778beb0ced6b3cdbbab60b141f506e2b4f0'}


def shared_value(index):
    value = ((index + 1) * 0x9e3779b97f4a7c15) & MASK
    value = ((value ^ (value >> 30)) * 0xbf58476d1ce4e5b9) & MASK
    return f'shared-{index:07d}-{value:016x}'


def shared_index(row, column, count):
    return count - row if column == 1 else (row * 37 + column * 7919) % count


def source_hash(source):
    digest = hashlib.sha256()
    with open(source, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def action_oracles(rows, strings):
    orders = {'open': range(rows + 1), 'search-prefix': [1],
              'search-middle': [rows // 2], 'search-tail': [rows],
              'search-absent': [], 'search-many': range(1, rows + 1),
              'filter': range(1, rows // 100 + 1), 'sort1': range(rows, 0, -1),
              'sort3': sorted(range(1, rows + 1),
                              key=lambda row: ((row - 1) % 28, shared_index(row, 3, strings), -row))}
    result = {}
    for action, order in orders.items():
        digest = hashlib.sha256()
        count = 0
        for row in order:
            digest.update(struct.pack('<Q', row))
            count += 1
        result[action] = {'rows': count, 'sourceRowsSHA256': digest.hexdigest()}
    return result


def verify(source, contract=FROZEN, allow_test_shape=False):
    started = time.monotonic()
    if not allow_test_shape and contract != FROZEN:
        raise ValueError('XS contract differs from the original frozen source')
    rows, columns, strings = (contract[key] for key in ('rows', 'columns', 'sharedStrings'))
    if (contract['fixture'] != 'XS' or contract['generatorVersion'] != 1 or
            not 2 <= rows < 1048576 or not 4 <= columns <= 26 or strings <= rows):
        raise ValueError('invalid XS shape')
    digest_before = source_hash(source)
    if (pathlib.Path(source).stat().st_size != contract['sourceBytes'] or
            digest_before != contract['sourceSHA256']):
        raise ValueError('XS source bytes/hash differ')
    with zipfile.ZipFile(source) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError('duplicate ZIP part')
        workbook = ET.fromstring(archive.read('xl/workbook.xml'))
        if [node.get('name') for node in workbook.findall(f'{NS}sheets/{NS}sheet')] != ['SharedStrings']:
            raise ValueError('worksheet list differs')
        shared_count = shared_bytes = 0
        with archive.open('xl/sharedStrings.xml') as stream:
            iterator = ET.iterparse(stream, events=('start', 'end'))
            _, root = next(iterator)
            if root.tag != NS + 'sst' or root.get('uniqueCount') != str(strings):
                raise ValueError('shared-string root/count differs')
            for event, elem in iterator:
                if event != 'end' or elem.tag != NS + 'si':
                    continue
                if len(elem) != 1 or elem[0].tag != NS + 't' or len(elem[0]):
                    raise ValueError('shared-string structure differs')
                value = elem[0].text or ''
                if shared_count >= strings or value != shared_value(shared_count):
                    raise ValueError(f'shared string differs at {shared_count}')
                shared_bytes += len(value.encode('utf8'))
                shared_count += 1
                root.remove(elem)
            if len(root) or (root.text or '').strip():
                raise ValueError('unexpected shared-string content')
        if shared_count != strings or shared_bytes != contract['sharedStringValueBytes']:
            raise ValueError('incomplete shared-string table')
        digest = hashlib.sha256()
        row_count = cell_count = value_bytes = 0
        used = bytearray(strings)
        with archive.open('xl/worksheets/sheet1.xml') as stream:
            iterator = ET.iterparse(stream, events=('start', 'end'))
            _, root = next(iterator)
            if root.tag != NS + 'worksheet':
                raise ValueError('worksheet root differs')
            sheet_data = None
            for event, elem in iterator:
                if event == 'start' and elem.tag == NS + 'sheetData':
                    if sheet_data is not None:
                        raise ValueError('duplicate sheetData')
                    sheet_data = elem
                if event != 'end' or elem.tag != NS + 'row':
                    continue
                if (sheet_data is None or row_count > rows or elem.get('r') != str(row_count + 1) or
                        len(elem) != columns):
                    raise ValueError('row count/coordinate differs')
                for column, cell in enumerate(elem):
                    if cell.tag != NS + 'c' or cell.get('r') != f'{chr(65 + column)}{row_count + 1}':
                        raise ValueError('cell coordinate differs')
                    if row_count == 0 or column % 4 == 2:
                        expected = f'field_{column:02d}' if row_count == 0 else f'2026-05-{(row_count - 1) % 28 + 1:02d}'
                        if (cell.get('t') != 'inlineStr' or len(cell) != 1 or cell[0].tag != NS + 'is' or
                                len(cell[0]) != 1 or cell[0][0].tag != NS + 't' or len(cell[0][0])):
                            raise ValueError('inline cell structure differs')
                        value = cell[0][0].text or ''
                        if value != expected:
                            raise ValueError('inline value differs')
                    else:
                        if len(cell) != 1 or cell[0].tag != NS + 'v' or len(cell[0]):
                            raise ValueError('value cell structure differs')
                        raw = cell[0].text or ''
                        if column == 0:
                            if cell.get('t', '') != '' or raw != str(row_count):
                                raise ValueError('numeric ID differs')
                            value = raw
                        else:
                            index = shared_index(row_count, column, strings)
                            if cell.get('t') != 's' or raw != str(index) or not 0 <= index < strings:
                                raise ValueError('shared-string reference differs')
                            # Every dictionary entry was independently decoded and checked above.
                            value = shared_value(index)
                            used[index] = 1
                    encoded = value.encode('utf8')
                    digest.update(struct.pack('<Q', len(encoded)))
                    digest.update(encoded)
                    value_bytes += len(encoded)
                    cell_count += 1
                row_count += 1
                sheet_data.remove(elem)
                if row_count % 100000 == 0:
                    print(json.dumps({'phase': 'xs-oracle-progress', 'rows': row_count}), flush=True)
            if (sheet_data is None or len(sheet_data) or len(root) != 1 or root[0] is not sheet_data or
                    row_count != rows + 1 or cell_count != (rows + 1) * columns):
                raise ValueError('incomplete or unexpected worksheet content')
        sheet = {'name': 'SharedStrings', 'path': 'xl/worksheets/sheet1.xml', 'rows': rows, 'columns': columns,
                 'storedCells': cell_count, 'decodedValueBytes': value_bytes, 'decodedSHA256': digest.hexdigest(),
                 'sharedStringsUsed': sum(used), 'sharedStringValueBytes': sum(used) * 31,
                 'xmlBytes': archive.getinfo('xl/worksheets/sheet1.xml').file_size}
        manifest = {'fixture': 'XS', 'generator': 'opencsv.shared-strings-workload', 'generatorVersion': 1,
                    'seed': 0, 'sourceBytes': contract['sourceBytes'], 'sourceSHA256': digest_before,
                    'sharedStrings': shared_count, 'sharedStringValueBytes': shared_bytes,
                    'sharedStringXMLBytes': archive.getinfo('xl/sharedStrings.xml').file_size, 'sheets': [sheet]}
    if source_hash(source) != digest_before:
        raise ValueError('source changed during independent verification')
    return {'acceptance': False, 'oracle': 'independent Python stdlib ZIP/XML; every dictionary entry, cell/type/reference/coordinate through XML EOF; source hash before/after',
            'fixture': 'XS', 'sourceSHA256': digest_before, 'sharedStrings': shared_count,
            'sheets': [{'sheet': sheet['name'], 'rowsIncludingHeader': row_count, 'cells': cell_count,
                        'decodedValueBytes': value_bytes, 'decodedSHA256': sheet['decodedSHA256']}],
            'actions': action_oracles(rows, strings), 'manifest': manifest, 'python': sys.version,
            'elapsedSeconds': time.monotonic() - started}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source')
    parser.add_argument('--output', required=True)
    parser.add_argument('--manifest-output')
    args = parser.parse_args()
    for path in (args.output, args.manifest_output):
        if path and pathlib.Path(path).exists():
            raise FileExistsError(path)
    result = verify(args.source)
    with open(args.output, 'x') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    if args.manifest_output:
        with open(args.manifest_output, 'x') as output:
            json.dump(result['manifest'], output, indent=2)
            output.write('\n')
    print(json.dumps(result), flush=True)
