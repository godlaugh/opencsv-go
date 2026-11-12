import test from 'node:test';
import assert from 'node:assert/strict';
import { closeTestDocuments } from './large-read-perf-helpers.mjs';

function cleanupFixture(closeStatus, closeBody, sessionStatus = 400, sessionBody = { error: 'document not found' }) {
  const disposed = [];
  const reply = (name, status, body) => ({ ok: () => status >= 200 && status < 300, status: () => status,
    json: async () => body, dispose: async () => { disposed.push(name); } });
  return {
    page: { locator: () => ({ evaluateAll: async () => ['owned-document'] }), goto: async url => assert.equal(url, 'about:blank') },
    request: {
      post: async (url, options) => {
        assert.equal(url, '/api/close');
        assert.deepEqual(options.data, { documentId: 'owned-document', force: true });
        return reply('close', closeStatus, closeBody);
      },
      get: async url => {
        assert.equal(url, '/api/session?id=owned-document');
        return reply('session', sessionStatus, sessionBody);
      },
    },
    disposed,
  };
}

test('performance cleanup verifies both explicit and pagehide-owned session closure', async () => {
  for (const alreadyClosed of [false, true]) {
    const state = cleanupFixture(alreadyClosed ? 400 : 200, alreadyClosed ? { error: 'document not found' } : { closed: true });
    assert.deepEqual(await closeTestDocuments(state.page, state.request), [{ documentId: 'owned-document', alreadyClosed, sessionGone: true }]);
    assert.deepEqual(state.disposed, ['close', 'session']);
  }
});

test('performance cleanup does not hide other close errors or a surviving session', async () => {
  for (const state of [cleanupFixture(400, { error: 'storage failed' }), cleanupFixture(500, { error: 'document not found' }),
    cleanupFixture(200, { closed: true }, 200, { documentId: 'owned-document' })]) {
    await assert.rejects(closeTestDocuments(state.page, state.request));
    assert.ok(state.disposed.includes('close'));
  }
});
