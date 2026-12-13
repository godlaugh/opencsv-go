import assert from 'node:assert/strict';
import test from 'node:test';
import { append, project, rectangle } from '../../web/src/edit-history.js';

test('paste, insert, delete, undo, redo, branch and legacy drafts', () => {
  let h = { ops: [{ row: 4, column: 1, value: 'legacy' }], cursor: 1 };
  h = append(h, rectangle(2, 0, [['a', 'b'], ['c', 'd']], 5, 2));
  h = append(h, { axis: 'row', at: 3, remove: false });
  const before = project(h);
  h = append(h, { axis: 'column', at: 1, remove: true });
  assert.deepEqual(project(h).changes, [{ row: 2, column: 0, value: 'a' }, { row: 4, column: 0, value: 'c' }]);
  h.cursor--;
  assert.deepEqual(project(h), before);
  h.cursor++;
  assert.equal(project(h).changes.length, 2);
  h.cursor--;
  const fork = append(h, { axis: 'row', at: 2, remove: true });
  assert.deepEqual(project(fork).changes.map(c => [c.row, c.value]), [[4, 'legacy'], [3, 'c'], [3, 'd']]);
  assert.equal(fork.ops.length, fork.cursor);
});

test('paste outside bounds is atomic and oversized structural histories fail closed', () => {
  assert.throws(() => rectangle(3, 0, [['a'], ['b']], 4, 2));
  assert.throws(() => rectangle(1, 1, [['a', 'b']], 4, 2));
  assert.throws(() => rectangle(0, 0, [Array(10001).fill('a')], 4, 11000));
  assert.throws(() => project({ cursor: 129, ops: Array(129).fill({ axis: 'row', at: 0, remove: false }) }));
  assert.throws(() => project({ cursor: 1, ops: [{ row: -1, column: 1, value: 'bad' }] }));
});
