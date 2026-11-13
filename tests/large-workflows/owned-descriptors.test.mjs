import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { descriptorsWithin, parseDescriptors, readDescriptors } from './owned-descriptors.mjs';

test('NUL fields preserve paths, duplicate handles and mapped files', () => {
  const path = '/owned/line\nbreak';
  const entries = parseDescriptors(`p42\0\nf3\0tREG\0n${path}\0\nf4\0tREG\0n${path}\0\nftxt\0tREG\0n/owned/deleted (deleted)\0\nf5\0tREG\0n/owned-other/file\0\n`, 42);
  assert.equal(entries[0].path, path);
  assert.equal(descriptorsWithin(entries, '/owned').length, 3);
  assert.equal(descriptorsWithin(entries, path).length, 2);
  assert.equal(entries[2].descriptor, 'txt');
  assert.throws(() => descriptorsWithin(entries, '/'));
});

test('missing, mismatched, malformed and truncated observations fail closed', () => {
  for (const output of ['', 'p42\0\n', 'p41\0\nf1\0tREG\0n/a\0\n', 'p42\0\nf1\0tREG\0n/a',
    'f1\0tREG\0n/a\0\n', 'p42\0\ntREG\0\n', 'p42\0\nf1\0tREG\0\n',
    'p42\0\nf1\0tREG\0n/a\0n/b\0\n', 'p42\0\nf1\0xunknown\0\n',
    'p42\0\nf1\0aunknown\0tREG\0n/a\0\n', 'p42\0\nf1\0ar\0aw\0tREG\0n/a\0\n',
    'p42\0\nf1\0tREG\0n/a\0\np43\0\n']) {
    assert.throws(() => parseDescriptors(output, 42));
  }
});

test('access modes distinguish the writer from retained readers of the same file', () => {
  const entries = parseDescriptors('p42\0\nf3\0aw\0tREG\0n/owned/ids.bin\0\nf4\0ar\0tREG\0n/owned/ids.bin\0\nftxt\0a \0tREG\0n/app\0\n', 42);
  assert.deepEqual(entries.map(entry => entry.access), ['w', 'r', ' ']);
});

test('real owned handle is present while open and absent after close', { skip: process.platform !== 'darwin' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencsv-descriptors-')));
  const path = join(root, 'held file');
  const file = await open(path, 'wx');
  try {
    const before = descriptorsWithin((await readDescriptors(process.pid)).entries, path);
    assert.equal(before.length, 1);
    assert.equal(before[0].access, 'w');
    await file.close();
    assert.deepEqual(descriptorsWithin((await readDescriptors(process.pid)).entries, root), []);
    await assert.rejects(readDescriptors(2147483647));
    await assert.rejects(readDescriptors(0));
  } finally {
    await file.close();
    await rm(root, { recursive: true });
  }
});
