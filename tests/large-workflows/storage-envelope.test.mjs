import test from 'node:test';
import assert from 'node:assert/strict';
import { storageBudget, validateStorageVolume } from './storage-envelope.mjs';
import { performanceFixtures } from './performance-oracle.mjs';

test('storage envelope retains the frozen CSV and selected-sheet budget with conservative sector rounding', () => {
  for (const spec of performanceFixtures) {
    const budget = storageBudget(spec);
    assert.equal(budget.limitBytes, 3 * budget.dataBytes + 1024 ** 3);
    assert.ok(budget.imageBytes <= budget.limitBytes && budget.imageBytes > budget.limitBytes - 512);
    assert.equal(budget.imageBytes % 512, 0);
  }
  assert.deepEqual(storageBudget(performanceFixtures.find(spec => spec.name === 'XS')),
    { dataBytes: 195866532, limitBytes: 1661341420, imageBytes: 1661341184 });
  const c10 = performanceFixtures.find(spec => spec.name === 'C10');
  assert.equal(storageBudget(c10).dataBytes, 11307744299);
  assert.throws(() => storageBudget({ name: 'missing', format: 'xlsx', bytes: 100 }));
  assert.throws(() => storageBudget({ format: 'csv', bytes: Number.MAX_SAFE_INTEGER }));
});

test('storage envelope rejects host disks, wrong mounts, enlarged capacity and unrelated backing stores', () => {
  const mount = '/owned/mount', limit = 268435456;
  const volume = { MountPoint: mount, BusProtocol: 'Disk Image', FilesystemType: 'apfs', WritableVolume: true,
    Internal: false, APFSSnapshot: false, APFSContainerSize: limit - 40960, TotalSize: limit - 40960,
    DeviceNode: '/dev/disk99s1', APFSPhysicalStores: [{ APFSPhysicalStore: 'disk98s1' }] };
  const attached = { 'system-entities': [{ 'dev-entry': '/dev/disk98s1' },
    { 'dev-entry': '/dev/disk99s1', 'mount-point': mount }] };
  assert.equal(validateStorageVolume(volume, mount, limit, attached), limit - 40960);
  for (const patch of [{ MountPoint: '/Volumes/User' }, { BusProtocol: 'PCI-Express' }, { Internal: true },
    { FilesystemType: 'hfs' }, { APFSSnapshot: true }, { APFSContainerSize: limit + 1 },
    { TotalSize: limit + 1 }, { APFSPhysicalStores: [{ APFSPhysicalStore: 'disk0s1' }] }, { DeviceNode: '/dev/disk0s1' }]) {
    assert.throws(() => validateStorageVolume({ ...volume, ...patch }, mount, limit, attached));
  }
});
