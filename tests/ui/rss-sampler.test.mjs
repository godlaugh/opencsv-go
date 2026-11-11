import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { startRSSSampler } from './rss-sampler.mjs';

test('native RSS sampling continues during a blocked Node event loop and joins on stop', async () => {
  const sampler = await startRSSSampler(process.pid, process.pid, 25);
  const began = performance.now();
  while (performance.now() - began < 180) { /* Simulate a busy test runner. */ }
  const stopped = await sampler.stop();
  assert.equal(stopped.samplerExitCode, 0);
  assert.ok(sampler.samples.length >= 5);
  assert.ok(sampler.samples.every(sample => sample.serverPid === process.pid && sample.rendererPid === process.pid));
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
