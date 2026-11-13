import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { workbookManifests } from './performance-oracle.mjs';
import { nativeStorageFixtures } from './native-storage-oracle.mjs';

export function storageBudget(spec) {
  const sheet = spec.format === 'xlsx' ? workbookManifests[spec.name]?.manifest.sheets[spec.sheetIndex]
    ?? nativeStorageFixtures.find(item => item.name === spec.name && item.format === 'xlsx' && item.sheetIndex === spec.sheetIndex) : null;
  const dataBytes = sheet ? sheet.decodedValueBytes + sheet.sharedStringValueBytes : spec.bytes;
  assert.ok(Number.isSafeInteger(dataBytes) && dataBytes > 0);
  if (spec.format === 'xlsx') assert.ok(sheet, 'selected worksheet manifest is required');
  const limitBytes = 3 * dataBytes + 1024 ** 3;
  assert.ok(Number.isSafeInteger(limitBytes));
  return { dataBytes, limitBytes, imageBytes: Math.floor(limitBytes / 512) * 512 };
}

export function validateStorageVolume(volume, mount, limitBytes, attached, { filesystem = 'apfs', capabilities } = {}) {
  assert.ok(['apfs', 'exfat'].includes(filesystem));
  assert.equal(volume.MountPoint, mount);
  assert.equal(volume.BusProtocol, 'Disk Image');
  assert.equal(volume.FilesystemType, filesystem);
  assert.equal(volume.WritableVolume, true);
  assert.equal(volume.Internal, false);
  const entities = attached['system-entities'];
  assert.ok(entities.some(entry => entry['mount-point'] === mount && entry['dev-entry'] === volume.DeviceNode));
  if (filesystem === 'exfat') {
    assert.ok(Number.isSafeInteger(volume.TotalSize) && volume.TotalSize > 0 && volume.TotalSize <= limitBytes);
    assert.equal(volume.VolumeSize, volume.TotalSize);
    assert.ok(Number.isSafeInteger(volume.Size) && volume.Size >= volume.TotalSize && volume.Size <= limitBytes);
    assert.match(volume.ParentWholeDisk, /^disk[0-9]+$/);
    assert.match(volume.VolumeUUID, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.ok(entities.some(entry => entry['dev-entry'] === `/dev/${volume.ParentWholeDisk}`));
    assert.match(volume.DeviceNode, new RegExp(`^/dev/${volume.ParentWholeDisk}s[1-9][0-9]*$`));
    for (const key of ['format', 'formatValid', 'interfaces', 'interfacesValid']) {
      assert.ok(Number.isInteger(capabilities?.[key]) && capabilities[key] >= 0 && capabilities[key] <= 0xffffffff,
        `missing or invalid volume capability ${key}`);
    }
    // sys/attr.h: unknown capability bits cannot certify the logical bound.
    for (const [kind, mask, name] of [['format', 0x40, 'sparse files'], ['format', 0x10000, 'compression'],
      ['format', 0x4, 'hard links'], ['interfaces', 0x10000, 'clones']]) {
      assert.equal(capabilities[`${kind}Valid`] & mask, mask, `unknown ${name} capability`);
      assert.equal(capabilities[kind] & mask, 0, `${name} invalidate the logical envelope`);
    }
    return volume.TotalSize;
  }
  assert.equal(volume.APFSSnapshot, false);
  assert.ok(Number.isSafeInteger(volume.APFSContainerSize) && volume.APFSContainerSize > 0);
  assert.ok(volume.APFSContainerSize <= limitBytes);
  assert.equal(volume.TotalSize, volume.APFSContainerSize);
  assert.equal(volume.APFSPhysicalStores.length, 1);
  assert.ok(entities.some(entry => entry['dev-entry'] === '/dev/' + volume.APFSPhysicalStores[0].APFSPhysicalStore));
  return volume.APFSContainerSize;
}

const plist = (command, args) => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'],
  { input: execFileSync(command, args), encoding: 'utf8' }));

let capabilityProbe;
function readCapabilities(mount) {
  if (!capabilityProbe) {
    fs.mkdirSync('.cache/alpha', { recursive: true });
    const output = resolve('.cache/alpha/storage-capabilities');
    execFileSync('cc', ['-Wall', '-Wextra', '-Werror', '-O2', resolve('tests/large-workflows/storage-capabilities.c'), '-o', output]);
    capabilityProbe = output;
  }
  return JSON.parse(execFileSync(capabilityProbe, [mount], { encoding: 'utf8' }));
}

