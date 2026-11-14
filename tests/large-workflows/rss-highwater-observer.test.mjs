import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHighwaterSample } from './rss-highwater-observer.mjs';

const first = () => ({ schema: 1, observerPid: 3, sequence: 0, monotonicMs: 100, wallTimeMs: 200, readDurationMs: 0.1,
  processes: [{ pid: 1, startSeconds: 10, startMicroseconds: 20,
    currentBeforeBytes: 1000, procCurrentBytes: 1000, currentAfterBytes: 1000, peakBytes: 2000 }] });

test('kernel peak observations preserve process lifetime and monotonically accumulated RSS', () => {
  const before = first(), after = { ...first(), sequence: 1, monotonicMs: 130 };
  validateHighwaterSample(before, undefined, [1], 3);
  validateHighwaterSample(after, before, [1], 3);
  after.processes[0].peakBytes = 3000;
  validateHighwaterSample(after, before, [1], 3);
  after.processes[0].peakBytes = 1500;
  assert.throws(() => validateHighwaterSample(after, before, [1], 3));
});

test('missing, inconsistent and wrong-process fields fail closed', () => {
  for (const change of [s => { s.processes = []; }, s => { s.processes[0].pid = 2; },
    s => { s.processes[0].peakBytes = NaN; }, s => { s.processes[0].currentBeforeBytes = 0; },
    s => { s.processes[0].procCurrentBytes = 3000; }, s => { s.processes[0].startMicroseconds = 1e6; },
    s => { delete s.processes[0].startSeconds; }, s => { s.observerPid = 4; },
    s => { s.sequence = 1; }, s => { s.schema = 2; }, s => { s.readDurationMs = -1; }]) {
    const sample = first(); change(sample);
    assert.throws(() => validateHighwaterSample(sample, undefined, [1], 3));
  }
});

test('diagnostic schema retains a long gap without pretending it meets the original interval gate', () => {
  const before = first(), after = { ...first(), sequence: 1, monotonicMs: 500 };
  validateHighwaterSample(after, before, [1], 3);
  assert.ok(after.monotonicMs - before.monotonicMs > 100);
  after.processes[0].startMicroseconds++;
  assert.throws(() => validateHighwaterSample(after, before, [1], 3));
});
