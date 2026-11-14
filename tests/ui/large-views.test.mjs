import test from 'node:test';
import assert from 'node:assert/strict';
import { createLargeViews, queryIdentity, acceptLargeSearchProgress } from '../../web/src/large-views.js';

test('late search pages cannot regress a fixed view prefix, source cursor or phase', () => {
  const prefix = { state: 'running', matches: 1024, processedRows: 1024 };
  const queued = { ...prefix, phase: 'queued' };
  const scanning = { ...prefix, phase: 'scanning-source', sourceRowsScanned: 8192 };
  const ordering = { ...scanning, phase: 'ordering', sourceRowsScanned: 100000 };
  assert.equal(acceptLargeSearchProgress(null, prefix), true);
  assert.equal(acceptLargeSearchProgress(prefix, queued), true);
  assert.equal(acceptLargeSearchProgress(queued, scanning), true);
  assert.equal(acceptLargeSearchProgress(scanning, ordering), true);
  assert.equal(acceptLargeSearchProgress(scanning, prefix), false);
  assert.equal(acceptLargeSearchProgress(scanning, { ...scanning, sourceRowsScanned: 4096 }), false);
  assert.equal(acceptLargeSearchProgress(ordering, { ...ordering, phase: 'scanning-source' }), false);
  assert.equal(acceptLargeSearchProgress(scanning, { ...scanning, phase: 'queued' }), false);
  assert.equal(acceptLargeSearchProgress(ordering, { ...ordering, matches: 1023 }), false);
  assert.equal(acceptLargeSearchProgress(ordering, { ...ordering, processedRows: 1023 }), false);
  for (const state of ['ready', 'failed', 'stale', 'cancelled']) {
    const terminal = { ...ordering, state };
    assert.equal(acceptLargeSearchProgress(ordering, terminal), true);
    assert.equal(acceptLargeSearchProgress(terminal, ordering), false);
  }
  assert.equal(acceptLargeSearchProgress(ordering, { state: 'failed', matches: 1024, error: 'request failed' }), true);
});

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const state = (version, extra = {}) => ({ documentId: 'a', generation: 1, worksheet: '', viewVersion: version,
  jobId: version, active: true, state: 'ready', rows: 10, processedRows: 20, totalFinal: true, ...extra });
function harness(handler, pollDelay = 60_000, sortFailureMessage) {
  const events = [], errors = [], calls = [];
  const views = createLargeViews({ pollDelay, sortFailureMessage, onChange: job => events.push(job.status), onPending() {},
    onError: (_id, _generation, error) => errors.push(error.message),
    request: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const value = await handler(url, body, init);
      const status = value.status || (value.error && !value.state ? 400 : 200);
      return { ok: status < 400, status, json: async () => value };
    },
  });
  return { views, events, errors, calls };
}
const change = (views, query = 'x') => views.change({ documentId: 'a', generation: 1, options: { query }, descriptor: { query } });
const sortKeys = [{ column: 0, mode: 'number', descending: true }];
const sorting = (extra = {}) => ({ ...queryIdentity(state(1)), jobId: 99, state: 'running', phase: 'scanning', rows: 3, processedRows: 3, ...extra });
const sorted = () => sorting({ state: 'ready', result: state(2, { jobId: 99, sortKeys }) });
const startSort = views => views.change({ documentId: 'a', generation: 1, sortKeys });
const flush = () => new Promise(setImmediate);

test('filter status seeds the prefix immediately, then waits without a second client interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred(), second = deferred();
  let requests = 0;
  const running = state(2, { state: 'running', totalFinal: false });
  const h = harness(async url => url === '/api/view/status' ? (++requests === 1 ? first.promise : second.promise) : running, 200);
  try {
    await change(h.views);
    assert.deepEqual(h.calls[1], { url: '/api/view/status', body: { ...queryIdentity(running), waitForMs: 0 } });
    t.mock.timers.tick(2000);
    assert.equal(requests, 1, 'overlapping status requests');
    first.resolve(running);
    await flush();
    t.mock.timers.tick(0);
    assert.equal(requests, 2, 'an extra client interval delayed the next wait');
    assert.deepEqual(h.calls[2], { url: '/api/view/status', body: { ...queryIdentity(running), waitForMs: 200 } });
    second.resolve(state(2));
    await flush();
    assert.equal(h.events.at(-1).state, 'ready');
    t.mock.timers.tick(2000);
    assert.equal(requests, 2, 'terminal status kept polling');
  } finally { first.resolve(running); second.resolve(state(2)); h.views.close(); }
});

