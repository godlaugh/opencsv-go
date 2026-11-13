import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const nativeStorageManifests = JSON.parse(await readFile(new URL('./native-storage-manifests.json', import.meta.url)));
export const nativeStorageFixtures = Object.values(nativeStorageManifests);
export function nativeStorageRow(source) {
  assert.ok(Number.isInteger(source) && source >= 0 && source <= 20000);
  return source === 0 ? ['id', 'category', 'note']
    : [String(source), `group_${source % 3}`, 'x'.repeat(8192) + `key-${String(source).padStart(6, '0')}`];
}
