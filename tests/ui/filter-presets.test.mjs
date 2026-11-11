import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFilterBody, storedFilterBody, filterBodySignature } from '../../web/src/filter-presets.js';
import { replaySortOrder } from '../../web/src/sort-replay.js';

test('stable sort replay preserves typed ties and never truncates an unknown ordering', () => {
  const keys = [{ column: 1, mode: 'number' }, { column: 0, mode: 'text', descending: true }];
  const previous = [{ column: 1, mode: 'text' }, { column: 0, mode: 'text' }, { column: 2, numeric: true }];
  const actual = replaySortOrder(keys, previous);
  assert.deepEqual(actual, [...keys, previous[0], { column: 2, numeric: true, mode: 'number' }]);
  actual[0].column = 99;
  assert.equal(keys[0].column, 1);
  assert.equal(replaySortOrder(keys, null), null);
  const full = Array.from({ length: 64 }, (_, column) => ({ column, mode: 'text' }));
  assert.equal(replaySortOrder([{ column: 64, mode: 'text' }], full), null);
  assert.equal(replaySortOrder([{ column: 0, mode: 'text', descending: true }], full).length, 64);
});

test('contains preserves literal whitespace, case, scope and Unicode without source identities', () => {
  const input = { documentId: 'old', generation: 8, query: ' A_%\\\u4e2d\u6587 ', column: 2, caseSensitive: true, rows: [7, 9] };
  assert.deepEqual(normalizeFilterBody(input), { mode: 'contains', query: input.query, column: 2, caseSensitive: true });
  assert.notEqual(filterBodySignature(input), filterBodySignature({ ...input, caseSensitive: false }));
  assert.notEqual(filterBodySignature(input), filterBodySignature({ ...input, column: 3 }));
  assert.notEqual(filterBodySignature(input), filterBodySignature({ ...input, query: input.query.trim() }));
});

test('values preserve exact text, blanks, exclusion and empty-set semantics', () => {
  const body = { mode: 'values', column: 1, values: ['001', '1', '', ' A ', '001'], excludeValues: true };
  const saved = normalizeFilterBody(body);
  assert.deepEqual(saved, { mode: 'values', column: 1, values: [' A ', '001', '1'], includeBlank: true, excludeValues: true });
  body.values.push('later');
  assert.equal(saved.values.includes('later'), false);
  assert.equal(filterBodySignature(saved), filterBodySignature({ ...saved, values: ['1', '001', ' A ', ''] }));
  assert.notEqual(filterBodySignature(saved), filterBodySignature({ ...saved, excludeValues: false }));
  assert.deepEqual(normalizeFilterBody({ mode: 'values', column: 0, values: [] }),
    { mode: 'values', column: 0, values: [], includeBlank: false, excludeValues: false });
});

test('legacy SQL is supported but malformed modern bodies never change to another query', () => {
  assert.deepEqual(storedFilterBody({ expression: ' WHERE c1 > 2 ' }), { mode: 'sql', expression: 'c1 > 2' });
  assert.deepEqual(storedFilterBody({ expression: 'approximate', body: { query: 'exact' } }),
    { mode: 'contains', query: 'exact', caseSensitive: false });
  for (const body of [null, [], {}, { mode: false, query: 'x' }, { mode: 0, query: 'x' }, { mode: 'unknown', query: 'x' }, { query: 'x', column: -1 },
    { query: 'x', column: '0' }, { query: 'x', caseSensitive: 'false' }, { mode: 'sql', expression: ' ' },
    { mode: 'values', values: ['x'] }, { mode: 'values', column: 0, values: [1] },
    { mode: 'values', column: 0, values: Array(10001).fill('x') }]) {
    assert.equal(storedFilterBody({ expression: '1 = 1', body }), null);
  }
});

test('JSON roundtrip retains every supported query shape without mutable aliases', () => {
  for (const body of [{ query: '' }, { query: '\u4e2d\u6587', column: 0 }, { mode: 'sql', expression: "(c1 = '1' OR c2 = '') AND c3 > 4" },
    { mode: 'values', column: 4, values: [], excludeValues: true }, { mode: 'values', column: 1, values: ['9007199254740993', '1.0000000000000001'] }]) {
    const saved = normalizeFilterBody(body);
    const replay = storedFilterBody(JSON.parse(JSON.stringify({ expression: 'display only', body: saved })));
    assert.deepEqual(replay, saved);
    assert.equal(filterBodySignature(replay), filterBodySignature(body));
    assert.notEqual(replay, saved);
  }
});
