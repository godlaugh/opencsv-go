import assert from 'node:assert/strict';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export async function readCompanionFiles(path) {
  const describe = async file => {
    const info = await lstat(file);
    assert.ok(info.isFile(), 'companion scratch must be a regular file');
    return { name: basename(file), logicalBytes: info.size, allocatedBytes: info.blocks * 512 };
  };
  const files = [await describe(path)];
  const metadata = join(dirname(path), `._${basename(path)}`);
  let sidecar;
  try { sidecar = await describe(metadata); }
  catch (error) { if (error.code === 'ENOENT') return files; throw error; }
  const handle = await open(metadata, 'r');
  try {
    // macOS stores extended attributes beside files on this test's ExFAT volume.
    const signature = Buffer.alloc(8);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    assert.equal(bytesRead, signature.length, 'truncated companion metadata');
    assert.equal(signature.readUInt32BE(0), 0x00051607, 'not an AppleDouble companion');
    assert.equal(signature.readUInt32BE(4), 0x00020000, 'unexpected AppleDouble version');
    sidecar.appleDoubleSignature = signature.toString('hex');
  } finally { await handle.close(); }
  return [...files, sidecar].sort((a, b) => a.name.localeCompare(b.name));
}
