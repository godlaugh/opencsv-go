import assert from 'node:assert/strict';

const blockBytes = 4 * 1024 * 1024;

export function verifySourceTransfer({ sourceId, sourceBytes, partialWorkbook }, transport) {
  assert.ok(typeof sourceId === 'string' && sourceId.length > 0);
  assert.ok(Number.isSafeInteger(sourceBytes) && sourceBytes > 0);
  assert.equal(typeof partialWorkbook, 'boolean');
  const seen = new Set();
  let bytes = 0, maxBlock = 0;
  for (const block of transport.uploadedBlocks) {
    assert.equal(block.sourceId, sourceId, 'upload belongs to the opened source');
    assert.ok(Number.isSafeInteger(block.block) && block.block >= 0 && block.block < Math.ceil(sourceBytes / blockBytes),
      'block coordinate lies within the source');
    assert.equal(seen.has(block.block), false, 'source block is uploaded only once');
    assert.equal(block.bytes, Math.min(blockBytes, sourceBytes - block.block * blockBytes), 'complete source block');
    seen.add(block.block);
    bytes += block.bytes;
    maxBlock = Math.max(maxBlock, block.bytes);
  }
  assert.equal(transport.blocks, seen.size);
  assert.equal(transport.bytes, bytes);
  assert.equal(transport.maxBlock, maxBlock);
  assert.equal(transport.legacyUploads, 0);
  assert.ok(bytes > 0);
  assert.deepEqual(transport.serverSource, { id: sourceId, size: sourceBytes, received: bytes, sealed: bytes === sourceBytes },
    'server received bytes agree exactly with observed complete blocks');
  if (partialWorkbook) {
    assert.ok(bytes < sourceBytes, 'one selected worksheet must not eagerly upload the complete multi-sheet workbook');
  } else {
    assert.equal(bytes, sourceBytes, 'complete CSV or single-sheet workbook source');
  }
  return { scope: partialWorkbook ? 'complete selected-sheet query with a partially staged workbook'
    : 'complete source staged and sealed', blockIndices: [...seen].sort((a, b) => a - b) };
}
