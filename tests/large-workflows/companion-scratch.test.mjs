import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCompanionFiles } from './companion-scratch.mjs';

test('companion metadata is explicit and included in usage, never silently ignored', async () => {
  const root = await mkdtemp(join(tmpdir(), 'companion-scratch-'));
  const path = join(root, 'working.csv'), metadata = join(root, '._working.csv');
  try {
    await writeFile(path, 'id,note\n1,small\n');
    let files = await readCompanionFiles(path);
    assert.deepEqual(files.map(f => [f.name, f.logicalBytes]), [['working.csv', 16]]);
    const bytes = Buffer.alloc(4096);
    bytes.writeUInt32BE(0x00051607, 0); bytes.writeUInt32BE(0x00020000, 4);
    await writeFile(metadata, bytes);
    files = await readCompanionFiles(path);
    assert.deepEqual(files.map(f => [f.name, f.logicalBytes]), [['._working.csv', 4096], ['working.csv', 16]]);
    assert.equal(files[0].appleDoubleSignature, '0005160700020000');
    assert.equal(files.reduce((n, f) => n + f.logicalBytes, 0), 4112);
    for (const data of [Buffer.alloc(0), Buffer.alloc(8), Buffer.from('0005160700030000', 'hex')]) {
      await writeFile(metadata, data);
      await assert.rejects(readCompanionFiles(path));
    }
    await rm(metadata); await symlink(path, metadata);
    await assert.rejects(readCompanionFiles(path), /regular file/);
    await rm(metadata); await rm(path);
    await assert.rejects(readCompanionFiles(path), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
