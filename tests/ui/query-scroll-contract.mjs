import assert from 'node:assert/strict';
import { desktopTestPolicy, requireDesktopTests } from './desktop-policy.mjs';

export const scrollDurationMs = 10_000;

export function queryScrollPolicy(env = process.env) {
  const mode = env.OPENCSV_QUERY_SCROLL_MODE || 'diagnostic';
  assert.ok(['diagnostic', 'acceptance'].includes(mode), 'Unknown query-scroll mode');
  const desktop = desktopTestPolicy(env);
  if (mode === 'acceptance') requireDesktopTests(env);
  else assert.equal(desktop.desktop, false, 'Diagnostic query scrolling must stay in background mode');
  return { mode, acceptance: mode === 'acceptance', runs: mode === 'acceptance' ? 3 : 1 };
}

// This observer is serialized into the page. It observes the real clock and
// never schedules wheel events, delays workers or overrides rendering APIs.
export function startScrollObservation() {
  if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) throw new Error('Long-task observation is unavailable');
  const started = performance.now();
  const frames = [], longTasks = [], visibilityChanges = [];
  const append = entries => longTasks.push(...entries.map(entry => ({
    start: entry.startTime, duration: entry.duration, name: entry.name,
    attribution: Array.from(entry.attribution || [], item => item.toJSON()),
  })));
  const observer = new PerformanceObserver(list => append(list.getEntries()));
  observer.observe({ type: 'longtask', buffered: false });
  const visibility = () => visibilityChanges.push({ time: performance.now(), state: document.visibilityState });
  visibility();
  document.addEventListener('visibilitychange', visibility);
  let request;
  const tick = now => { frames.push(now); request = requestAnimationFrame(tick); };
  request = requestAnimationFrame(tick);
  performance.mark('opencsv-query-scroll-start');
  globalThis.__stopQueryScroll = () => {
    const ended = performance.now();
    cancelAnimationFrame(request);
    append(observer.takeRecords());
    observer.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    performance.mark('opencsv-query-scroll-end');
    delete globalThis.__stopQueryScroll;
    return { started, ended, frames, longTasks, visibilityChanges };
  };
}

const identityKeys = ['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'];
export const queryIdentity = value => Object.fromEntries(identityKeys.map(key => [key, value[key]]));

export function validateQueryScroll(report) {
  const { observation, statuses, interactions, policy } = report;
  assert.ok(['diagnostic', 'acceptance'].includes(policy.mode), 'Unknown recorded mode');
  assert.equal(policy.acceptance, policy.mode === 'acceptance');
  assert.equal(report.headless, !policy.acceptance, 'Desktop and diagnostic evidence must not be mixed');
  assert.ok(['csv', 'xlsx'].includes(report.format), 'Unknown workload format');
  assert.ok(report.query.documentId && report.query.jobId, 'Missing query identity');
  assert.ok(Number.isFinite(observation.started) && Number.isFinite(observation.ended));
  assert.ok(observation.ended - observation.started >= scrollDurationMs, 'Need ten real seconds');
  assert.ok(observation.frames.length > 250, 'Insufficient observed frames');
  const intervals = observation.frames.slice(1).map((time, index) => {
    const previous = observation.frames[index];
    assert.ok(Number.isFinite(time) && Number.isFinite(previous) && time > previous, 'Invalid frame clock');
    return time - previous;
  });
  // A rAF timestamp may precede the callback by one frame; retain it as observed.
  assert.ok(observation.frames[0] >= observation.started - 50);
  assert.ok(observation.frames.at(-1) <= observation.ended);
  assert.ok(observation.frames.at(-1) - observation.frames[0] >= scrollDurationMs - 100,
    'Frames do not cover the measured interval');
  assert.ok(observation.visibilityChanges.length > 0);
  assert.ok(observation.visibilityChanges.every(entry => entry.state === 'visible'), 'Page became hidden');
  assert.ok(Number.isFinite(report.startedNodeMs) && report.endedNodeMs >= report.startedNodeMs + scrollDurationMs);
  assert.ok(statuses.length >= 3, 'Missing live workload observations');
  assert.ok(statuses[0].endedNodeMs <= report.startedNodeMs, 'Workload must be running before scrolling');
  assert.ok(statuses.at(-1).startedNodeMs >= report.endedNodeMs, 'Workload must still run after scrolling');
  for (const [index, sample] of statuses.entries()) {
    assert.equal(sample.value.state, 'running', 'A completed/held replacement is not live query load');
    assert.deepEqual(queryIdentity(sample.value), queryIdentity(report.query), 'Query identity changed');
    assert.ok(Number.isFinite(sample.value.processedRows) && sample.value.processedRows >= 0);
    assert.ok(sample.endedNodeMs >= sample.startedNodeMs);
    if (index) {
      assert.ok(sample.startedNodeMs >= statuses[index - 1].endedNodeMs);
      assert.ok(sample.value.processedRows >= statuses[index - 1].value.processedRows);
    }
  }
  assert.ok(statuses.at(-1).value.processedRows > statuses[0].value.processedRows, 'Workload did not progress');
  if (report.format === 'xlsx') assert.equal(report.indexBeforeQuery.state, 'indexing', 'XLSX preparation must overlap query startup');
  assert.deepEqual(interactions.map(item => item.kind), ['small-tab-selection', 'large-tab-selection']);
  for (const item of interactions) {
    assert.ok(item.startedNodeMs >= report.startedNodeMs && item.endedNodeMs <= report.endedNodeMs);
    assert.ok(item.endedNodeMs >= item.startedNodeMs);
    assert.equal(item.actualDocumentId, item.expectedDocumentId);
    assert.deepEqual(item.actualSelected, item.expectedSelected);
    assert.deepEqual(item.actualValues, item.expectedValues);
  }
  assert.ok(report.wheelEvents >= 100, 'Missing sustained scrolling input');
  assert.ok(report.scrollAfter - report.scrollBefore > 1000, 'Large grid did not scroll');
  const sorted = intervals.slice().sort((left, right) => left - right);
  const summary = { durationMs: observation.ended - observation.started, frameCount: observation.frames.length,
    p50: sorted[Math.floor(sorted.length * .5)], p95: sorted[Math.ceil(sorted.length * .95) - 1],
    maxFrameMs: sorted.at(-1), longTasks: observation.longTasks.filter(task => task.start < observation.ended && task.start + task.duration > observation.started),
    acceptance: policy.acceptance };
  for (const task of observation.longTasks) assert.ok(Number.isFinite(task.start) && Number.isFinite(task.duration) && task.duration >= 0);
  if (policy.acceptance) {
    assert.ok(summary.p50 > 14 && summary.p50 < 19, 'Real display cadence must be 60 Hz');
    assert.ok(summary.p95 <= 33.4, 'Frame P95 exceeds 33.4 ms');
    // Conservatively reject every >100-ms page task; never silently discard one
    // as browser overhead. The retained CDP trace supports attribution review.
    assert.deepEqual(summary.longTasks.filter(task => task.duration > 100), [], 'Page main-thread task exceeds 100 ms');
  }
  return summary;
}
