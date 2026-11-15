import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

export function validateHighwaterSample(sample, previous, pids, observerPid) {
  assert.ok(Number.isSafeInteger(observerPid) && observerPid > 0);
  assert.equal(sample.schema, 1);
  assert.equal(sample.observerPid, observerPid);
  assert.equal(sample.sequence, previous ? previous.sequence + 1 : 0);
  assert.equal(typeof sample.finalObservation, 'boolean');
  assert.notEqual(previous?.finalObservation, true);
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

let executable;
export function buildHighwaterObserver() {
  assert.equal(process.platform, 'darwin', 'kernel RSS observer requires macOS');
  if (!executable) {
    mkdirSync('.cache/alpha', { recursive: true });
    const output = resolve('.cache/alpha/rss-highwater');
    execFileSync('cc', ['-Wall', '-Wextra', '-Werror', '-O2', resolve('tests/large-workflows/rss-highwater.c'), '-o', output]);
    executable = output;
  }
  return executable;
}

export async function startHighwaterObserver(pids, intervalMs = 25) {
  assert.equal(pids.length, 2);
  assert.equal(new Set(pids).size, 2);
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
  assert.ok(Number.isInteger(intervalMs) && intervalMs > 0 && intervalMs <= 100);
  const binary = buildHighwaterObserver();
  const binarySHA256 = createHash('sha256').update(readFileSync(binary)).digest('hex');
  const child = spawn(binary, ['--watch', ...pids.map(String), String(intervalMs)]);
  const samples = [];
  let stopping = false, failure, stderr = '', resolveFirst, rejectFirst, stopPromise;
  const first = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  child.stderr.on('data', data => { stderr += data; });
  child.on('error', error => { failure = error; rejectFirst(error); });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const sample = JSON.parse(line);
      validateHighwaterSample(sample, samples.at(-1), pids, child.pid);
      if (sample.finalObservation) assert.equal(stopping, true, 'unsolicited final observation');
      sample.receivedTimeMs = performance.now();
      samples.push(sample);
      resolveFirst();
    } catch (error) { failure ||= error; rejectFirst(error); child.kill('SIGTERM'); }
  });
  const closed = new Promise(resolve => child.on('close', (code, signal) => {
    if (!stopping || code !== 0 || signal) failure ||= new Error(`Kernel RSS observer exited: ${code}/${signal}: ${stderr}`);
    if (!samples.length) rejectFirst(failure || new Error('Kernel RSS observer returned no samples'));
    resolve();
  }));
  const join = async () => {
    const timeout = setTimeout(() => {
      failure ||= new Error('Kernel RSS observer shutdown timed out');
      child.kill('SIGKILL');
    }, 5000);
    try { await closed; } finally { clearTimeout(timeout); }
  };
  const startupTimeout = setTimeout(() => rejectFirst(new Error('Kernel RSS observer startup timed out')), 5000);
  try { await first; }
  catch (error) { stopping = true; child.kill('SIGTERM'); await join(); throw error; }
  finally { clearTimeout(startupTimeout); }
  const startedTimeMs = performance.now();
  return {
    samples,
    stop() {
      return stopPromise ||= (async () => {
        const stopRequestedTimeMs = performance.now();
        stopping = true;
        child.kill('SIGTERM');
        await join();
        const report = { method: 'kernel-lifetime-rss-v1', source: 'MACH_TASK_BASIC_INFO.resident_size_max',
          observerPid: child.pid, observerExitCode: child.exitCode, binarySHA256, intervalMs, samples,
          startedTimeMs, stopRequestedTimeMs, stoppedTimeMs: performance.now() };
        try {
          if (failure) throw failure;
          assert.equal(samples.at(-1)?.finalObservation, true, 'missing post-stop final observation');
          assert.ok(samples.at(-1).receivedTimeMs >= stopRequestedTimeMs);
          return report;
        } catch (error) { error.highwaterReport = report; throw error; }
      })();
    },
  };
}

export function summarizeHighwater(report, idle, serverPid, rendererPid) {
  assert.equal(report.method, 'kernel-lifetime-rss-v1');
  assert.equal(report.observerExitCode, 0);
  assert.equal(report.intervalMs, 25);
  assert.ok(report.samples.length >= 2);
  assert.ok(Number.isFinite(report.startedTimeMs) && report.startedTimeMs > 0);
  assert.ok(Number.isFinite(report.stopRequestedTimeMs) && Number.isFinite(report.stoppedTimeMs));
  assert.ok(report.stopRequestedTimeMs > report.startedTimeMs);
  assert.ok(report.stoppedTimeMs >= report.stopRequestedTimeMs);
  report.samples.forEach((sample, index) => validateHighwaterSample(sample, report.samples[index - 1], [serverPid, rendererPid], report.observerPid));
  const final = report.samples.at(-1);
  assert.equal(final.finalObservation, true, 'missing post-stop final observation');
  assert.ok(final.receivedTimeMs >= report.stopRequestedTimeMs && final.receivedTimeMs <= report.stoppedTimeMs);
  assert.equal(idle.serverPid, serverPid); assert.equal(idle.rendererPid, rendererPid);
  const result = { ...report };
  for (const [index, name] of ['server', 'renderer'].entries()) {
    const baseline = idle[`${name}RSSKiB`] * 1024;
    assert.ok(Number.isSafeInteger(baseline) && baseline > 0);
    assert.ok(final.processes[index].peakBytes >= baseline);
    result[`${name}PeakBytes`] = final.processes[index].peakBytes;
    result[`${name}IdleCurrentBytes`] = baseline;
    result[`${name}IncreaseBytes`] = final.processes[index].peakBytes - baseline;
  }
  result.maxIntervalMs = report.samples.slice(1).reduce((max, sample, index) => Math.max(max, sample.monotonicMs - report.samples[index].monotonicMs), 0);
  return result;
}

export function validateHighwaterCoverage(report, phaseTimes) {
  assert.ok(phaseTimes.length > 0, 'workflow phases required');
  assert.equal(report.samples.at(-1)?.finalObservation, true);
  for (const time of phaseTimes) {
    assert.ok(Number.isFinite(time) && time >= report.startedTimeMs && time <= report.stopRequestedTimeMs,
      'kernel RSS observation does not cover the complete workflow');
  }
}
