import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { cacheObserverSource, createCacheLedger, inspectMetadata, metadataBudget, observeMetadataResponses, validateCacheLedger } from './query-resource-observer.mjs';

const bytes = value => Buffer.from(JSON.stringify(value));

test('resource route budgets distinguish session metadata, progress and bounded data pages', () => {
  for (const path of ['/api/open', '/api/session', '/api/sources/owned/open', '/api/worksheet', '/api/index-retry']) {
    assert.equal(metadataBudget(path), 1024 ** 2);
  }
  for (const path of ['/api/index-status', '/api/view', '/api/search/start', '/api/search/status', '/api/filter/cancel', '/api/sort/status', '/api/values/start']) {
    assert.equal(metadataBudget(path), 16384);
  }
  for (const path of ['/api/window', '/api/view/window', '/api/search/page', '/api/values/page', '/api/sources/a/blocks/0', '/api/sort/status/extra']) {
    assert.equal(metadataBudget(path), null);
  }
});

test('metadata checks actual UTF-8 bytes and recursively rejects row-address arrays, including empty ones', () => {
  const valid = { document: { preview: [['1', 'value']], rowIndex: { rows: 50000000 }, metadata: { columns: [{ name: 'id' }] } },
    largeView: { rows: 50000000, sortKeys: [{ column: 0 }] }, largeFind: { matches: 10000000 } };
  assert.equal(inspectMetadata('/api/open', bytes(valid)).bytes, bytes(valid).length);
  for (const key of ['offsets', 'matches', 'rows', 'sourceRows', 'rowIds', 'viewRows', 'rowMap', 'rowMapping', 'view']) {
    assert.throws(() => inspectMetadata('/api/sort/status', bytes({ result: { nested: [{ [key]: [] }] } })), /row-address array/);
  }
  assert.throws(() => inspectMetadata('/api/search/status', bytes({ query: '\u4e2d'.repeat(6000) })), /exceeds/);
  assert.throws(() => inspectMetadata('/api/open', bytes({ extra: 'x'.repeat(1024 ** 2) })), /exceeds/);
  assert.throws(() => inspectMetadata('/api/open', Buffer.from('{')), SyntaxError);
  assert.throws(() => inspectMetadata('/api/search/page', bytes({})), /not a metadata route/);
});

test('metadata observer drains in-flight replies and retains failures without keeping payloads', async () => {
  const page = new EventEmitter();
  const observer = observeMetadataResponses(page);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const response = (path, body, finished = Promise.resolve(null), status = 200) => ({
    request: () => ({}),
    url: () => `http://127.0.0.1${path}`, finished: () => finished,
    ok: () => status === 200, status: () => status, body: async () => body,
  });
  page.emit('response', response('/api/open', bytes({ document: { preview: [['large-value']] } }), pending));
  page.emit('response', response('/api/search/status', bytes({ matches: [1] })));
  page.emit('response', response('/api/filter/start', bytes({ error: 'failed' }), Promise.resolve(null), 400));
  page.emit('response', response('/api/view/window', Buffer.alloc(2 * 1024 ** 2)));
  const stopped = observer.stop();
  release(null);
  const result = await stopped;
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(result.responses, 1);
  assert.equal(result.failures, 2);
  assert.equal(result.routes.length, 1);
  assert.ok(!JSON.stringify(result).includes('large-value'));
});

test('cancelled metadata requests settle without waiting forever for Response.finished', async () => {
  const page = new EventEmitter(), observer = observeMetadataResponses(page);
  const request = { failure: () => ({ errorText: 'net::ERR_ABORTED' }) };
  page.emit('response', { url: () => 'http://127.0.0.1/api/index-status', request: () => request,
    finished: () => new Promise(() => {}), body: () => assert.fail('cancelled response body must not be read') });
  page.emit('requestfailed', request);
  const result = await observer.stop();
  assert.equal(result.responses, 0);
  assert.equal(result.failures, 1);
  assert.match(result.errors[0].error, /ERR_ABORTED/);
  assert.equal(page.listenerCount('requestfailed'), 0);
});

test('metadata drain has a deadline and reports unread responses rather than dropping them', async () => {
  const page = new EventEmitter(), observer = observeMetadataResponses(page, { drainTimeoutMs: 5 });
  const request = {};
  page.emit('response', { url: () => 'http://127.0.0.1/api/session', request: () => request,
    finished: () => new Promise(() => {}) });
  const result = await observer.stop();
  assert.equal(result.responses, 0);
  assert.equal(result.failures, 1);
  assert.match(result.errors[0].error, /drain timed out/);
  assert.equal(page.listenerCount('requestfailed'), 0);
});

test('cache ledger separates transient pre-trim rows from clean cache and retains all violations', () => {
  const ledger = createCacheLedger();
  ledger.observe('large', 4096, 4096, 'trim', 4256);
  ledger.observe('large', 4096, 4096, 'draw');
  ledger.observe('small', 1, 1, 'draw');
  const metric = validateCacheLedger(ledger.snapshot(), ['large', 'small']);
  assert.equal(metric.documents[0].maxBeforeTrim, 4256);
  metric.documents[0].maxRows = 0;
  assert.equal(ledger.snapshot().documents[0].maxRows, 4096);
  for (let index = 0; index < 20; index++) ledger.observe('large', 4097, 4097, 'draw');
  assert.equal(ledger.snapshot().failures, 20);
  assert.equal(ledger.snapshot().errors.length, 10);
  assert.throws(() => validateCacheLedger(ledger.snapshot(), ['large']));
  assert.throws(() => validateCacheLedger(createCacheLedger().snapshot(), ['missing']));
});

test('in-module observer follows replacement maps and does not change draw/trim results', () => {
  const context = { Map };
  runInNewContext(`let documentId = 'large', rows = new Map(), rowSource = new Map();
    function draw() { return 'painted'; }
    function trimRowCache() { while (rows.size > 4096) { const key = rows.keys().next().value; rows.delete(key); rowSource.delete(key); } return 'trimmed'; }
    ${cacheObserverSource}
    for (let index = 0; index < 4256; index++) { rows.set(index, ['value']); rowSource.set(index, index); }
    globalThis.trimmed = trimRowCache(); globalThis.painted = draw();
    documentId = 'small'; rows = new Map([[0, ['small']]]); rowSource = new Map([[0, 0]]); draw();`, context);
  assert.equal(context.trimmed, 'trimmed');
  assert.equal(context.painted, 'painted');
  const result = JSON.parse(JSON.stringify(context.__alphaCacheResources()));
  validateCacheLedger(result, ['large', 'small']);
  assert.equal(result.documents[0].maxRows, 4096);
  assert.equal(result.documents[1].maxRows, 1);
});
