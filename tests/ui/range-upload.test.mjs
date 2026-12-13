import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRangeUpload } from '../../web/src/range-upload.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const file = { name: 'large.csv', size: 12 << 20, slice: (start, end) => ({ start, end }) };
const pending = (requests = []) => Response.json({ source: { id: 'owned', size: file.size }, requests });
const block = index => ({ block: index, offset: index * (4 << 20), length: 4 << 20 });

function server(t, request) {
  const calls = [], errors = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, ...init });
    if (url === '/api/sources') return Response.json({ id: 'owned' });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return request(url, init);
  });
  return { calls, errors, start: () => createRangeUpload(file, error => errors.push(error)) };
}

const untilAborted = signal => new Promise((_, reject) => {
  signal.throwIfAborted();
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('pausing joins a long poll without deleting the source and resumes only once', async t => {
  const entered = deferred();
  const fake = server(t, (_url, { signal }) => {
    entered.resolve();
    return untilAborted(signal);
  });
  const transfer = await fake.start();
  await entered.promise;
  const oldSignal = transfer.signal;
  const resume = await transfer.pause();
  assert.equal(oldSignal.aborted, true);
  assert.equal(fake.calls.length, 2);
  const resumeAgain = await transfer.pause();
  resume(); resume();
  assert.equal(fake.calls.length, 2);
  resumeAgain(); resumeAgain();
  assert.equal(fake.calls.length, 3);
  assert.notEqual(transfer.signal, oldSignal);
  assert.equal(transfer.signal.aborted, false);
  await Promise.all([transfer.close(), transfer.close()]);
  assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
  assert.equal(transfer.failure, null);
  assert.deepEqual(fake.errors, []);
});

test('pause joins every in-flight block and leaves outstanding demand retryable', async t => {
  const entered = deferred(), joined = deferred(), finish = deferred();
  let uploads = 0;
  const fake = server(t, async (url, { signal }) => {
    if (url.endsWith('/requests')) return pending([block(0), block(1)]);
    if (++uploads === 2) entered.resolve();
    try { await untilAborted(signal); } finally {
      joined.resolve();
      await finish.promise;
    }
  });
  const transfer = await fake.start();
  await entered.promise;
  let paused = false;
  const pausing = transfer.pause().then(resume => { paused = true; return resume; });
  await joined.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(paused, false);
  assert.equal(fake.calls.some(call => call.method === 'DELETE'), false);
  finish.resolve();
  const resume = await pausing;
  assert.equal(paused, true);
  await transfer.close();
  resume();
  assert.equal(uploads, 2);
  assert.equal(transfer.failure, null);
  assert.deepEqual(fake.errors, []);
});

test('late poll delivery after pause cannot start a block or report a false failure', async t => {
  for (const response of [pending([block(0)]), Response.json({ error: 'gone' }, { status: 404 })]) {
    const held = deferred();
    const fake = server(t, () => held.promise);
    const transfer = await fake.start();
    const pausing = transfer.pause();
    held.resolve(response);
    const resume = await pausing;
    await transfer.close();
    resume();
    assert.equal(fake.calls.some(call => call.method === 'PUT'), false);
    assert.deepEqual(fake.errors, []);
    assert.equal(transfer.failure, null);
    t.mock.restoreAll();
  }
});

test('failed uploads abort and join siblings before reporting their original error', async t => {
  const entered = deferred(), fail = deferred();
  let siblingJoined = false;
  const fake = server(t, async (url, { signal }) => {
    if (url.endsWith('/requests')) return pending([block(0), block(1)]);
    if (url.endsWith('/blocks/0')) {
      await fail.promise;
      return Response.json({ error: 'disk full' }, { status: 400 });
    }
    entered.resolve();
    try { await untilAborted(signal); } finally { siblingJoined = true; }
  });
  const transfer = await fake.start();
  await entered.promise;
  fail.resolve();
  await transfer.done;
  assert.equal(siblingJoined, true);
  assert.match(transfer.failure.message, /disk full/);
  assert.deepEqual(fake.errors, [transfer.failure]);
  await transfer.close();
  assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
});

test('source identity failures still surface, while sealed sources do not restart', async t => {
  for (const mismatch of [true, false]) {
    const fake = server(t, () => Response.json({ source: {
      id: mismatch ? 'other' : 'owned', size: file.size, sealed: true,
    } }));
    const transfer = await fake.start();
    await transfer.done;
    const resume = await transfer.pause();
    resume();
    assert.equal(fake.calls.filter(call => call.url.endsWith('/requests')).length, 1);
    if (mismatch) assert.match(transfer.failure.message, /identity changed/);
    else assert.equal(transfer.failure, null);
    await transfer.close();
    assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
    assert.equal(fake.errors.length, Number(mismatch));
    t.mock.restoreAll();
  }
});

test('source creation preserves structured storage errors', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/sources');
    return Response.json({ error: 'disk full', code: 'cache-storage' }, { status: 400 });
  });
  await assert.rejects(() => createRangeUpload(file), error => error.message === 'disk full' && error.code === 'cache-storage');
});