export function createStorageEnvelope(parent, budget, { filesystem = 'apfs' } = {}) {
  assert.equal(process.platform, 'darwin', 'the storage envelope requires macOS');
  assert.ok(['apfs', 'exfat'].includes(filesystem));
  assert.ok(Number.isSafeInteger(budget.imageBytes) && budget.imageBytes >= 256 * 1024 ** 2);
  assert.ok(budget.imageBytes <= budget.limitBytes && budget.imageBytes % 512 === 0);
  const root = fs.mkdtempSync(join(fs.realpathSync(resolve(parent)), 'storage-envelope-'));
  const image = join(root, 'scratch.sparseimage'), mount = join(root, 'mount'), work = join(mount, 'work');
  const report = { at: new Date().toISOString(), ...budget, root, image, mount, work, filesystem,
    scope: filesystem === 'exfat'
      ? 'enforced logical-length and allocated-block upper bounds for files on the verified non-sparse/non-compressing/non-cloning isolated volume, including unlinked open files; not ordinary-host latency, RSS or whole LQP-08 acceptance'
      : 'enforced allocated-block upper bound for files on the isolated volume, including unlinked open files and filesystem overhead; not logical-length, latency, RSS or whole LQP-08 acceptance',
    acceptance: false, observations: [], cleanup: [] };
  const ownedImages = () => plist('/usr/bin/hdiutil', ['info', '-plist']).images.filter(item => item['image-path'] === image);
  let closed = false;
  const close = () => {
    if (closed) return;
    const remaining = fs.existsSync(work) ? fs.readdirSync(work) : [];
    report.remainingWorkEntries = remaining;
    for (const item of ownedImages()) {
      const device = item['system-entities']?.find(entry => entry['dev-entry'])?.['dev-entry'];
      assert.ok(device?.startsWith('/dev/disk'));
      execFileSync('/usr/bin/hdiutil', ['detach', device]);
      report.cleanup.push({ device, detached: true });
    }
    assert.deepEqual(ownedImages(), []);
    report.detached = true;
    // A failed workload's surviving files remain in its unmounted image for diagnosis.
    assert.deepEqual(remaining, [], 'owned workload scratch was not reclaimed');
    if (fs.existsSync(image)) fs.unlinkSync(image);
    if (fs.existsSync(mount)) fs.rmdirSync(mount);
    fs.rmdirSync(root);
    report.rootRemoved = true;
    closed = true;
  };
  const observe = label => {
    const volume = plist('/usr/sbin/diskutil', ['info', '-plist', mount]);
    const capabilities = filesystem === 'exfat' ? readCapabilities(mount) : undefined;
    const bound = validateStorageVolume(volume, mount, budget.imageBytes, report.attached, { filesystem, capabilities });
    const stat = fs.statfsSync(work);
    assert.equal(stat.bsize * stat.blocks, bound);
    const observation = { label, at: new Date().toISOString(), volume, capabilities,
      ...(filesystem === 'exfat' ? { logicalUpperBoundBytes: bound } : {}),
      allocatedUpperBoundBytes: bound, observedUsedBytes: stat.bsize * (stat.blocks - stat.bfree),
      filesystemDevice: fs.statSync(work).dev };
    assert.notEqual(observation.filesystemDevice, fs.statSync(root).dev);
    if (report.observations.length) {
      assert.equal(bound, report.observations[0].allocatedUpperBoundBytes);
      assert.equal(observation.filesystemDevice, report.observations[0].filesystemDevice);
      assert.equal(volume.VolumeUUID, report.observations[0].volume.VolumeUUID);
    }
    report.observations.push(observation);
    return observation;
  };
  try {
    fs.mkdirSync(mount);
    report.created = plist('/usr/bin/hdiutil', ['create', '-sectors', String(budget.imageBytes / 512), '-fs', filesystem === 'apfs' ? 'APFS' : 'ExFAT',
      '-type', 'SPARSE', '-volname', filesystem === 'apfs' ? 'OpenCSV Storage Test' : 'OCSVStorage', '-nospotlight', '-plist', image]);
    report.attached = plist('/usr/bin/hdiutil', ['attach', image, '-mountpoint', mount, '-nobrowse', '-noautoopen', '-plist']);
    validateStorageVolume(plist('/usr/sbin/diskutil', ['info', '-plist', mount]), mount, budget.imageBytes, report.attached,
      { filesystem, capabilities: filesystem === 'exfat' ? readCapabilities(mount) : undefined });
    fs.mkdirSync(work);
    observe('before-workload');
    return { work, report, observe, close };
  } catch (error) {
    try { close(); } catch (cleanup) { throw new AggregateError([error, cleanup], `storage envelope setup failed; inspect ${root}`); }
    throw error;
  }
}
