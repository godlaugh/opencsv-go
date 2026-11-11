import test from 'node:test';
import assert from 'node:assert/strict';
import { createLargeViews, queryIdentity } from '../../web/src/large-views.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const state = (version, extra = {}) => ({ documentId: 'a', generation: 1, worksheet: '', viewVersion: version,
  jobId: version, active: true, state: 'ready', rows: 10, processedRows: 20, totalFinal: true, ...extra });
function harness(handler) {
  const events = [], errors = [], calls = [];
  const views = createLargeViews({ pollDelay: 60_000, onChange: job => events.push(job.status), onPending() {},
    onError: (_id, _generation, error) => errors.push(error.message),
    request: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const value = await handler(url, body);
      return { ok: !value.error, json: async () => value };
    },
  });
  return { views, events, errors, calls };
}
const change = (views, query = 'x') => views.change({ documentId: 'a', generation: 1, options: { query }, descriptor: { query } });

test('superseded starts serialize; only the final view is published', async () => {
  const gate = deferred(), started = deferred();
  const h = harness(async (_url, body) => {
    if (body.options.query === 'first') { started.resolve(); await gate.promise; return state(2); }
    return state(3);
  });
  try {
    const first = change(h.views, 'first');
    await started.promise;
    const second = change(h.views, 'second');
    gate.resolve();
    assert.deepEqual(await Promise.all([first, second]), [false, true]);
    assert.deepEqual(h.events.map(item => item.viewVersion), [3]);
    assert.equal(h.views.get('a').descriptor.query, 'second');
  } finally { h.views.close(); }
});

test('invalid replacement retains the last accepted view and descriptor', async () => {
  const h = harness(async (_url, body) => body.options.query === 'bad' ? { error: 'invalid predicate' } : state(2));
  try {
    await change(h.views);
    assert.equal(await change(h.views, 'bad'), false);
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.equal(h.views.get('a').descriptor.query, 'x');
    assert.deepEqual(h.errors, ['invalid predicate']);
  } finally { h.views.close(); }
});

test('closing also retires a superseded in-flight start, not just the latest queued request', async () => {
  const gate = deferred(), started = deferred();
  const h = harness(async (url) => {
    if (url === '/api/filter/start') { started.resolve(); await gate.promise; return state(2, { state: 'running' }); }
    return state(2, { state: 'cancelled' });
  });
  const first = change(h.views, 'first');
  await started.promise;
  const second = change(h.views, 'second');
  h.views.forget('a');
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(h.views.get('a'), undefined);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.calls.map(call => call.url), ['/api/filter/start', '/api/filter/cancel']);
  assert.deepEqual(h.calls[1].body, queryIdentity(state(2)));
});

test('cancel during start waits for identity and retains the cancelled prefix', async () => {
  const gate = deferred(), started = deferred();
  const h = harness(async url => {
    if (url === '/api/filter/start') { started.resolve(); await gate.promise; return state(2, { state: 'running', totalFinal: false }); }
    return state(2, { state: 'cancelled', totalFinal: false });
  });
  try {
    const pending = change(h.views);
    await started.promise;
    const cancelled = h.views.cancel('a');
    gate.resolve();
    await Promise.all([pending, cancelled]);
    assert.equal(h.views.get('a').status.state, 'cancelled');
    assert.equal(h.views.get('a').status.rows, 10);
    assert.equal(h.views.get('a').status.totalFinal, false);
  } finally { h.views.close(); }
});

test('held session metadata cannot regress an accepted view or its final state', async () => {
  const h = harness(async () => state(4));
  try {
    await change(h.views);
    assert.equal(h.views.restore(state(3)).status.viewVersion, 4);
    assert.equal(h.views.restore(state(4, { state: 'running', totalFinal: false })).status.state, 'ready');
    assert.equal(h.views.restore(state(4, { rows: 2 })).status.rows, 10);
  } finally { h.views.close(); }
});
