import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rmdir, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, snapshot, populatedPixels,
  editCell, command, clickControl } from './helpers.mjs';
import { recordPerformance, closeTestDocuments, captureBenchmarkEnvironment } from './large-read-perf-helpers.mjs';
import { performanceFixtures, performanceRow, sortWorkload } from '../large-workflows/performance-oracle.mjs';
import { readDescriptors, descriptorsWithin } from '../large-workflows/owned-descriptors.mjs';

const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));
const sha256 = async path => {
  const digest = createHash('sha256');
  for await (const block of createReadStream(path)) digest.update(block);
  return digest.digest('hex');
};
const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/cancellation-scratch-'));
    await use({ executable: binary, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
      env: { TMPDIR: scratch }, verifyCleanExit: true });
    expect(await readdir(scratch), 'owned scratch after server shutdown').toEqual([]);
    await rmdir(scratch);
  }, { scope: 'worker' }],
});
test.use({ headless: true, permissions: [], trace: 'off', actionTimeout: 30_000 });
test.beforeEach(async ({ server, serverLaunch }) => {
  await server.restart();
  expect(await readdir(serverLaunch.env.TMPDIR)).toEqual([]);
});

async function status(server, route, query) {
  const response = await fetch(`${server.url}${route}`, query ? { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query) } : {});
  assert.equal(response.status, 200);
  return response.json();
}

async function observeOwned(server, root, source) {
  const observation = await readDescriptors(server.pid);
  return { ...observation, entries: descriptorsWithin(observation.entries, root),
    sourceEntries: descriptorsWithin(observation.entries, source), directories: (await readdir(root)).sort() };
}

