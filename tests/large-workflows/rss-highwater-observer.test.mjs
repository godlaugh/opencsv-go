import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeHighwater, validateHighwaterCoverage, validateHighwaterSample } from './rss-highwater-observer.mjs';

const first = () => ({ schema: 1, observerPid: 3, sequence: 0, monotonicMs: 100, wallTimeMs: 200, readDurationMs: 0.1, finalObservation: false,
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
    s => { s.sequence = 1; }, s => { s.schema = 2; }, s => { s.readDurationMs = -1; },
    s => { delete s.finalObservation; }]) {
    const sample = first(); change(sample);
    assert.throws(() => validateHighwaterSample(sample, undefined, [1], 3));
  }
});

test('schema retains a long gap without pretending it meets the original interval gate', () => {
  const before = first(), after = { ...first(), sequence: 1, monotonicMs: 500 };
  validateHighwaterSample(after, before, [1], 3);
  assert.ok(after.monotonicMs - before.monotonicMs > 100);
  after.processes[0].startMicroseconds++;
  assert.throws(() => validateHighwaterSample(after, before, [1], 3));
});

function workflow() {
  const sample = first();
  sample.processes = [1, 2].map(pid => ({ ...sample.processes[0], pid,
    currentBeforeBytes: 1024, procCurrentBytes: 1024, currentAfterBytes: 1024, peakBytes: 3072 }));
  const final = structuredClone(sample);
  final.sequence = 1; final.monotonicMs = 500; final.finalObservation = true;
  final.receivedTimeMs = 90;
  final.processes.forEach(p => { p.peakBytes = 4096; });
  return { method: 'kernel-lifetime-rss-v1', observerPid: 3, observerExitCode: 0, intervalMs: 25,
    startedTimeMs: 20, stopRequestedTimeMs: 80, stoppedTimeMs: 100, samples: [sample, final] };
}
const idle = { serverPid: 1, rendererPid: 2, serverRSSKiB: 1, rendererRSSKiB: 1 };

test('approved summary uses lifetime maximum minus idle current RSS, never initial peak', () => {
  const result = summarizeHighwater(workflow(), idle, 1, 2);
  assert.equal(result.serverPeakBytes, 4096);
  assert.equal(result.serverIncreaseBytes, 3072);
  assert.equal(result.rendererIncreaseBytes, 3072);
  assert.equal(result.maxIntervalMs, 400);
  validateHighwaterCoverage(result, [25, 50, 65, 79]);
});

test('an EOF-only observation cannot cover later reuse, companion and cleanup phases', () => {
  const report = summarizeHighwater(workflow(), idle, 1, 2);
  for (const phases of [[], [19], [25, 81], [25, 50, NaN]]) {
    assert.throws(() => validateHighwaterCoverage(report, phases));
  }
});

test('missing or early final observations and invalid idle identities fail closed', () => {
  for (const mutate of [r => { r.samples.at(-1).finalObservation = false; },
    r => { r.samples.at(-1).receivedTimeMs = 79; }, r => { r.samples.at(-1).receivedTimeMs = 101; },
    r => { r.samples[0].finalObservation = true; }, r => { r.observerExitCode = 1; },
    r => { r.stopRequestedTimeMs = 19; }, r => { r.stoppedTimeMs = Infinity; },
    r => { r.stopRequestedTimeMs = Infinity; }, r => { r.samples.pop(); }]) {
    const report = workflow(); mutate(report);
    assert.throws(() => summarizeHighwater(report, idle, 1, 2));
  }
  for (const baseline of [{ ...idle, serverPid: 4 }, { ...idle, rendererRSSKiB: NaN }, { ...idle, serverRSSKiB: 5 }]) {
    assert.throws(() => summarizeHighwater(workflow(), baseline, 1, 2));
  }
});
