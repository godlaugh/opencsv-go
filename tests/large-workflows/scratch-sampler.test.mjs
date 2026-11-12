import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readScratchUsage, startScratchSampler } from './scratch-sampler.mjs';

test('scratch sampler counts sidecars/spill and joins before final cleanup reading', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opencsv-scratch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'engine', 'spill'), { recursive: true });
  await writeFile(join(root, 'index'), Buffer.alloc(8));
  await writeFile(join(root, 'engine', 'rows.bin'), Buffer.alloc(16));
  await writeFile(join(root, 'engine', 'spill', 'block.tmp'), Buffer.alloc(256));
  const usage = await readScratchUsage(root);
  assert.equal(usage.logicalBytes, 280);
  assert.equal(usage.spillBytes, 256);
  assert.equal(usage.files, 3);
  assert.ok(usage.allocatedBytes >= usage.logicalBytes);
  const sampler = await startScratchSampler(root, 10);
  await rm(join(root, 'engine'), { recursive: true });
  await rm(join(root, 'index'));
  const result = await sampler.stop();
  assert.equal(result.valid, true);
  assert.equal(result.peakSampledLogicalBytes, 280);
  assert.equal(result.peakSampledSpillBytes, 256);
  assert.equal(result.afterClose.logicalBytes, 0);
  assert.equal(result.afterClose.files, 0);
  const count = result.samples.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(result.samples.length, count);
});

test('scratch sampler refuses symlinks instead of counting other sources', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opencsv-scratch-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(tmpdir(), join(root, 'outside'));
  await assert.rejects(readScratchUsage(root), /Unexpected symlink/);
});
