import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceFixtures, filterActions, filterWorkload } from './performance-oracle.mjs';
import { preparedWindowStarts, preparedWindowRows, preparedWindowCount, preparedWindowSeed, preparedWindowP95 } from './prepared-window-oracle.mjs';

test('prepared windows retain 200 distinct seeded starts with nonoverlapping successive pages', () => {
  assert.equal(preparedWindowSeed, 0x50c05);
  for (const spec of performanceFixtures) {
    const counts = [1000, spec.rows, ...filterActions.map(action => filterWorkload(spec, action).count).filter(Boolean)];
    for (const rows of counts) {
      const starts = preparedWindowStarts(rows);
      assert.equal(starts.length, 200);
      assert.equal(preparedWindowCount, 200);
      assert.equal(preparedWindowRows, 160);
      assert.equal(new Set(starts).size, 200);
      assert.equal(starts[0], 0);
      assert.equal(starts[1], rows - 160);
      assert.deepEqual(preparedWindowStarts(rows), starts);
      starts.forEach((start, index) => {
        assert.ok(Number.isSafeInteger(start) && start >= 0 && start + 160 <= rows);
        if (index) assert.ok(Math.abs(start - starts[index - 1]) >= 160);
      });
    }
  }
  for (const rows of [0, 999, -1, NaN, 2500.5]) assert.throws(() => preparedWindowStarts(rows));
});

test('P95 uses the original 200-request nearest-rank definition and preserves observations', () => {
  const values = Array.from({ length: 200 }, (_, index) => 200 - index);
  assert.equal(preparedWindowP95(values), 190);
  assert.equal(values[0], 200);
  for (const timings of [[], values.slice(1), [...values, 201], [...values.slice(1), NaN], [...values.slice(1), -1]]) {
    assert.throws(() => preparedWindowP95(timings));
  }
});
