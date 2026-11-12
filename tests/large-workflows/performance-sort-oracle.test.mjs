import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performanceFixtures, performanceRow, sortActions, sortWorkload, workbookManifests } from './performance-oracle.mjs';

test('sort workloads retain the frozen one/three-key definitions and original timing gates', () => {
  assert.deepEqual(sortActions, ['sort-one-key', 'sort-three-key']);
  assert.deepEqual(performanceFixtures.map(spec => [spec.label, sortWorkload(spec, sortActions[0]).limitMs]), [
    ['C100', 5000], ['C1', 20000], ['C10', 180000], ['X250', 15000], ['X1', 90000],
    ['XM-North', 45000], ['XM-Central', 45000], ['XM-South', 45000], ['XS', 90000],
  ]);
  for (const spec of performanceFixtures) {
    assert.deepEqual(sortWorkload(spec, sortActions[0]).keys, [{ column: 0, mode: 'number', descending: true }]);
    const expected = spec.name === 'XS' ? [[2, 'date', false], [3, 'text', false], [0, 'number', true]]
      : [[1, 'text', false], [2, 'date', false], spec.format === 'csv' ? [0, 'number', true] : [7, 'text', false]];
    assert.deepEqual(sortWorkload(spec, sortActions[1]).keys.map(key => [key.column, key.mode, key.descending]), expected);
  }
  assert.throws(() => sortWorkload(performanceFixtures[0], 'unknown'));
  for (const rows of [0, -1, 0.5, NaN]) assert.throws(() => sortWorkload({ ...performanceFixtures[0], rows }, sortActions[0]));
  assert.throws(() => sortWorkload({ ...performanceFixtures[3], rows: 1048576 }, sortActions[0]));
});

test('sort ordinal plans agree with complete literal cell comparisons, including ties and partial residue groups', () => {
  for (const fixture of performanceFixtures) for (const count of [400, 801]) {
    const spec = { ...fixture, rows: count };
    const records = Array.from({ length: count }, (_, index) => ({ source: index + 1, cells: performanceRow(spec, index + 1) }));
    for (const action of sortActions) {
      const plan = sortWorkload(spec, action), oracle = plan.prepareOracle();
      const expected = [...records].sort((left, right) => {
        for (const key of plan.keys) {
          const a = left.cells[key.column], b = right.cells[key.column];
          const comparison = key.mode === 'number' ? Number(a) - Number(b)
            : key.mode === 'date' ? Date.parse(a) - Date.parse(b) : a === b ? 0 : a < b ? -1 : 1;
          if (comparison) return key.descending ? -comparison : comparison;
        }
        return left.source - right.source;
      });
      assert.deepEqual(Array.from({ length: count }, (_, index) => oracle.sourceAt(index)), expected.map(row => row.source), `${spec.label}/${action}/${count}`);
      for (const ordinal of [-1, count, 0.5, NaN]) assert.throws(() => oracle.sourceAt(ordinal), RangeError);
    }
  }
});

test('every complete workbook order matches the frozen independent XML oracle digest', () => {
  const bytes = Buffer.alloc(8);
  for (const spec of performanceFixtures.filter(spec => spec.format === 'xlsx')) for (const action of sortActions) {
    const oracle = sortWorkload(spec, action).prepareOracle(), digest = createHash('sha256');
    for (let ordinal = 0; ordinal < oracle.count; ordinal++) {
      bytes.writeBigUInt64LE(BigInt(oracle.sourceAt(ordinal)));
      digest.update(bytes);
    }
    const expected = workbookManifests[spec.name].actions[action === 'sort-one-key' ? 'sort1' : 'sort3'];
    assert.equal(oracle.count, expected.rows);
    assert.equal(digest.digest('hex'), expected.sourceRowsSHA256, `${spec.label}/${action}`);
    assert.ok(oracle.retainedRowIDs * 4 <= 4 * 1024 * 1024);
  }
});

test('three-key workbook ties preserve source order across repeated group/date periods', () => {
  const spec = { ...performanceFixtures.find(spec => spec.name === 'X250'), rows: 14607 };
  const rows = Array.from({ length: spec.rows }, (_, index) => {
    const cells = performanceRow(spec, index + 1);
    return { source: index + 1, key: [cells[1], cells[2], cells[7]].join('\0') };
  }).sort((a, b) => a.key === b.key ? a.source - b.source : a.key < b.key ? -1 : 1);
  const oracle = sortWorkload(spec, 'sort-three-key').prepareOracle();
  let ties = 0;
  rows.forEach((row, index) => {
    assert.equal(oracle.sourceAt(index), row.source);
    if (index && row.key === rows[index - 1].key) ties++;
  });
  assert.ok(ties > 7000);
});

test('C10 sort oracles keep fixed-sized state rather than a fifty-million-row array', () => {
  const spec = performanceFixtures.find(spec => spec.name === 'C10');
  for (const action of sortActions) {
    const oracle = sortWorkload(spec, action).prepareOracle();
    assert.equal(oracle.count, 50000000);
    assert.equal(oracle.retainedRowIDs, 0);
    assert.ok(oracle.groupCount <= 84);
    for (const ordinal of [0, 1, 100, 100000, spec.rows - 1]) {
      const source = oracle.sourceAt(ordinal);
      assert.ok(Number.isSafeInteger(source) && source >= 1 && source <= spec.rows);
    }
    if (action === 'sort-one-key') assert.equal(oracle.sourceAt(0), spec.rows);
  }
});