test('a closed tab aborts its status wait and ignores the late completion', async () => {
  const gate = deferred();
  let signal;
  const h = harness(async (url, _body, init) => {
    if (url === '/api/view/status') { signal = init.signal; return gate.promise; }
    return state(2, { state: 'running', totalFinal: false });
  }, 200);
  await change(h.views);
  const published = h.events.length;
  h.views.forget('a');
  assert.equal(signal.aborted, true);
  gate.resolve(state(2));
  await flush();
  assert.equal(h.events.length, published);
  assert.equal(h.views.get('a'), undefined);
});

test('cancelled filter prefix cannot be regressed by an outstanding status wait', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/view/status' ? gate.promise
    : state(2, { state: url === '/api/filter/cancel' ? 'cancelled' : 'running', totalFinal: false }), 200);
  try {
    await change(h.views);
    await h.views.cancel('a');
    gate.resolve(state(2, { state: 'running', totalFinal: false }));
    await flush();
    assert.equal(h.views.get('a').status.state, 'cancelled');
    assert.equal(h.views.get('a').status.totalFinal, false);
    assert.deepEqual(h.errors, []);
  } finally { gate.resolve(state(2)); h.views.close(); }
});

test('replacement aborts the old filter wait and rejects its late result', async () => {
  const gate = deferred();
  let oldSignal;
  const h = harness(async (url, body, init) => {
    if (url === '/api/view/status') { oldSignal = init.signal; return gate.promise; }
    return body.options.query === 'first' ? state(2, { state: 'running', totalFinal: false }) : state(3);
  }, 200);
  try {
    await change(h.views, 'first');
    await change(h.views, 'second');
    assert.equal(oldSignal.aborted, true);
    const published = h.events.length;
    gate.resolve(state(2));
    await flush();
    assert.equal(h.events.length, published);
    assert.equal(h.views.get('a').status.viewVersion, 3);
    assert.equal(h.views.get('a').descriptor.query, 'second');
  } finally { gate.resolve(state(2)); h.views.close(); }
});

test('literal capture failure retains the accepted view and a retryable descriptor', async () => {
  const h = harness(async () => state(2));
  const fallback = { captureOptions: { column: 1 }, body: null };
  try {
    assert.equal(await h.views.change({ documentId: 'a', generation: 1, options: { queryCell: {} }, descriptor: fallback,
      resolveDescriptor: async () => { throw new Error('literal unavailable'); } }), true);
    assert.equal(h.views.get('a').descriptor, fallback);
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.deepEqual(h.errors, ['literal unavailable']);
  } finally { h.views.close(); }
});

test('close during literal capture cancels the started query without publishing its condition', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness(async url => state(2, { state: url.endsWith('cancel') ? 'cancelled' : 'running' }));
  const pending = h.views.change({ documentId: 'a', generation: 1, options: { queryCell: {} },
    resolveDescriptor: async () => { entered.resolve(); await gate.promise; return { body: { query: 'full' } }; } });
  await entered.promise;
  h.views.forget('a');
  gate.resolve();
  assert.equal(await pending, false);
  assert.equal(h.views.get('a'), undefined);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.calls.map(call => call.url), ['/api/filter/start', '/api/filter/cancel']);
});

test('combined replay sends one atomic request and publishes its filter only with completion', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise : sorting());
  try {
    h.views.restore(state(1)).descriptor = { query: 'accepted' };
    const options = { mode: 'values', column: 1, values: ['001'], includeBlank: false, excludeValues: false };
    const descriptor = { expression: 'display', body: options };
    await h.views.change({ documentId: 'a', generation: 1, sortKeys, options, descriptor });
    assert.deepEqual(h.calls[0], { url: '/api/sort/start', body: { documentId: 'a', generation: 1, options: { keys: sortKeys, filter: options } } });
    assert.equal(h.views.get('a').descriptor.query, 'accepted');
    const polling = h.views.sorting('a').polling;
    gate.resolve(sorted());
    await polling;
    assert.deepEqual(h.views.get('a').descriptor, descriptor);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/sort/start', '/api/sort/status']);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('cancelling combined replay retains the previous filter and complete mapping', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise
    : url === '/api/sort/cancel' ? sorting({ state: 'cancelled' }) : sorting());
  try {
    h.views.restore(state(1)).descriptor = { query: 'accepted' };
    await h.views.change({ documentId: 'a', generation: 1, sortKeys,
      options: { query: 'replacement' }, descriptor: { query: 'replacement' } });
    const cancelled = h.views.cancel('a');
    gate.resolve(sorting());
    await cancelled;
    assert.equal(h.views.get('a').status.viewVersion, 1);
    assert.equal(h.views.get('a').descriptor.query, 'accepted');
    assert.equal(h.views.sorting('a'), undefined);
    assert.deepEqual(h.errors, []);
  } finally { gate.resolve(sorting()); h.views.close(); }
});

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