test('a cache write failure retains staged source bytes until explicit document close', async t => {
  const fake = server(t, url => url.endsWith('/requests') ? pending([block(1)])
    : Response.json({ error: 'disk full', code: 'cache-storage' }, { status: 400 }));
  const transfer = await fake.start();
  await transfer.done;
  try {
    assert.equal(transfer.failure.code, 'cache-storage');
    assert.equal(fake.calls.some(call => call.method === 'DELETE'), false);
    const before = fake.calls.length;
    const resume = await transfer.pause();
    resume();
    assert.equal(fake.calls.length, before, 'a failed transfer needs explicit retry, not an automatic loop');
  } finally { await transfer.close(); }
  assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
});

test('poll and block failures preserve storage classification through joined cleanup', async t => {
  for (const phase of ['poll', 'block']) {
    const fake = server(t, url => url.endsWith('/requests') && phase === 'block'
      ? pending([block(0)]) : Response.json({ error: 'permission denied', code: 'cache-storage' }, { status: 400 }));
    const transfer = await fake.start();
    await transfer.done;
    assert.equal(transfer.failure.code, 'cache-storage');
    assert.equal(transfer.failure.message, 'permission denied');
    assert.deepEqual(fake.errors, [transfer.failure]);
    await transfer.close();
    assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
    t.mock.restoreAll();
  }
});

test('explicit cache retry preserves identity, joins demand and restarts missing uploads once', async t => {
  let failed = true, retried = 0, requests = 0;
  const restarted = deferred();
  const fake = server(t, async (url, { signal }) => {
    if (url.endsWith('/retry')) {
      retried++; failed = false;
      return Response.json({ id: 'owned', size: file.size, sealed: false });
    }
    if (url.endsWith('/requests')) {
      if (++requests <= 2) return pending([block(1)]);
      restarted.resolve(); return untilAborted(signal);
    }
    return failed ? Response.json({ error: 'disk full', code: 'cache-storage' }, { status: 400 }) : Response.json({});
  });
  const transfer = await fake.start();
  await transfer.done;
  await Promise.all([transfer.retry(), transfer.retry()]);
  await restarted.promise;
  assert.equal(retried, 1); assert.equal(transfer.failure, null);
  assert.equal(fake.calls.filter(call => call.url === '/api/sources').length, 1);
  assert.equal(fake.calls.filter(call => call.method === 'PUT').length, 2);
  assert.equal(fake.calls.some(call => call.method === 'DELETE'), false);
  await transfer.close();
  assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
});