// No gated reads, fault injection or artificial delay: these phases must be
// observed while the production worker naturally processes the frozen fixture.
const cases = [
  ['C10', 'sort-scanning'], ['C10', 'sort-ordering'],
  ['X1', 'prepare'], ['XS', 'prepare'], ['X1', 'sort-scanning'], ['X1', 'sort-ordering'],
];
for (const [label, action] of cases) for (let run = 1; run <= 3; run++) {
  test(`${label} path ${action} cancellation run ${run}`, async ({ page, request, server, serverLaunch, browser }, info) => {
    const spec = performanceFixtures.find(item => item.label === label);
    assert.ok(spec);
    const source = resolve(spec.path), before = await stat(source), root = serverLaunch.env.TMPDIR;
    expect(before.size).toBe(spec.bytes);
    const preparing = action === 'prepare', phase = action.slice('sort-'.length);
    const keys = preparing ? null : sortWorkload(spec, 'sort-three-key').keys;
    const report = { acceptance: false, scope: 'Natural path-open cancellation timing only; not full LQP-06/LQ-10/LQP-08 or desktop responsiveness acceptance',
      fixture: spec, action, run, method: 'path', limitMs: 1000,
      timing: 'Node monotonic clock before actual Cancel click through joined API response, UI state and lsof/owned-directory release evidence; includes observation overhead',
      sourceVerification: 'No source pre-hash or pre-scan; frozen source hash checked after timing and close',
      executable: binary, binarySHA256: await sha256(binary),
      buildInfo: execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' }),
      workerPid: process.pid, serverPid: server.pid, scratchRoot: root,
      harnessSHA256: {}, webSHA256: {}, hostEnvironment: {}, cleanupErrors: [] };
    for (const path of ['tests/ui/large-workflows-cancel.spec.mjs', 'tests/ui/helpers.mjs',
      'tests/ui/large-read-perf-helpers.mjs', 'tests/large-workflows/owned-descriptors.mjs',
      'tests/large-workflows/performance-oracle.mjs', 'tests/large-workflows/composition-oracle.mjs',
      'tests/large-workflows/workbook-manifests.json']) report.harnessSHA256[path] = await sha256(path);
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
      report.webSHA256[path] = await sha256(path);
    }
    try {
      report.hostEnvironment.before = captureBenchmarkEnvironment();
      await page.goto('/');
      await page.evaluate(() => document.fonts.ready);
      await page.unrouteAll({ behavior: 'wait' });
      const small = await openFile(page, await fixture(info, 'cancellation-companion.csv', 'id,note\n1,small\n'));
      if (keys) {
        await command(page, 'view.importSavedSets');
        await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
          sorts: [{ name: 'cancellation-three-key', keys, stable: true }] }));
        await page.locator('#applySavedViewImportButton').click();
        await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
        await clickControl(page, '#gridTabButton');
      }
      console.log(`${label}/${action}/${run}: opening`);
      const opened = await openFile(page, source);
      expect(opened.largeRead).toBeTruthy();
      report.opened = { documentId: opened.documentId, largeRead: opened.largeRead };
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(performanceRow(spec, 1));
      await cell(page, 0, 1);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      const readStatus = () => status(server, `/api/index-status?id=${opened.documentId}`);
      let query;
      if (preparing) {
        await expect.poll(async () => {
          report.observedStatus = await readStatus();
          expect(report.observedStatus.state).toBe('indexing');
          return report.observedStatus.availableRows;
        }, { intervals: [10, 25, 50] }).toBeGreaterThan(1000);
      } else {
        const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sort/start');
        await page.locator('.saved-sort-chip button').first().click();
        const response = await starting;
        expect(response.ok()).toBe(true);
        report.sentOptions = response.request().postDataJSON().options;
        expect(report.sentOptions.keys.map(({ column, mode, descending }) => ({ column, mode, descending }))).toEqual(keys);
        query = identity(await response.json());
        expect(query.documentId).toBe(opened.documentId);
        report.queryIdentity = query;
        await expect.poll(async () => {
          report.observedStatus = await status(server, '/api/sort/status', query);
          expect(report.observedStatus.state, 'must cancel a running job, not completed work').toBe('running');
          return report.observedStatus.phase === phase && report.observedStatus.processedRows >= (label === 'C10' ? 2_000_000 : 100_000);
        }, { timeout: 240_000, intervals: [25, 50, 100] }).toBe(true);
      }
      const prefix = preparing ? 'opencsv-strings-' : 'opencsv-native-view-';
      await expect.poll(async () => {
        report.beforeCancel = await observeOwned(server, root, source);
        if (label !== 'C10') return true;
        const roots = report.beforeCancel.directories.filter(name => name.startsWith(prefix)).map(name => join(root, name));
        return report.beforeCancel.entries.some(entry => roots.some(target => descriptorsWithin([entry], target).length));
      }, { timeout: 60_000, intervals: [100, 250] }).toBe(true);
      const targets = report.beforeCancel.directories.filter(name => name.startsWith(prefix));
      expect(targets.length, 'actual owned temporary directories before cancellation').toBeGreaterThan(0);
      report.targetRoots = targets.map(name => join(root, name));
      report.targetDescriptors = report.beforeCancel.entries.filter(entry =>
        report.targetRoots.some(target => descriptorsWithin([entry], target).length));
      if (preparing) {
        expect(report.beforeCancel.sourceEntries.length).toBeGreaterThan(0);
        expect(report.targetDescriptors.length).toBeGreaterThan(0);
      }
      if (label === 'C10') expect(report.targetDescriptors.length, 'real native spill handles').toBeGreaterThan(0);
      report.immediatelyBeforeCancel = preparing ? await readStatus() : await status(server, '/api/sort/status', query);
      expect(report.immediatelyBeforeCancel.state).toBe(preparing ? 'indexing' : 'running');
      if (!preparing) expect(report.immediatelyBeforeCancel.phase).toBe(phase);
      console.log(`${label}/${action}/${run}: cancelling at ${report.immediatelyBeforeCancel.processedRows ?? report.immediatelyBeforeCancel.availableRows} rows`);
      const cancelled = page.waitForResponse(response => new URL(response.url()).pathname === (preparing ? '/api/index-cancel' : '/api/sort/cancel'));
      const began = performance.now();
      await page.locator(preparing ? '#cancelIndexButton' : '#cancelLargeViewButton').click();
      const response = await cancelled;
      expect(response.ok()).toBe(true);
      report.cancelResponse = await response.json();
      report.joinedResponseMs = performance.now() - began;
      expect(report.cancelResponse.state).toBe('cancelled');
      if (!preparing) {
        expect(identity(report.cancelResponse)).toEqual(query);
        expect(report.cancelResponse.phase).toBe(phase);
        await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', '');
      } else await expect.poll(async () => (await snapshot(page)).largeRead.state, { intervals: [10] }).toBe('cancelled');
      report.releaseObservations = [];
      await expect.poll(async () => {
        const indexStatus = await readStatus();
        const observation = await observeOwned(server, root, source);
        observation.indexStatus = indexStatus;
        observation.elapsedMs = performance.now() - began;
        report.releaseObservations.push(observation);
        return !observation.directories.some(name => name.startsWith(prefix)) &&
          !observation.entries.some(entry => report.targetRoots.some(target => descriptorsWithin([entry], target).length)) &&
          observation.sourceEntries.length <= (indexStatus.state === 'indexing' ? 1 : 0) &&
          (!preparing || observation.sourceEntries.length === 0);
      }, { timeout: 10_000, intervals: [10] }).toBe(true);
      report.cancelToReleaseMs = performance.now() - began;
      expect(report.cancelToReleaseMs).toBeLessThan(report.limitMs);
      report.cancellationPassed = true;
      // Cached worksheet rows intentionally survive preparation cancellation.
      // Check that released resources did not invalidate the retained view.
      const retained = await snapshot(page, Array.from({ length: 20 }, (_, index) => index));
      expect(retained.documentId).toBe(opened.documentId);
      expect(retained.largeView.active).toBe(false);
      retained.records.forEach((record, index) => {
        expect(record.source).toBe(index + 1);
        expect(record.values).toEqual(performanceRow(spec, index + 1));
      });
      if (preparing) {
        expect(retained.largeRead.totalRowsFinal).toBe(false);
        expect(retained.largeRead.availableRows).toBeGreaterThan(1000);
        expect(retained.largeRead.availableRows).toBeLessThan(spec.rows);
      }
      report.retainedPrefix = { rows: 20, cells: 20 * spec.columns, allValuesVerified: true, largeRead: retained.largeRead };
      await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
      await editCell(page, 0, 1, 'editable after cancellation');
      report.smallTabEditable = true;
      const closing = page.waitForResponse(response => new URL(response.url()).pathname === '/api/close' &&
        response.request().postDataJSON().documentId === opened.documentId);
      const closeBegan = performance.now();
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
      expect((await closing).ok()).toBe(true);
      await expect.poll(async () => {
        report.afterClose = await observeOwned(server, root, source);
        return !report.afterClose.directories.length && !report.afterClose.entries.length && !report.afterClose.sourceEntries.length;
      }, { timeout: 10_000, intervals: [10] }).toBe(true);
      report.closeToReleaseMs = performance.now() - closeBegan;
      const gone = await request.get(`/api/session?id=${opened.documentId}`);
      try { expect(gone.status()).toBe(400); expect(await gone.json()).toEqual({ error: 'document not found' }); }
      finally { await gone.dispose(); }
    } catch (error) {
      report.failure = { message: error.message, stack: error.stack };
      throw error;
    } finally {
      try { report.closed = await closeTestDocuments(page, request); }
      catch (error) { report.cleanupErrors.push(error.message); }
      try {
        report.afterCleanup = await observeOwned(server, root, source);
        expect(report.afterCleanup.directories).toEqual([]);
        expect(report.afterCleanup.entries).toEqual([]);
        expect(report.afterCleanup.sourceEntries).toEqual([]);
      } catch (error) { report.cleanupErrors.push(error.message); }
      try {
        report.sourceSHA256 = await sha256(source);
        const after = await stat(source);
        report.sourceUnchanged = report.sourceSHA256 === spec.sha256 && after.size === before.size && after.mtimeMs === before.mtimeMs;
        expect(report.sourceUnchanged).toBe(true);
        report.hostEnvironment.after = captureBenchmarkEnvironment();
      } catch (error) { report.cleanupErrors.push(error.message); }
      await recordPerformance(info, `${label}-path-${action}-cancel-${run}`, browser, report);
      expect(report.cleanupErrors).toEqual([]);
    }
  });
}