test('sorting keeps the accepted view and descriptor until the complete result arrives', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise : sorting());
  try {
    const accepted = h.views.restore(state(1));
    accepted.descriptor = { query: 'old filter' };
    await startSort(h.views);
    assert.equal(h.views.get('a'), accepted);
    assert.equal(h.views.sorting('a').status.rows, 3);
    const polling = h.views.sorting('a').polling;
    gate.resolve(sorted());
    await polling;
    assert.equal(h.views.sorting('a'), undefined);
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.equal(h.views.get('a').descriptor.query, 'old filter');
    assert.deepEqual(h.events.at(-1).sortKeys, sortKeys);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('clear waits for a publishing poll and never presents its superseded result', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise
    : url === '/api/view/clear' ? state(3, { active: false }) : sorting());
  try {
    h.views.restore(state(1));
    await startSort(h.views);
    const cleared = h.views.change({ documentId: 'a', generation: 1 });
    await flush();
    assert.equal(h.calls.some(call => call.url === '/api/view/clear'), false);
    gate.resolve(sorted());
    assert.equal(await cleared, true);
    assert.equal(h.events.some(item => item.viewVersion === 2), false);
    assert.equal(h.views.get('a').status.viewVersion, 3);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('cancelling a private candidate keeps the accepted map, not its pending descriptor', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise
    : url === '/api/sort/cancel' ? sorting({ state: 'cancelled' }) : { ...state(1), pendingSort: queryIdentity(sorting()) });
  try {
    h.views.restore(state(1)).descriptor = { query: 'accepted' };
    await change(h.views, 'replacement');
    assert.equal(h.views.get('a').descriptor.query, 'accepted');
    const cancelling = h.views.cancel('a');
    gate.resolve(sorting());
    await cancelling;
    assert.equal(h.views.sorting('a'), undefined);
    assert.equal(h.views.get('a').status.viewVersion, 1);
    assert.equal(h.views.get('a').descriptor.query, 'accepted');
    h.views.restore({ ...state(1), pendingSort: queryIdentity(sorting()) });
    assert.equal(h.views.sorting('a'), undefined, 'late session metadata resurrected cancellation');
    assert.deepEqual(h.errors, []);
  } finally { gate.resolve(sorting()); h.views.close(); }
});

