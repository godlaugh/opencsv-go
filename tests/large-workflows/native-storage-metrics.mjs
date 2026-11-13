import assert from 'node:assert/strict';

const counters = ['enginesOpened', 'enginesClosed', 'sumEnginePeakSpillBytes', 'maxEnginePeakSpillBytes', 'sumProfileBytes', 'captureErrors'];

export function completedNativeStorage(metric) {
  assert.equal(metric?.enabled, true, 'native storage profiling must be explicitly enabled');
  for (const key of counters) {
    assert.ok(Number.isSafeInteger(metric[key]) && metric[key] >= 0, `invalid native storage counter: ${key}`);
  }
  assert.equal(metric.enginesOpened, metric.enginesClosed, 'native engines are still open');
  assert.equal(metric.captureErrors, 0, 'native storage capture failed');
  assert.ok(metric.lastError === undefined || metric.lastError === '', 'native storage error is present');
  assert.ok(metric.maxEnginePeakSpillBytes <= metric.sumEnginePeakSpillBytes, 'peak exceeds summed peaks');
  assert.ok(metric.sumProfileBytes >= metric.enginesClosed && metric.sumProfileBytes <= metric.enginesClosed * 65536,
    'missing or oversized native profile output');
  if (!metric.enginesClosed) {
    assert.equal(metric.sumEnginePeakSpillBytes, 0, 'unused tracker has spill');
    assert.equal(metric.sumProfileBytes, 0, 'unused tracker has profile bytes');
  }
  return metric;
}

// Valid only between quiescent snapshots in the same server lifetime. This is a
// conservative native-component logical bound, not total or allocated storage.
export function nativeStorageDelta(before, after) {
  completedNativeStorage(before);
  completedNativeStorage(after);
  for (const key of counters) assert.ok(after[key] >= before[key], `native storage counter regressed: ${key}`);
  const engines = after.enginesClosed - before.enginesClosed;
  const spillBytes = after.sumEnginePeakSpillBytes - before.sumEnginePeakSpillBytes;
  const profileBytes = after.sumProfileBytes - before.sumProfileBytes;
  const logicalBytesBound = spillBytes + profileBytes;
  assert.ok(Number.isSafeInteger(logicalBytesBound), 'native storage bound exceeds exact numeric range');
  if (!engines) assert.equal(logicalBytesBound, 0, 'closed lifetime changed without another engine');
  return { engines, spillBytes, profileBytes, logicalBytesBound, scope: 'native-spill-and-profile-logical-bound-only' };
}
