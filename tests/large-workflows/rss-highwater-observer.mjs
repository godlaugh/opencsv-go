// Diagnostic schema only. This does not change the acceptance RSS sampler.
import assert from 'node:assert/strict';

export function validateHighwaterSample(sample, previous, pids, observerPid) {
  assert.equal(sample.schema, 1);
  assert.equal(sample.observerPid, observerPid);
  assert.equal(sample.sequence, previous ? previous.sequence + 1 : 0);
  for (const key of ['monotonicMs', 'wallTimeMs', 'readDurationMs']) assert.ok(Number.isFinite(sample[key]) && sample[key] > 0, key);
  if (previous) assert.ok(sample.monotonicMs > previous.monotonicMs);
  assert.equal(sample.processes.length, pids.length);
  sample.processes.forEach((item, index) => {
    assert.equal(item.pid, pids[index]);
    assert.ok(Number.isSafeInteger(item.startSeconds) && item.startSeconds > 0);
    assert.ok(Number.isSafeInteger(item.startMicroseconds) && item.startMicroseconds >= 0 && item.startMicroseconds < 1e6);
    for (const key of ['currentBeforeBytes', 'procCurrentBytes', 'currentAfterBytes', 'peakBytes']) {
      assert.ok(Number.isSafeInteger(item[key]) && item[key] > 0, key);
      assert.ok(item.peakBytes >= item[key], key);
    }
    if (previous) {
      const before = previous.processes[index];
      assert.equal(item.startSeconds, before.startSeconds);
      assert.equal(item.startMicroseconds, before.startMicroseconds);
      assert.ok(item.peakBytes >= before.peakBytes);
    }
  });
}