test('sorted-filter completion changes its descriptor only with the new mapping', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise : { ...state(1), pendingSort: queryIdentity(sorting()) });
  try {
    h.views.restore(state(1)).descriptor = { query: 'accepted' };
    await change(h.views, 'replacement');
    assert.equal(h.views.get('a').descriptor.query, 'accepted');
    const polling = h.views.sorting('a').polling;
    gate.resolve(sorted());
    await polling;
    assert.equal(h.views.get('a').descriptor.query, 'replacement');
    assert.equal(h.views.get('a').status.viewVersion, 2);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('cancel racing publication accepts the committed result without pretending to roll it back', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise : sorting());
  try {
    h.views.restore(state(1));
    await startSort(h.views);
    const cancelling = h.views.cancel('a');
    gate.resolve(sorted());
    await cancelling;
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.equal(h.views.sorting('a'), undefined);
    assert.equal(h.calls.some(call => call.url === '/api/sort/cancel'), false);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('closing during sort start consumes and cancels the late candidate', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness(async url => {
    if (url === '/api/sort/start') { entered.resolve(); return gate.promise; }
    return sorting({ state: 'cancelled' });
  });
  const pending = startSort(h.views);
  await entered.promise;
  h.views.forget('a');
  gate.resolve(sorting());
  assert.equal(await pending, false);
  assert.equal(h.views.get('a'), undefined);
  assert.equal(h.views.sorting('a'), undefined);
  assert.deepEqual(h.calls.map(call => call.url), ['/api/sort/start', '/api/sort/cancel']);
  assert.deepEqual(h.events, []);
});

test('cancel during sort start joins its candidate without replacing the accepted view', async () => {
  const gate = deferred(), entered = deferred();
  const h = harness(async url => {
    if (url === '/api/sort/start') { entered.resolve(); return gate.promise; }
    return sorting({ state: 'cancelled' });
  });
  try {
    h.views.restore(state(1));
    const pending = startSort(h.views);
    await entered.promise;
    const cancelling = h.views.cancel('a');
    gate.resolve(sorting());
    await Promise.all([pending, cancelling]);
    assert.equal(h.views.get('a').status.viewVersion, 1);
    assert.equal(h.views.sorting('a'), undefined);
    assert.equal(h.calls.some(call => call.url === '/api/sort/status'), false);
  } finally { gate.resolve(sorting()); h.views.close(); }
});

test('session restoration consumes a published sort descriptor before a delayed status response', async () => {
  const gate = deferred();
  const h = harness(async url => url === '/api/sort/status' ? gate.promise : { ...state(1), pendingSort: queryIdentity(sorting()) });
  try {
    h.views.restore(state(1));
    await change(h.views, 'replacement');
    const polling = h.views.sorting('a').polling;
    const restored = h.views.restore(sorted().result);
    assert.equal(restored.descriptor.query, 'replacement');
    gate.resolve(sorted());
    await polling;
    assert.equal(h.views.get('a'), restored);
    assert.equal(h.views.sorting('a'), undefined);
  } finally { gate.resolve(sorted()); h.views.close(); }
});

test('a cached sort reuses the same accepted identity and filter', async () => {
  const h = harness(async () => sorting({ state: 'ready', phase: 'cached', result: state(1, { sortKeys }) }));
  try {
    h.views.restore(state(1, { sortKeys })).descriptor = { query: 'kept' };
    await startSort(h.views);
    assert.equal(h.views.get('a').status.viewVersion, 1);
    assert.equal(h.views.get('a').descriptor.query, 'kept');
    assert.equal(h.views.sorting('a'), undefined);
    assert.deepEqual(h.calls.map(call => call.url), ['/api/sort/start']);
  } finally { h.views.close(); }
});

test('permanent sort identity errors stop polling without replacing the accepted view', async () => {
  const h = harness(async url => url === '/api/sort/status' ? { error: 'source changed' } : sorting());
  try {
    h.views.restore(state(1));
    await startSort(h.views);
    await flush();
    assert.equal(h.views.sorting('a'), undefined);
    assert.equal(h.views.get('a').status.viewVersion, 1);
    assert.deepEqual(h.errors, ['source changed']);
  } finally { h.views.close(); }
});

test('a lost publishing response is retried and reconciled with its committed result', { timeout: 2000 }, async () => {
  let polls = 0;
  const retried = deferred();
  const h = harness(async url => {
    if (url !== '/api/sort/status') return sorting();
    if (++polls === 1) throw new Error('connection lost after publication');
    retried.resolve();
    return sorted();
  }, 1);
  try {
    h.views.restore(state(1));
    await startSort(h.views);
    await retried.promise;
    await flush();
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.equal(h.views.sorting('a'), undefined);
    assert.deepEqual(h.errors, ['connection lost after publication']);
  } finally { h.views.close(); }
});

test('failed background sorting localizes its error and retains the accepted map on tab restoration', async () => {
  let failed = true;
  const h = harness(async url => !failed ? sorted() : url === '/api/sort/status'
    ? sorting({ state: 'failed', error: 'scratch write failed' }) : sorting(), 60_000,
    message => `translated: ${message}`);
  try {
    h.views.restore(state(1)).descriptor = { query: 'accepted' };
    await startSort(h.views);
    await flush();
    const restored = h.views.restore(state(1));
    assert.equal(restored.status.viewVersion, 1);
    assert.equal(restored.error, 'translated: scratch write failed');
    assert.deepEqual(h.errors, ['translated: scratch write failed']);
    assert.equal(restored.descriptor.query, 'accepted');
    assert.equal(h.views.sorting('a'), undefined);
    failed = false;
    await startSort(h.views);
    assert.equal(h.views.get('a').status.viewVersion, 2);
    assert.equal(h.views.get('a').error, '');
  } finally { h.views.close(); }
});
