import test from 'node:test';
import assert from 'node:assert/strict';
import { compositionFixtures, compositionRow, compositionFilter, compositionSources, compositionKeys } from './composition-oracle.mjs';
import { lifecycleFixtures, lifecycleRow, lifecycleFilter, lifecycleSources, lifecycleKeys, lifecycleTailColumn, lifecycleNativeEngines } from './lifecycle-oracle.mjs';

test('lifecycle native counts include position maps only above their existing preparation boundary', () => {
  for (const fixture of lifecycleFixtures) assert.equal(lifecycleNativeEngines(fixture), fixture.name === 'XS' ? 2 : 4);
  assert.equal(lifecycleNativeEngines({ rows: 409500 }), 2);
  assert.equal(lifecycleNativeEngines({ rows: 409600 }), 4);
});

test('lifecycle extension preserves all existing composition fixture contracts', () => {
  assert.deepEqual(lifecycleFixtures.slice(0, compositionFixtures.length), compositionFixtures);
  for (const fixture of compositionFixtures) {
    const spec = { ...fixture, rows: 10000 };
    assert.deepEqual(lifecycleKeys(spec), compositionKeys);
    assert.equal(lifecycleTailColumn(spec), spec.format === 'csv' ? 3 : 14);
    for (let sheet = 0; sheet < spec.sheets.length; sheet++) for (const row of [0, 1, 9999, 10000]) {
      assert.deepEqual(lifecycleRow(spec, row, sheet), compositionRow(spec, row, sheet));
    }
    for (const replacement of [false, true]) {
      assert.equal(lifecycleFilter(spec, replacement), compositionFilter(spec, replacement));
      for (let keys = 0; keys <= 3; keys++) {
        assert.deepEqual(lifecycleSources(spec, replacement, keys), compositionSources(spec, replacement, keys));
      }
    }
  }
});

test('XS lifecycle keeps the frozen two-million-string workload and unique shared-string tail', () => {
  const spec = lifecycleFixtures.find(spec => spec.name === 'XS');
  assert.deepEqual([spec.rows, spec.columns, spec.sharedStrings, spec.bytes, spec.sheets],
    [250000, 24, 2000000, 71424731, ['SharedStrings']]);
  assert.equal(spec.sha256, 'bc71c2dac780c126e26fac7e9cb63778beb0ced6b3cdbbab60b141f506e2b4f0');
  assert.equal(lifecycleFilter(spec), 'where CAST(c1 AS number) <= 2500');
  assert.equal(lifecycleFilter(spec, true), 'where CAST(c1 AS number) > 247500');
  assert.match(lifecycleRow(spec, 1)[1], /^shared-1999999-/);
  const sources = lifecycleSources(spec, false, 3), column = lifecycleTailColumn(spec);
  const match = lifecycleRow(spec, sources.at(-1))[column];
  assert.match(match, /^shared-/);
  assert.equal(sources.flatMap(row => lifecycleRow(spec, row)).filter(value => value === match).length, 1);
  assert.equal(lifecycleSources(spec, true).length, 2500);
  assert.equal(lifecycleSources(spec, true)[0], 247501);
  assert.equal(lifecycleSources(spec, true).at(-1), spec.rows);
});

test('XS lifecycle algebra agrees with independently filtered and value-sorted rows', () => {
  const spec = { ...lifecycleFixtures.find(spec => spec.name === 'XS'), rows: 10000 };
  const rows = Array.from({ length: spec.rows }, (_, index) => ({ source: index + 1, cells: lifecycleRow(spec, index + 1) }));
  for (const replacement of [false, true]) {
    const filtered = rows.filter(({ cells }) => replacement ? Number(cells[0]) > 9900 : Number(cells[0]) <= 100);
    for (let count = 0; count <= 3; count++) {
      const expected = [...filtered].sort((a, b) => {
        for (const key of lifecycleKeys(spec).slice(0, count)) {
          const left = a.cells[key.column], right = b.cells[key.column];
          const compare = key.mode === 'number' ? Number(left) - Number(right) : left < right ? -1 : left > right ? 1 : 0;
          if (compare) return key.descending ? -compare : compare;
        }
        return 0;
      }).map(row => row.source);
      assert.deepEqual(lifecycleSources(spec, replacement, count), expected);
    }
  }
});
