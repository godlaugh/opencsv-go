import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export function parseDescriptors(output, pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'invalid owned process PID');
  assert.ok(output.endsWith('\0\n'), 'incomplete lsof field output');
  const entries = [];
  let seenProcess = false, current;
  for (let field of output.split('\0')) {
    // lsof inserts a record newline outside the NUL-delimited filename.
    if (field.startsWith('\n')) field = field.slice(1);
    if (!field) continue;
    const tag = field[0], value = field.slice(1);
    if (tag === 'p') {
      assert.equal(seenProcess, false, 'unexpected extra process');
      assert.equal(value, String(pid), 'lsof returned a different process');
      seenProcess = true;
    } else if (tag === 'f') {
      assert.ok(seenProcess && value, 'file record without owned process');
      current = { descriptor: value };
      entries.push(current);
    } else if (tag === 't' || tag === 'n' || tag === 'a') {
      assert.ok(current, 'file field without descriptor');
      const key = tag === 't' ? 'type' : tag === 'n' ? 'path' : 'access';
      if (tag === 'a') assert.ok(['r', 'w', 'u', ' '].includes(value), 'invalid descriptor access mode');
      assert.equal(Object.hasOwn(current, key), false, 'duplicate file field');
      current[key] = value;
    } else throw new Error(`unexpected lsof field: ${tag}`);
  }
  assert.ok(seenProcess && entries.length, 'missing owned process descriptors');
  for (const entry of entries) {
    if (entry.type === 'REG' || entry.type === 'DIR') assert.ok(entry.path, 'unidentified filesystem handle');
  }
  return entries;
}

export async function readDescriptors(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0, 'invalid owned process PID');
  const began = performance.now();
  const { stdout, stderr } = await execute('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-F0paftn'],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(stderr, '', 'lsof warnings invalidate descriptor evidence');
  return { pid, observedAt: new Date().toISOString(), durationMs: performance.now() - began,
    entries: parseDescriptors(stdout, pid) };
}

export function descriptorsWithin(entries, root) {
  assert.ok(root.startsWith('/') && root !== '/' && !root.endsWith('/'), 'absolute non-root ownership path required');
  return entries.filter(entry => entry.path === root || entry.path?.startsWith(root + '/'));
}
