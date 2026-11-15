import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queryScrollPolicy, validateQueryScroll } from './query-scroll-contract.mjs';

const desktop = { OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: 'task-owned test screen',
  OPENCSV_TEST_DISPLAY_BOUNDS: '[1728,0,1920,1080]', OPENCSV_QUERY_SCROLL_MODE: 'acceptance' };
function valid() {
  const query = { documentId: 'doc', generation: 1, worksheet: 'Data', viewVersion: 0, jobId: 'job' };
  return { policy: queryScrollPolicy(desktop), headless: false, format: 'xlsx', indexBeforeQuery: { state: 'indexing' },
    query, startedNodeMs: 100, endedNodeMs: 10120,
    observation: { started: 100, ended: 10120, frames: Array.from({ length: 601 }, (_, index) => 100 + index * 1000 / 60),
      longTasks: [], visibilityChanges: [{ time: 100, state: 'visible' }] },
    statuses: [0, 5000, 10120].map((time, index) => ({ startedNodeMs: time, endedNodeMs: time + 10,
      value: { ...query, state: 'running', processedRows: index * 10000 } })),
    interactions: ['small-tab-selection', 'large-tab-selection'].map((kind, index) => ({ kind,
      startedNodeMs: 3000 + index * 1000, endedNodeMs: 3100 + index * 1000,
      actualDocumentId: String(index), expectedDocumentId: String(index), actualSelected: { row: 0, col: 1 },
      expectedSelected: { row: 0, col: 1 }, actualValues: ['1', 'data'], expectedValues: ['1', 'data'] })),
    wheelEvents: 700, scrollBefore: 0, scrollAfter: 39200 };
}

test('diagnostic mode defaults to background and cannot authorize a desktop', () => {
  assert.deepEqual(queryScrollPolicy({}), { mode: 'diagnostic', acceptance: false, runs: 1 });
  assert.throws(() => queryScrollPolicy({ OPENCSV_QUERY_SCROLL_MODE: 'acceptance' }), /authorized desktop/);
  assert.throws(() => queryScrollPolicy({ ...desktop, OPENCSV_QUERY_SCROLL_MODE: 'diagnostic' }), /background/);
  assert.throws(() => queryScrollPolicy({ OPENCSV_QUERY_SCROLL_MODE: 'accceptance' }), /Unknown/);
  assert.equal(queryScrollPolicy(desktop).runs, 3);
});

test('complete live-workload, interaction and 60 Hz evidence qualifies its scoped measurement', () => {
  const summary = validateQueryScroll(valid());
  assert.equal(summary.acceptance, true);
  assert.ok(summary.p95 < 16.7);
});

test('CSV identities remain comparable after JSON omits an absent worksheet', () => {
  const report = valid(); report.format = 'csv';
  delete report.query.worksheet;
  report.statuses.forEach(sample => { delete sample.value.worksheet; });
  assert.equal(validateQueryScroll(JSON.parse(JSON.stringify(report))).acceptance, true);
});

test('frame P95 fails even when the median is still a 60 Hz cadence', () => {
  const report = valid();
  let time = 100;
  report.observation.frames = [time];
  for (let index = 0; index < 600; index++) {
    time += index % 10 === 0 ? 35 : 14.8;
    report.observation.frames.push(time);
  }
  report.observation.ended = time + 10;
  report.endedNodeMs = time + 20;
  report.statuses.at(-1).startedNodeMs = report.endedNodeMs;
  report.statuses.at(-1).endedNodeMs = report.endedNodeMs + 10;
  assert.throws(() => validateQueryScroll(report), /P95/);
});

test('background observations never qualify the display performance gate', () => {
  const report = valid();
  report.policy = queryScrollPolicy({}); report.headless = true;
  report.observation.longTasks.push({ start: 1000, duration: 120 });
  assert.equal(validateQueryScroll(report).acceptance, false);
  report.policy = queryScrollPolicy(desktop);
  assert.throws(() => validateQueryScroll(report), /must not be mixed/);
});

const mutations = [
  ['short duration', report => { report.observation.ended = 9000; }],
  ['short frame coverage', report => { report.observation.frames.splice(400); }],
  ['invalid frame clock', report => { report.observation.frames[20] = NaN; }],
  ['hidden page', report => { report.observation.visibilityChanges.push({ time: 5000, state: 'hidden' }); }],
  ['finished workload', report => { report.statuses.at(-1).value.state = 'ready'; }],
  ['stalled workload', report => { report.statuses.forEach(sample => { sample.value.processedRows = 1; }); }],
  ['replaced query', report => { report.statuses[1].value.jobId = 'replacement'; }],
  ['late initial observation', report => { report.statuses[0].endedNodeMs = 101; }],
  ['early final observation', report => { report.statuses.at(-1).startedNodeMs = 10119; }],
  ['already prepared XLSX', report => { report.indexBeforeQuery.state = 'ready'; }],
  ['missing interaction', report => { report.interactions.pop(); }],
  ['late interaction', report => { report.interactions[0].endedNodeMs = 10121; }],
  ['wrong tab', report => { report.interactions[0].actualDocumentId = 'wrong'; }],
  ['wrong selection', report => { report.interactions[1].actualSelected.row = 1000; }],
  ['stale value', report => { report.interactions[1].actualValues = ['wrong']; }],
  ['missing wheels', report => { report.wheelEvents = 0; }],
  ['stationary grid', report => { report.scrollAfter = 900; }],
  ['long task', report => { report.observation.longTasks.push({ start: 5000, duration: 101 }); }],
  ['120 Hz', report => { report.observation.frames = Array.from({ length: 1201 }, (_, index) => 100 + index * 1000 / 120); }],
  ['slow frames', report => { report.observation.frames = Array.from({ length: 281 }, (_, index) => 100 + index * 1000 / 28); }],
];
for (const [name, mutate] of mutations) test(`reject ${name}`, () => {
  const report = valid(); mutate(report);
  assert.throws(() => validateQueryScroll(report));
});
