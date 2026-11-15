import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { captureBenchmarkEnvironment, closeTestDocuments, waitForOwnedScratchCleanup } from './large-read-perf-helpers.mjs';

test('benchmark environment records read-only power commands and filesystem capacity without conflating Finder space', () => {
  const commands = [], paths = [];
  const result = captureBenchmarkEnvironment((name, args, options) => {
    commands.push({ name, args, options });
    return args[1] === 'batt' ? ' AC Power\n22%; discharging\n' : ' AC Power:\n powermode 1\n';
  }, path => {
    paths.push(path);
    return { bsize: 4096, bavail: 123, bfree: 128, blocks: 1024 };
  });
  assert.deepEqual(commands, ['batt', 'custom'].map(mode => ({ name: 'pmset', args: ['-g', mode],
    options: { encoding: 'utf8', timeout: 5000 } })));
  assert.ok(Number.isFinite(Date.parse(result.observedAt)));
  assert.deepEqual(result.power, { battery: 'AC Power\n22%; discharging', settings: 'AC Power:\n powermode 1' });
  assert.deepEqual(paths, [result.storage.path]);
  assert.deepEqual(result.storage, { path: paths[0],
    measurement: 'statfs blocks; not Finder or important-usage available capacity',
    blockSizeBytes: 4096, availableBytes: 503808, freeBytes: 524288, capacityBytes: 4194304 });
});

test('benchmark environment propagates unavailable or empty observations instead of reporting healthy defaults', () => {
  const failed = () => { throw new Error('observation unavailable'); };
  assert.throws(() => captureBenchmarkEnvironment(failed), /observation unavailable/);
  assert.throws(() => captureBenchmarkEnvironment(() => 'AC Power', failed), /observation unavailable/);
  assert.throws(() => captureBenchmarkEnvironment(() => ' \n'), /power snapshot is empty/);
  assert.throws(() => captureBenchmarkEnvironment(() => 'AC Power', () => ({})), /filesystem snapshot is invalid/);
  const result = captureBenchmarkEnvironment(() => 'AC Power', () => ({ bsize: 4096, bavail: 0, bfree: 0, blocks: 1024 }));
  assert.equal(result.storage.availableBytes, 0);
  assert.match(result.storage.measurement, /not Finder/);
});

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

test('scratch endpoint waits for delayed ownership release without deleting the file itself', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencsv-scratch-drain-'));
  try {
    const path = join(root, 'pending-result');
    await writeFile(path, 'owned test data');
    const release = delay(50).then(async () => { const began = performance.now(); await unlink(path); return began; });
    const result = await waitForOwnedScratchCleanup(root);
    const releaseStartedAt = await release;
    assert.equal(result.empty, true);
    assert.deepEqual(result.observations[0].entries, ['pending-result']);
    assert.deepEqual(result.observations.at(-1).entries, []);
    assert.ok(result.completedTimeMs >= releaseStartedAt);
    const empty = await waitForOwnedScratchCleanup(root);
    assert.equal(empty.observations.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('scratch endpoint rejects missing roots and retains timeout evidence without removing residuals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencsv-scratch-drain-'));
  try {
    const path = join(root, 'pending-result');
    await writeFile(path, 'owned test data');
    await assert.rejects(waitForOwnedScratchCleanup(root, 10), error => {
      assert.match(error.message, /did not drain/);
      assert.ok(error.scratchDrain.observations.length >= 1);
      assert.deepEqual(error.scratchDrain.observations.at(-1).entries, ['pending-result']);
      return true;
    });
    assert.equal(await readFile(path, 'utf8'), 'owned test data');
    await assert.rejects(waitForOwnedScratchCleanup(join(root, 'missing')), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
