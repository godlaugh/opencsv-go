import assert from 'node:assert/strict';

const sessionRoutes = new Set(['/api/open', '/api/upload-open', '/api/session', '/api/worksheet',
  '/api/index-retry', '/api/index-encoding', '/api/index-workbook-region']);
const progressRoutes = new Set(['/api/index-status', '/api/index-cancel', '/api/view', '/api/view/status', '/api/view/clear']);

export function metadataBudget(path) {
  if (sessionRoutes.has(path) || /^\/api\/sources\/[^/]+\/open$/.test(path)) return 1024 ** 2;
  if (progressRoutes.has(path) || /^\/api\/(search|filter|sort|values)\/(start|status|cancel)$/.test(path)) return 16 * 1024;
  return null;
}

export function inspectMetadata(path, body) {
  const maximumBytes = metadataBudget(path);
  assert.notEqual(maximumBytes, null, `not a metadata route: ${path}`);
  assert.ok(Buffer.isBuffer(body), 'metadata bytes must be measured before JSON parsing');
  assert.ok(body.length <= maximumBytes, `${path}: ${body.length} bytes exceeds ${maximumBytes}`);
  const data = JSON.parse(body.toString('utf8'));
  const forbidden = /^(offsets|matches|rows|sourceRows|rowIds|viewRows|rowMap|rowMapping|view)$/i;
  function visit(value, trail = '') {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const location = trail ? `${trail}.${key}` : key;
      assert.ok(!(forbidden.test(key) && Array.isArray(child)), `row-address array in metadata: ${location}`);
      visit(child, location);
    }
  }
  visit(data);
  return { path, bytes: body.length, maximumBytes };
}

// Observe completed replies without routing requests or retaining their bodies.
export function observeMetadataResponses(page, { drainTimeoutMs = 10000 } = {}) {
  const pending = new Set(), routes = new Map(), errors = [];
  const waiters = new Map();
  let responses = 0, failures = 0;
  const failed = request => waiters.get(request)?.reject(new Error(request.failure()?.errorText || 'metadata request failed'));
  const listener = response => {
    const path = new URL(response.url()).pathname;
    if (metadataBudget(path) === null) return;
    const request = response.request();
    const failure = new Promise((_, reject) => waiters.set(request, { path, reject, response }));
    const read = (async () => {
      const error = await response.finished();
      if (error) throw error;
      assert.equal(response.ok(), true, `${path} returned ${response.status()}`);
      return inspectMetadata(path, await response.body());
    })();
    const task = Promise.race([read, failure]).then(result => {
      const route = routes.get(path) || { path, count: 0, maxBytes: 0, maximumBytes: result.maximumBytes };
      route.count++;
      route.maxBytes = Math.max(route.maxBytes, result.bytes);
      routes.set(path, route);
      responses++;
    }).catch(error => {
      failures++;
      if (errors.length < 10) errors.push({ path, error: String(error) });
    }).finally(() => { pending.delete(task); waiters.delete(request); });
    pending.add(task);
  };
  page.on('response', listener);
  page.on('requestfailed', failed);
  return {
    stop: async () => {
      page.off('response', listener);
      const deadline = setTimeout(() => {
        for (const [request, { path, reject, response }] of waiters) {
          reject(new Error(`metadata drain timed out: ${path}; ${JSON.stringify({ status: response.status?.(),
            headers: response.headers?.(), failure: request.failure?.(), timing: request.timing?.() })}`));
        }
      }, drainTimeoutMs);
      try { await Promise.all(pending); }
      finally { clearTimeout(deadline); page.off('requestfailed', failed); }
      return { responses, failures, errors, routes: [...routes.values()],
        scope: 'all observed successful open/session and query/index metadata replies; excludes bounded row/match pages and file blocks' };
    },
  };
}

// Serialized into the test-served app module; no production API or timer.
export function createCacheLedger() {
  const documents = new Map();
  let observations = 0, failures = 0;
  const errors = [];
  return {
    observe(id, rows, mappings, event, beforeTrim = 0) {
      observations++;
      if (!id) return;
      const entry = documents.get(id) || { documentId: id, draws: 0, trims: 0, maxRows: 0, maxMappings: 0, maxBeforeTrim: 0 };
      if (event === 'draw') entry.draws++;
      if (event === 'trim') entry.trims++;
      entry.maxRows = Math.max(entry.maxRows, rows);
      entry.maxMappings = Math.max(entry.maxMappings, mappings);
      entry.maxBeforeTrim = Math.max(entry.maxBeforeTrim, beforeTrim);
      if (![rows, mappings, beforeTrim].every(value => Number.isSafeInteger(value) && value >= 0) || rows > 4096 || mappings > 4096) {
        failures++;
        if (errors.length < 10) errors.push({ documentId: id, rows, mappings, event });
      }
      documents.set(id, entry);
    },
    snapshot() {
      return JSON.parse(JSON.stringify({ observations, failures, errors, documents: [...documents.values()] }));
    },
  };
}

export const cacheObserverSource = `
(() => {
  const ledger = (${createCacheLedger.toString()})();
  const originalDraw = draw;
  draw = (...args) => {
    const result = originalDraw(...args);
    ledger.observe(documentId, rows.size, rowSource.size, 'draw');
    return result;
  };
  const originalTrim = trimRowCache;
  trimRowCache = (...args) => {
    const before = rows.size;
    const result = originalTrim(...args);
    ledger.observe(documentId, rows.size, rowSource.size, 'trim', before);
    return result;
  };
  globalThis.__alphaCacheResources = () => ledger.snapshot();
  ledger.observe(documentId, rows.size, rowSource.size, 'install');
})();
`;

export function validateCacheLedger(metric, documentIds) {
  assert.ok(metric?.observations > 0, 'cache observer did not run');
  assert.equal(metric.failures, 0, JSON.stringify(metric.errors));
  assert.deepEqual(metric.errors, []);
  for (const id of documentIds) {
    const entry = metric.documents.find(item => item.documentId === id);
    assert.ok(entry?.draws > 0, `no cache observations for document ${id}`);
    assert.ok(entry.maxRows <= 4096 && entry.maxMappings <= 4096, 'clean cache exceeded 4096 entries');
  }
  return metric;
}
