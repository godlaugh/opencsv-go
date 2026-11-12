import test from 'node:test';
import assert from 'node:assert/strict';
import { compositionFixtures, compositionRow, compositionSources, compositionKeys, compositionCSV } from './composition-oracle.mjs';

test('independent row oracle preserves CSV decimals and workbook precision, sheets and formula caches', () => {
  const csv = compositionFixtures[0], xlsx = compositionFixtures[3];
  assert.deepEqual(compositionRow(csv, 1).slice(0, 9), ['1', 'segment_0', '2026-05-01', 'note row 1 col 4', '1.00', 'segment_0', '2026-05-01', 'note row 1 col 8', '1.57']);
  assert.equal(compositionRow(csv, 50_000_000)[12], '107142857.14');
  const row = compositionRow(xlsx, 500000, 2);
  assert.equal(row.length, 32);
  assert.deepEqual(row.slice(0, 4), ['395303', 'group_99', '2026-11-11', '95303.00']);
  assert.equal(row[5], '9007199254740993.500000');
  assert.deepEqual(row.slice(6, 12), ['TRUE', 'tail-hit', '395304', 'sheet 3 row 500000: \u4e2d\u6587 & <value>\nnext', '#N/A', '']);
  assert.equal(row[14], 's3-r500000-c15');
  assert.notEqual(row[4], compositionRow(xlsx, 500000, 0)[4]);
  assert.equal(compositionCSV(['a', 'x,y', '"', 'a\nb']), 'a,"x,y","""","a\nb"');
});

test('algebraic full-result oracle agrees with independent value-based filter and stable sort', () => {
  for (const format of ['csv', 'xlsx']) {
    const spec = { format, rows: 10000, columns: format === 'csv' ? 16 : 32 };
    for (const replacement of [false, true]) {
      const input = Array.from({ length: spec.rows }, (_, index) => ({ source: index + 1, cells: compositionRow(spec, index + 1) }))
        .filter(({ cells }) => format === 'csv' ? replacement ? Number(cells[0]) <= 100 : Number(cells[0]) > 9900 : cells[1] === (replacement ? 'group_98' : 'group_99'));
      for (let count = 0; count <= 3; count++) {
        const expected = [...input].sort((a, b) => {
          for (const key of compositionKeys.slice(0, count)) {
            const left = a.cells[key.column], right = b.cells[key.column];
            const compare = key.mode === 'number' ? Number(left) - Number(right) : left < right ? -1 : left > right ? 1 : 0;
            if (compare) return key.descending ? -compare : compare;
          }
          return 0;
        }).map(row => row.source);
        assert.deepEqual(compositionSources(spec, replacement, count), expected);
      }
    }
  }
});