for (const action of ['pause', 'close']) test(`${action} aborts and joins an in-flight source retry without restarting it`, async t => {
  const entered = deferred(), joined = deferred(), finish = deferred();
  const fake = server(t, async (url, { signal }) => {
    if (!url.endsWith('/retry')) return Response.json({ error: 'disk full', code: 'cache-storage' }, { status: 400 });
    entered.resolve();
    try { await untilAborted(signal); }
    finally { joined.resolve(); await finish.promise; }
  });
  const transfer = await fake.start();
  await transfer.done;
  const retry = transfer.retry();
  const rejected = assert.rejects(retry, { name: 'AbortError' });
  await entered.promise;
  let complete = false;
  const stopping = transfer[action]().then(resume => { complete = true; return resume; });
  await joined.promise;
  await new Promise(done => setImmediate(done));
  assert.equal(complete, false);
  finish.resolve();
  const resume = await stopping;
  await rejected;
  resume?.();
  assert.equal(fake.calls.filter(call => call.url.endsWith('/requests')).length, 1);
  assert.equal(transfer.failure.code, 'cache-storage');
  await transfer.close();
  assert.equal(fake.calls.filter(call => call.method === 'DELETE').length, 1);
});

test('rejected or mismatched source retry stays stopped and can be retried explicitly', async t => {
  for (const mismatch of [false, true]) {
    let attempts = 0;
    const fake = server(t, url => {
      if (!url.endsWith('/retry')) return Response.json({ error: 'disk full', code: 'cache-storage' }, { status: 400 });
      if (++attempts === 1) return mismatch ? Response.json({ id: 'other', size: file.size, sealed: true })
        : Response.json({ error: 'still unavailable', code: 'cache-storage' }, { status: 400 });
      return Response.json({ id: 'owned', size: file.size, sealed: true });
    });
    const transfer = await fake.start();
    await transfer.done;
    await assert.rejects(transfer.retry(), mismatch ? /identity changed/ : /still unavailable/);
    const resume = await transfer.pause(); resume();
    assert.equal(fake.calls.filter(call => call.url.endsWith('/requests')).length, 1);
    await transfer.retry();
    assert.equal(attempts, 2); assert.equal(transfer.failure, null);
    await transfer.close();
    await assert.rejects(transfer.retry(), { name: 'AbortError' });
    assert.equal(attempts, 2);
    t.mock.restoreAll();
  }
});

function cacheServer(t, version = 'content-v2') {
  let size;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/sources') {
      size = JSON.parse(init.body).size;
      return Response.json({ id: 'owned' }, { headers: { 'X-OpenCSV-Cache': version } });
    }
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ source: { id: 'owned', size, sealed: true } });
  });
}

test('content-v2 hashes ordered raw block digests including a partial tail', async t => {
  cacheServer(t);
  const data = Buffer.alloc(file.size - 1);
  const block = 4 << 20;
  const hash = createHash('sha256');
  for (let i = 0; i < data.length; i += block) {
    data[i] = i / block;
    hash.update(createHash('sha256').update(data.subarray(i, i + block)).digest());
  }
  const upload = await createRangeUpload(new File([data], file.name, { lastModified: 1234 }));
  assert.deepEqual(upload.openHeaders, {
    'X-OpenCSV-Content-V2': hash.digest('hex'),
    'X-OpenCSV-Modified': '1234',
  });
  await upload.close();
});

test('legacy cache negotiation never starts a file scan', async t => {
  cacheServer(t, 'sample-v1');
  const slice = t.mock.fn(file.slice);
  const upload = await createRangeUpload({ ...file, lastModified: 1234, slice });
  assert.deepEqual(upload.openHeaders, {});
  assert.equal(slice.mock.callCount(), 0);
  await upload.close();
});

test('a short read cannot supply a cache key', async t => {
  cacheServer(t);
  const upload = await createRangeUpload({ ...file, lastModified: 1234, slice: () => new Blob(['short']) });
  assert.deepEqual(upload.openHeaders, {});
  await upload.close();
});

test('a stalled scan opens uncached and stops reading after timeout', async t => {
  cacheServer(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = deferred(), read = deferred();
  const slice = t.mock.fn(() => ({ arrayBuffer() { started.resolve(); return read.promise; } }));
  const opening = createRangeUpload({ ...file, lastModified: 1234, slice });
  await started.promise;
  t.mock.timers.tick(2000);
  const upload = await opening;
  assert.deepEqual(upload.openHeaders, {});
  read.resolve(new ArrayBuffer(4 << 20));
  await upload.close();
  assert.equal(slice.mock.callCount(), 1);
});
