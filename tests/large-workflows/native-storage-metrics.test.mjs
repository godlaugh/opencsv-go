import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completedNativeStorage, nativeStorageDelta } from './native-storage-metrics.mjs';

const empty = { enabled: true, enginesOpened: 0, enginesClosed: 0, sumEnginePeakSpillBytes: 0,
  maxEnginePeakSpillBytes: 0, sumProfileBytes: 0, captureErrors: 0 };
const complete = { ...empty, enginesOpened: 2, enginesClosed: 2, sumEnginePeakSpillBytes: 1000,
  maxEnginePeakSpillBytes: 700, sumProfileBytes: 888 };

test('native component bounds preserve quiescent baselines and do not invent a total peak', () => {
  assert.equal(completedNativeStorage(empty), empty);
  assert.deepEqual(nativeStorageDelta(empty, complete), { engines: 2, spillBytes: 1000, profileBytes: 888,
    logicalBytesBound: 1888, scope: 'native-spill-and-profile-logical-bound-only' });
  assert.equal(nativeStorageDelta(complete, complete).logicalBytesBound, 0);
});

test('missing, disabled, partial, failed, inexact and inconsistent native metrics are rejected', () => {
  for (const change of [{ enabled: false }, { enginesClosed: 1 }, { captureErrors: 1 }, { lastError: 'failed' },
    { sumProfileBytes: 0 }, { sumProfileBytes: 2 * 65536 + 1 }, { maxEnginePeakSpillBytes: 1001 },
    { sumEnginePeakSpillBytes: Number.MAX_SAFE_INTEGER + 1 }, { enginesOpened: -1 }, { enginesOpened: 0.5 }]) {
    assert.throws(() => completedNativeStorage({ ...complete, ...change }));
  }
  for (const key of Object.keys(complete)) {
    const missing = { ...complete };
    delete missing[key];
    assert.throws(() => completedNativeStorage(missing));
  }
  assert.throws(() => completedNativeStorage({ ...empty, sumEnginePeakSpillBytes: 1 }));
  assert.throws(() => nativeStorageDelta(complete, empty));
  assert.throws(() => nativeStorageDelta(complete, { ...complete, sumProfileBytes: 889 }));
  assert.throws(() => nativeStorageDelta(empty, { ...complete, sumEnginePeakSpillBytes: Number.MAX_SAFE_INTEGER }));
});
