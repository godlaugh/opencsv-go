import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySourceTransfer } from './source-transfer-oracle.mjs';

const size = 4 * 1024 * 1024, sourceId = 'source-under-test', sourceBytes = 3 * size + 17;
function transfer(indices) {
  const uploadedBlocks = indices.map(block => ({ sourceId, block, bytes: Math.min(size, sourceBytes - block * size) }));
  const bytes = uploadedBlocks.reduce((sum, block) => sum + block.bytes, 0);
  return { blocks: indices.length, bytes, maxBlock: Math.max(0, ...uploadedBlocks.map(block => block.bytes)),
    uploadedBlocks, legacyUploads: 0, serverSource: { id: sourceId, size: sourceBytes, received: bytes, sealed: bytes === sourceBytes } };
}

test('source transfer requires all blocks and exact sealed bytes for CSV and single-sheet workbooks', () => {
  const options = { sourceId, sourceBytes, partialWorkbook: false };
  assert.deepEqual(verifySourceTransfer(options, transfer([3, 1, 0, 2])).blockIndices, [0, 1, 2, 3]);
  assert.throws(() => verifySourceTransfer(options, transfer([0, 3])));
});

test('multi-sheet transfer validates complete sparse blocks without requiring unselected worksheet uploads', () => {
  const options = { sourceId, sourceBytes, partialWorkbook: true };
  assert.deepEqual(verifySourceTransfer(options, transfer([3, 0])).blockIndices, [0, 3]);
  assert.throws(() => verifySourceTransfer(options, transfer([0, 1, 2, 3])));
  assert.throws(() => verifySourceTransfer(options, transfer([])));
});

test('source transfer rejects duplicate, invalid, truncated, wrong-source and inconsistent accounting', () => {
  const options = { sourceId, sourceBytes, partialWorkbook: true };
  for (const change of [
    value => { value.uploadedBlocks.push({ ...value.uploadedBlocks[0] }); },
    value => { value.uploadedBlocks[0].block = -1; },
    value => { value.uploadedBlocks[0].block = 0.5; },
    value => { value.uploadedBlocks[0].block = 4; },
    value => { value.uploadedBlocks[0].bytes--; },
    value => { value.uploadedBlocks[1].bytes++; },
    value => { value.uploadedBlocks[0].sourceId = 'other'; },
    value => { value.blocks--; },
    value => { value.bytes--; },
    value => { value.maxBlock--; },
    value => { value.legacyUploads++; },
    value => { value.serverSource.received--; },
    value => { value.serverSource.sealed = true; },
    value => { value.serverSource.id = 'other'; },
    value => { value.serverSource.size--; },
  ]) {
    const value = transfer([0, 3]);
    change(value);
    assert.throws(() => verifySourceTransfer(options, value));
  }
});
