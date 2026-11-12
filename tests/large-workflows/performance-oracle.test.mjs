import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performanceFixtures, performanceRow, performanceFilter, performanceFilterSources, searchActions, searchWorkload,
  filterActions, filterWorkload, workbookManifests } from './performance-oracle.mjs';

test('performance matrix retains every required fixture, worksheet and original timing limit', () => {
  assert.deepEqual(performanceFixtures.map(spec => [spec.label, spec.firstScreenLimitMs, spec.queryLimitMs, spec.prefixLimitMs]), [
    ['C100', 1000, 2000, 500], ['C1', 2000, 8000, 500], ['C10', 3000, 60000, 500],
    ['X250', 3000, 10000, 1000], ['X1', 5000, 60000, 1000],
    ['XM-North', 5000, 30000, 1000], ['XM-Central', 5000, 30000, 1000], ['XM-South', 5000, 30000, 1000],
    ['XS', 10000, 60000, 1000],
  ]);
  for (const spec of performanceFixtures) {
    assert.equal(performanceRow(spec, 1).length, spec.columns);
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
    if (spec.format === 'xlsx') assert.equal(spec.worksheetPath, workbookManifests[spec.name].manifest.sheets[spec.sheetIndex].path);
  }
});

test('ordinal search oracle agrees with a complete independent literal scan of every cell', () => {
  for (const fixture of performanceFixtures) {
    const spec = { ...fixture, rows: 400 };
    const records = Array.from({ length: spec.rows + 1 }, (_, row) => performanceRow(spec, row));
    for (const action of searchActions) {
      const plan = searchWorkload(spec, action), expected = [];
      records.forEach((cells, row) => cells.forEach((value, col) => {
        if (plan.options.column !== undefined && col !== plan.options.column) return;
        const text = plan.options.caseSensitive ? value : value.toLowerCase();
        const query = plan.options.caseSensitive ? plan.query : plan.query.toLowerCase();
        if (plan.options.wholeCell ? text === query : text.includes(query)) {
          const start = text.indexOf(query);
          expected.push({ row, col, ranges: [{ start, end: start + query.length }] });
        }
      }));
      assert.deepEqual(Array.from({ length: plan.count }, (_, ordinal) => plan.matchAt(ordinal)), expected, `${spec.label}/${action}`);
      assert.throws(() => plan.matchAt(-1), RangeError);
      assert.throws(() => plan.matchAt(plan.count), RangeError);
    }
  }
  assert.throws(() => searchWorkload(performanceFixtures[0], 'unknown'));
});

test('complete workbook search row digests match the frozen independent ZIP/XML manifests', () => {
  const bytes = Buffer.alloc(8);
  for (const spec of performanceFixtures.filter(spec => spec.format === 'xlsx')) {
    for (const action of searchActions) {
      const expected = workbookManifests[spec.name].actions[action];
      if (!expected) { assert.equal(action, 'search-middle'); continue; }
      const plan = searchWorkload(spec, action), digest = createHash('sha256');
      for (let ordinal = 0; ordinal < plan.count; ordinal++) {
        bytes.writeBigUInt64LE(BigInt(plan.matchAt(ordinal).row));
        digest.update(bytes);
      }
      assert.equal(plan.count, expected.rows);
      assert.equal(digest.digest('hex'), expected.sourceRowsSHA256, `${spec.label}/${action}`);
    }
  }
});

test('XS filter uses its own frozen prefix contract and full shared-string values', () => {
  const spec = performanceFixtures.find(item => item.name === 'XS');
  const sources = performanceFilterSources(spec), digest = createHash('sha256'), bytes = Buffer.alloc(8);
  for (const row of sources) { bytes.writeBigUInt64LE(BigInt(row)); digest.update(bytes); }
  assert.equal(digest.digest('hex'), workbookManifests.XS.actions.filter.sourceRowsSHA256);
  assert.match(performanceRow(spec, 1)[1], /^shared-1999999-[0-9a-f]{16}$/);
  assert.match(performanceRow(spec, spec.rows)[1], /^shared-1750000-[0-9a-f]{16}$/);
  assert.notEqual(performanceRow(spec, 1)[1], performanceRow(spec, 1)[3]);
});

test('filter ordinal contracts agree with complete independent literal predicates at every selectivity', () => {
  assert.deepEqual(filterActions, ['filter-zero-percent', 'filter-one-percent', 'filter-fifty-percent', 'filter-all']);
  for (const fixture of performanceFixtures) {
    const spec = { ...fixture, rows: 400 };
    const sequentialID = spec.format === 'csv' || spec.name === 'XS';
    const predicates = {
      'filter-zero-percent': cells => Number(cells[0]) < 0,
      'filter-one-percent': cells => spec.format === 'csv' ? Number(cells[0]) > spec.rows * 99 / 100
        : spec.name === 'XS' ? Number(cells[0]) <= spec.rows / 100 : cells[1] === 'group_99',
      'filter-fifty-percent': cells => sequentialID ? Number(cells[0]) <= spec.rows / 2 : cells[6] === 'FALSE',
      'filter-all': cells => Number(cells[0]) >= 1,
    };
    for (const action of filterActions) {
      const plan = filterWorkload(spec, action), expected = [];
      for (let row = 1; row <= spec.rows; row++) if (predicates[action](performanceRow(spec, row))) expected.push(row);
      assert.deepEqual(Array.from({ length: plan.count }, (_, ordinal) => plan.sourceAt(ordinal)), expected, `${spec.label}/${action}`);
      assert.equal(plan.firstPageSize, Math.min(160, expected.length));
      assert.equal(plan.firstPageLimitMs, !expected.length || (spec.format === 'csv' && action === 'filter-one-percent')
        ? null : spec.prefixLimitMs);
      assert.throws(() => plan.sourceAt(-1), RangeError);
      assert.throws(() => plan.sourceAt(plan.count), RangeError);
      assert.throws(() => plan.sourceAt(0.5), RangeError);
      if (action === 'filter-one-percent') {
        assert.equal(plan.query, performanceFilter(spec));
        assert.deepEqual(expected, performanceFilterSources(spec));
      }
    }
  }
  assert.throws(() => filterWorkload(performanceFixtures[0], 'unknown'));
  assert.throws(() => filterWorkload({ ...performanceFixtures[0], rows: 101 }, 'filter-all'));
});

test('large filter plans expose bounded ordinal access without materializing full row maps', () => {
  const spec = performanceFixtures.find(item => item.name === 'C10');
  for (const [action, count, first, last] of [
    ['filter-one-percent', 500000, 49500001, 50000000],
    ['filter-fifty-percent', 25000000, 1, 25000000],
    ['filter-all', 50000000, 1, 50000000],
  ]) {
    const plan = filterWorkload(spec, action);
    assert.equal(plan.count, count);
    assert.equal(plan.sourceAt(0), first);
    assert.equal(plan.sourceAt(count - 1), last);
    assert.ok(Object.values(plan).every(value => !Array.isArray(value)));
  }
});
