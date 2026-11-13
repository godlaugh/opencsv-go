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

test('logical envelope requires an owned ExFAT partition with known absent sharing, compression and sparse capabilities', () => {
  const mount = '/owned/exfat', limit = 268435456;
  const volume = { MountPoint: mount, BusProtocol: 'Disk Image', FilesystemType: 'exfat', WritableVolume: true,
    Internal: false, TotalSize: 268107776, VolumeSize: 268107776, Size: 268434944,
    DeviceNode: '/dev/disk98s1', ParentWholeDisk: 'disk98', VolumeUUID: '2CD2BBFF-869F-3E5E-A260-785F95E13285' };
  const attached = { 'system-entities': [{ 'dev-entry': '/dev/disk98' },
    { 'dev-entry': '/dev/disk98s1', 'mount-point': mount }] };
  const capabilities = { format: 4206114, formatValid: 16777215, interfaces: 1051584, interfacesValid: 2097151 };
  const options = { filesystem: 'exfat', capabilities };
  assert.equal(validateStorageVolume(volume, mount, limit, attached, options), volume.TotalSize);
  assert.throws(() => validateStorageVolume(volume, mount, limit, attached), /apfs/);
  assert.throws(() => validateStorageVolume(volume, mount, limit, attached, { filesystem: 'hfs' }));
  for (const patch of [{ MountPoint: '/Volumes/User' }, { BusProtocol: 'PCI-Express' }, { Internal: true },
    { FilesystemType: 'apfs' }, { WritableVolume: false }, { TotalSize: limit + 1 }, { TotalSize: 0 },
    { VolumeSize: limit }, { Size: limit + 1 }, { Size: 1 }, { ParentWholeDisk: 'disk0' },
    { DeviceNode: '/dev/disk0s1' }, { VolumeUUID: undefined }]) {
    assert.throws(() => validateStorageVolume({ ...volume, ...patch }, mount, limit, attached, options));
  }
  assert.throws(() => validateStorageVolume(volume, mount, limit, { 'system-entities': attached['system-entities'].slice(1) }, options));
  for (const key of Object.keys(capabilities)) {
    for (const invalid of [undefined, -1, 1.5, 2 ** 32]) {
      assert.throws(() => validateStorageVolume(volume, mount, limit, attached,
        { ...options, capabilities: { ...capabilities, [key]: invalid } }));
    }
  }
  for (const [kind, mask] of [['format', 0x40], ['format', 0x10000], ['format', 0x4], ['interfaces', 0x10000]]) {
    assert.throws(() => validateStorageVolume(volume, mount, limit, attached,
      { ...options, capabilities: { ...capabilities, [kind]: capabilities[kind] | mask } }), /invalidate/);
    assert.throws(() => validateStorageVolume(volume, mount, limit, attached,
      { ...options, capabilities: { ...capabilities, [`${kind}Valid`]: capabilities[`${kind}Valid`] & ~mask } }), /unknown/);
  }
});
