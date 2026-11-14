import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRSSSampler, validateRSSSample } from '../ui/rss-sampler.mjs';
import { validateHighwaterSample } from './rss-highwater-observer.mjs';

const prefix = process.argv[2];
assert.match(prefix ?? '', /^[a-z0-9-]+$/);
assert.equal(process.platform, 'darwin');
const root = '.cache/alpha', output = `${root}/${prefix}.json`;
assert.equal(existsSync(output), false);
const probe = `${root}/rss-highwater`, target = `${root}/rss-transient-target`;
for (const name of ['rss-highwater', 'rss-transient-target']) {
  execFileSync('cc', ['-Wall', '-Wextra', '-Werror', '-O2', `tests/large-workflows/${name}.c`, '-o', `${root}/${name}`]);
}
const report = { diagnosticOnly: true, acceptance: false, at: new Date().toISOString(),
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  os: execFileSync('sw_vers', [], { encoding: 'utf8' }).trim(),
  binaries: Object.fromEntries([probe, target].map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')])),
  complete: false, children: [], controls: [], reads: [], errors: [] };
const save = () => writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
const owned = [];
function childProcess(binary, args) {
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { child, rows: [], stderr: '', closed: once(child, 'close') };
  child.stderr.on('data', data => { state.stderr += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    try { state.rows.push(JSON.parse(line)); } catch (error) { report.errors.push(error.message); }
  });
  owned.push(state); report.children.push({ binary, args, pid: child.pid });
  return state;
}
async function waitRows(state, count) {
  const deadline = performance.now() + 5000;
  while (state.rows.length < count && performance.now() < deadline) {
    assert.equal(state.child.exitCode, null, state.stderr);
    assert.equal(state.child.signalCode, null, state.stderr);
    await delay(5);
  }
  assert.ok(state.rows.length >= count, state.stderr || 'No diagnostic response');
  return state.rows[count - 1];
}
function read(pid) {
  const result = spawnSync(probe, [String(pid)], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const sample = JSON.parse(result.stdout);
  validateHighwaterSample(sample, undefined, [pid], result.pid);
  report.reads.push(sample);
  return sample.processes[0];
}
async function stop(state) {
  if (state.child.exitCode === null && state.child.signalCode === null) {
    state.child.kill('SIGCONT'); state.child.kill('SIGTERM');
  }
  return await state.closed;
}
try {
  const targets = [childProcess(target, []), childProcess(target, [])];
  for (const item of targets) await waitRows(item, 1);
  const pids = targets.map(item => item.child.pid), baseline = pids.map(read);
  const current = childProcess(buildRSSSampler(), [...pids.map(String), '25']);
  const peak = childProcess(probe, ['--watch', ...pids.map(String), '25']);
  await waitRows(current, 3); await waitRows(peak, 3);
  // Only diagnostic observers pause; both allocation targets continue normally.
  current.child.kill('SIGSTOP'); peak.child.kill('SIGSTOP');
  await delay(30);
  for (const [index, mib] of [64, 128].entries()) {
    targets[index].child.stdin.write(`${mib}\n`);
    const allocated = await waitRows(targets[index], 2);
    assert.equal(allocated.touchedBytes, mib * 1048576);
    const after = read(pids[index]);
    assert.ok(after.peakBytes >= baseline[index].currentAfterBytes + (mib - 2) * 1048576);
    assert.ok(after.currentAfterBytes < after.peakBytes - (mib - 2) * 1048576);
    assert.equal(after.peakBytes, allocated.peakBytes);
  }
  await delay(180);
  current.child.kill('SIGCONT'); peak.child.kill('SIGCONT');
  await delay(120);
  assert.deepEqual(await stop(current), [0, null], current.stderr);
  assert.deepEqual(await stop(peak), [0, null], peak.stderr);
  current.rows.forEach((sample, index) => validateRSSSample(sample, current.rows[index - 1], ...pids, true));
  peak.rows.forEach((sample, index) => validateHighwaterSample(sample, peak.rows[index - 1], pids, peak.child.pid));
  const gap = (rows, key) => Math.max(...rows.slice(1).map((row, index) => row[key] - rows[index][key]));
  report.currentSamples = current.rows; report.peakSamples = peak.rows;
  report.currentGapMs = gap(current.rows, 'timeMs'); report.peakGapMs = gap(peak.rows, 'monotonicMs');
  assert.ok(report.currentGapMs > 180 && report.peakGapMs > 180);
  for (const [index, key] of ['serverRSSKiB', 'rendererRSSKiB'].entries()) {
    const sampled = Math.max(...current.rows.map(row => row[key] * 1024));
    const final = peak.rows.at(-1).processes[index];
    assert.ok(final.peakBytes > sampled + (index ? 120 : 60) * 1048576);
    assert.equal(final.peakBytes, targets[index].rows[1].peakBytes);
    report.controls.push(`target ${index}: released spike missed by current samples but retained by kernel peak`);
    targets[index].child.stdin.write('16\n');
    await waitRows(targets[index], 3);
    assert.equal(read(pids[index]).peakBytes, final.peakBytes);
    report.controls.push(`target ${index}: smaller later allocation does not reset lifetime peak`);
  }
  const first = peak.rows[0], original = peak.rows[1];
  const mutations = [
    ['missing peak', s => { delete s.processes[0].peakBytes; }],
    ['wrong PID', s => { s.processes[0].pid++; }],
    ['changed lifetime', s => { s.processes[0].startMicroseconds++; }],
    ['dropped sequence', s => { s.sequence++; }],
    ['zero current', s => { s.processes[0].procCurrentBytes = 0; }],
    ['counter below current', s => { s.processes[0].peakBytes = s.processes[0].currentBeforeBytes - 1; }],
    ['wrong observer', s => { s.observerPid++; }],
    ['backward time', s => { s.monotonicMs = first.monotonicMs; }],
  ];
  for (const [name, change] of mutations) {
    const sample = structuredClone(original); change(sample);
    assert.throws(() => validateHighwaterSample(sample, first, pids, peak.child.pid));
    report.controls.push(`rejected ${name}`);
  }
  for (const args of [['0'], ['-1'], ['2147483647'], ['1x'], ['--watch', ...pids.map(String), '101']]) {
    const bad = spawnSync(probe, args, { encoding: 'utf8', timeout: 5000 });
    assert.ok(bad.status !== 0); assert.equal(bad.stdout, '');
    report.controls.push(`rejected arguments ${args.join(' ')}`);
  }
  for (const item of targets) {
    item.child.stdin.end('0\n');
    assert.deepEqual(await item.closed, [0, null], item.stderr);
    const gone = spawnSync(probe, [String(item.child.pid)], { encoding: 'utf8', timeout: 5000 });
    assert.ok(gone.status !== 0); assert.equal(gone.stdout, '');
    report.controls.push('dead target rejected without zero-valued sample');
  }
  report.targets = targets.map(item => item.rows);
  assert.deepEqual(report.errors, []);
  report.complete = true;
} catch (error) {
  report.errors.push(error.stack); process.exitCode = 1;
} finally {
  for (const item of owned) await stop(item);
  report.exitedPids = owned.map(item => {
    assert.throws(() => process.kill(item.child.pid, 0), { code: 'ESRCH' });
    return item.child.pid;
  });
  report.finishedAt = new Date().toISOString(); save();
  console.log(JSON.stringify({ output, complete: report.complete, controls: report.controls.length,
    currentGapMs: report.currentGapMs, peakGapMs: report.peakGapMs, errors: report.errors }));
}
