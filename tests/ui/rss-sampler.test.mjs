import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRSSSampler, startRSSSampler, validateRSSSample } from './rss-sampler.mjs';

function nativeProbe(t, intervalMs) {
  const child = spawn(buildRSSSampler(), [String(process.pid), String(process.pid), String(intervalMs)]);
  const closed = once(child, 'close'), samples = [];
  let stderr = '', reader;
  child.stderr.on('data', data => { stderr += data; });
  const consume = () => {
    if (!reader) {
      reader = createInterface({ input: child.stdout });
      reader.on('line', line => samples.push(JSON.parse(line)));
    }
    return reader;
  };
  const finish = async () => {
    consume();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGCONT');
      child.kill('SIGTERM');
    }
    const [code, signal] = await closed;
    assert.equal(code, 0, stderr); assert.equal(signal, null, stderr);
    samples.forEach((sample, index) => validateRSSSample(sample, samples[index - 1], process.pid, process.pid, true));
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    return samples;
  };
  t.after(finish);
  return { child, consume, finish };
}

const largestGap = samples => samples.slice(1).map((sample, index) => ({
  ...sample, gapMs: sample.timeMs - samples[index].timeMs,
})).reduce((a, b) => a.gapMs > b.gapMs ? a : b);

test('native RSS sampling continues during a blocked Node event loop and joins on stop', async () => {
  const sampler = await startRSSSampler(process.pid, process.pid, 25);
  const began = performance.now();
  while (performance.now() - began < 180) { /* Simulate a busy test runner. */ }
  const stopped = await sampler.stop();
  assert.equal(stopped.samplerExitCode, 0);
  assert.ok(sampler.samples.length >= 5);
  assert.ok(sampler.samples.every(sample => sample.serverPid === process.pid && sample.rendererPid === process.pid));
  assert.ok(sampler.samples.every(sample => Number.isFinite(sample.receivedWallTimeMs)));
  const gaps = sampler.samples.slice(1).map((sample, index) => sample.timeMs - sampler.samples[index].timeMs);
  assert.ok(Math.max(...gaps) <= 100, JSON.stringify(gaps));
  assert.throws(() => process.kill(stopped.samplerPid, 0), { code: 'ESRCH' });
});

test('missing processes fail instead of becoming zero RSS samples', async () => {
  await assert.rejects(startRSSSampler(2147483647, process.pid, 25), /cannot read resident bytes/);
});

test('invalid native sampling intervals fail before sampling', async () => {
  await assert.rejects(startRSSSampler(process.pid, process.pid, 101), /must not exceed 100 ms/);
});

test('RSS phase validation rejects missing, discontinuous or inconsistent measurements', () => {
  const first = { serverPid: 1, rendererPid: 2, serverRSSKiB: 10, rendererRSSKiB: 20, wallTimeMs: 1000,
    sequence: 0, timeMs: 1, durationMs: 0.2, previousOutputMs: 0, previousWaitMs: 0,
    beforeReadMs: 0.8, serverReadMs: 0.1, rendererReadMs: 0.1 };
  const next = { ...first, sequence: 1, timeMs: 31.5, previousOutputMs: 0.1, previousWaitMs: 30, beforeReadMs: 0.2 };
  validateRSSSample(first, undefined, 1, 2);
  validateRSSSample(next, first, 1, 2);
  for (const mutation of [{ serverPid: 2 }, { rendererPid: 1 }, { serverRSSKiB: 0 }, { rendererRSSKiB: NaN },
    { wallTimeMs: Infinity }, { sequence: 2 }, { timeMs: 0.5 }, { previousOutputMs: undefined },
    { previousWaitMs: -1 }, { beforeReadMs: NaN }, { serverReadMs: 1 }, { rendererReadMs: 2 },
    { durationMs: 0.3 }, { previousWaitMs: 31 }]) {
    assert.throws(() => validateRSSSample({ ...next, ...mutation }, first, 1, 2), /Invalid native RSS sample/);
  }
});

test('requested scheduling observations are validated without inventing policy for old reports', () => {
  const first = { serverPid: 1, rendererPid: 2, serverRSSKiB: 10, rendererRSSKiB: 20, wallTimeMs: 1000,
    sequence: 0, timeMs: 1, durationMs: 0.2, previousOutputMs: 0, previousWaitMs: 0,
    beforeReadMs: 0.8, serverReadMs: 0.1, rendererReadMs: 0.1 };
  validateRSSSample(first, undefined, 1, 2);
  assert.throws(() => validateRSSSample(first, undefined, 1, 2, true), /scheduling observation/);
  for (const requestedQos of [0, 9, 17, 21, 25, 33]) {
    validateRSSSample({ ...first, scheduling: { requestedQos, relativePriority: -15, nice: -20 } }, undefined, 1, 2, true);
    validateRSSSample({ ...first, scheduling: { requestedQos, relativePriority: 0, nice: 20 } }, undefined, 1, 2, true);
  }
  for (const mutation of [{ requestedQos: 99 }, { requestedQos: '33' }, { relativePriority: -16 },
    { relativePriority: 1 }, { relativePriority: 0.1 }, { nice: -21 }, { nice: 21 }, { nice: NaN }]) {
    const scheduling = { requestedQos: 33, relativePriority: 0, nice: 0, ...mutation };
    assert.throws(() => validateRSSSample({ ...first, scheduling }, undefined, 1, 2), /scheduling observation/);
  }
});

test('a stalled output consumer is visible in the native output phase, not hidden as sampling time', { timeout: 10000 }, async t => {
  const probe = nativeProbe(t, 1);
  await delay(1500);
  probe.consume();
  await delay(150);
  const gap = largestGap(await probe.finish());
  assert.ok(gap.gapMs > 100, JSON.stringify(gap));
  assert.ok(gap.previousOutputMs > 100, JSON.stringify(gap));
  t.diagnostic(JSON.stringify({ scenario: 'blocked-consumer', ...gap }));
});

test('suspending only the owned sampler retains a visible interval violation', { timeout: 10000 }, async t => {
  const probe = nativeProbe(t, 25);
  await once(probe.consume(), 'line');
  probe.child.kill('SIGSTOP');
  await delay(180);
  probe.child.kill('SIGCONT');
  await delay(100);
  const gap = largestGap(await probe.finish());
  assert.ok(gap.gapMs > 150, JSON.stringify(gap));
  assert.ok(gap.previousWaitMs > 150, JSON.stringify(gap));
  t.diagnostic(JSON.stringify({ scenario: 'suspended-sampler', ...gap }));
});
