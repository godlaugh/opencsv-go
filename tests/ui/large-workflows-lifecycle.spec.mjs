import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { test as base, expect, binary, fixture, openFile, command, snapshot, populatedPixels, editCell, clickControl, observeApp, waitForObservedApp } from './helpers.mjs';
import { closeTestDocuments } from './large-read-perf-helpers.mjs';
import { lifecycleFixtures, lifecycleRow, lifecycleKeys, lifecycleFilter, lifecycleSources, lifecycleTailColumn, lifecycleNativeEngines } from '../large-workflows/lifecycle-oracle.mjs';
import { readDescriptors, descriptorsWithin } from '../large-workflows/owned-descriptors.mjs';
import { completedNativeStorage, nativeStorageDelta } from '../large-workflows/native-storage-metrics.mjs';
import { readScratchUsage, startScratchSampler } from '../large-workflows/scratch-sampler.mjs';
import { readCompanionFiles } from '../large-workflows/companion-scratch.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const parent = process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT
      ? await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) : resolve('.cache/large-workflows');
    const scratch = await mkdtemp(join(parent, 'workflow-lifecycle-scratch-'));
    try {
      await use({ executable: binary, args: ['serve', '-native-storage-diagnostics'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch, ...(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT ? { SQLITE_TMPDIR: scratch } : {}) }, verifyCleanExit: true });
    } finally {
      expect(await readdir(scratch), 'owned scratch after server shutdown').toEqual([]);
      await rmdir(scratch);
    }
  }, { scope: 'worker' }],
});
test.use({ headless: true, permissions: [], trace: 'off', actionTimeout: 30_000 });
test.beforeEach(async ({ server }) => { await server.restart(); });
const wait = { timeout: 600_000, intervals: [100, 250, 500] };
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));
const sha256 = async path => {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex');
};
async function json(server, route, body) {
  const response = await fetch(server.url + route, body ? { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  assert.equal(response.status, 200);
  return response.json();
}
const metrics = async server => completedNativeStorage(await json(server, '/api/debug/native-storage'));

async function verifyView(page, server, spec, sheet, replacement, sorted) {
  const sources = lifecycleSources(spec, replacement, sorted ? 3 : 0);
  const view = (await snapshot(page)).largeView;
  const digest = createHash('sha256');
  for (let start = 0; start <= sources.length; start += 1024) {
    const window = await json(server, '/api/view/window', { ...identity(view), start: Math.min(start, sources.length), count: 1024 });
    const expected = sources.slice(start, start + 1024);
    assert.deepEqual(window.sourceRows ?? [], expected, `source coordinates at ${start}`);
    assert.deepEqual(window.rows, expected.map(row => lifecycleRow(spec, row, sheet)), `all values at ${start}`);
    assert.equal(window.totalRowsFinal, true);
    digest.update(JSON.stringify([window.sourceRows ?? [], window.rows]));
  }
  // The final partial window is not an EOF proof on its own.
  const eof = await json(server, '/api/view/window', { ...identity(view), start: sources.length, count: 1 });
  assert.deepEqual(eof.rows, []);
  assert.deepEqual(eof.sourceRows ?? [], []);
  return { rows: sources.length, cells: sources.length * spec.columns, allValuesAndCoordinates: true,
    exactEOF: true, sha256: digest.digest('hex'), identity: identity(view) };
}

for (const spec of lifecycleFixtures) for (const [sheet, sheetName] of spec.sheets.entries()) for (const method of ['path', 'chooser']) {
  test(`${spec.name} ${sheetName} ${method}: five query lifecycles and fresh restart`, async ({ page, request, server, serverLaunch }, info) => {
    const source = resolve(spec.path), root = serverLaunch.env.TMPDIR;
    const initialStat = await stat(source);
    const report = { acceptance: false, scope: 'five joined query lifecycles plus fresh restart; sampled disk peaks are lower bounds; not latency/RSS/total high-water or desktop acceptance',
      implementation: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      worktree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(),
      binarySHA256: await sha256(binary), buildInfo: execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' }),
      fixture: spec, sheet, method, root, serverPids: [server.pid], observationBoots: [], cycles: [], networkErrors: [], cleanupErrors: [] };
    report.serverScratchEnvironment = serverLaunch.env;
    report.scratchFilesystemDevice = (await stat(root)).dev;
    if (process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) report.storageEnvelopeParent = await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT);
    report.harnessSHA256 = {};
    for (const path of ['tests/ui/large-workflows-lifecycle.spec.mjs', 'tests/ui/helpers.mjs', 'tests/ui/large-read-perf-helpers.mjs',
      'tests/large-workflows/composition-oracle.mjs', 'tests/large-workflows/lifecycle-oracle.mjs',
      'tests/large-workflows/performance-oracle.mjs', 'tests/large-workflows/workbook-manifests.json', 'tests/large-workflows/owned-descriptors.mjs',
      'tests/large-workflows/native-storage-metrics.mjs', 'tests/large-workflows/scratch-sampler.mjs',
      'tests/large-workflows/companion-scratch.mjs']) report.harnessSHA256[path] = await sha256(path);
    report.webSHA256 = {};
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) report.webSHA256[path] = await sha256(path);
    page.on('requestfailed', request => {
      if (request.failure()?.errorText !== 'net::ERR_ABORTED') report.networkErrors.push({ url: request.url(), error: request.failure()?.errorText });
    });
    let activeSampler, companionPath = null, companionRow;
    const owned = async () => {
      const descriptors = await readDescriptors(server.pid);
      return { ...descriptors, scratchEntries: descriptorsWithin(descriptors.entries, root),
        sourceEntries: descriptorsWithin(descriptors.entries, source), directories: (await readdir(root)).sort() };
    };
    const assertReleased = async () => {
      const result = await owned();
      result.companionFiles = companionPath ? await readCompanionFiles(companionPath) : [];
      expect(result.directories).toEqual(result.companionFiles.map(file => file.name).sort());
      expect(result.scratchEntries.filter(entry => entry.path !== companionPath)).toEqual([]);
      expect(result.sourceEntries).toEqual([]);
      return result;
    };
    const exerciseCompanion = async (id, number) => {
      await page.locator(`.file-tab-row[data-document-id="${id}"] .file-button`).click();
      await editCell(page, 0, 1, `cycle-${number}`);
      await command(page, 'edit.undo');
      await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values).toEqual(companionRow);
      const session = (await json(server, `/api/session?id=${id}`)).session;
      companionPath = session.workingPath;
      expect(dirname(companionPath)).toBe(root);
      expect((await stat(companionPath)).size).toBe(Buffer.byteLength('id,note\n1,small\n'));
      return assertReleased();
    };
    const setupPage = async () => {
      await page.unrouteAll({ behavior: 'wait' });
      await observeApp(page);
      await page.goto('/');
      await page.unrouteAll({ behavior: 'wait' });
      await waitForObservedApp(page);
      report.observationBoots.push({ serverPid: server.pid, requestInterceptionDuringWorkflows: false });
      const small = await openFile(page, await fixture(info, 'lifecycle-companion.csv', 'id,note\n1,small\n'));
      companionRow = (await snapshot(page, [0])).records[0].values;
      expect([['id', 'note'], ['1', 'small']]).toContainEqual(companionRow);
      await exerciseCompanion(small.documentId, 0);
      await command(page, 'view.importSavedSets');
      await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
        sorts: [{ name: 'lifecycle-three-key', keys: lifecycleKeys(spec), stable: true }] }));
      await page.locator('#applySavedViewImportButton').click();
      await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
      await clickControl(page, '#gridTabButton');
      return small.documentId;
    };
    const cycle = async (number, smallId) => {
      console.log(`${spec.name}/${sheetName}/${method}: cycle ${number}`);
      const result = { number, serverPid: server.pid, before: await metrics(server), beforeOwned: await assertReleased() };
      result.companionBaseline = await readScratchUsage(root);
      report.cycles.push(result);
      activeSampler = await startScratchSampler(root);
      let opened;
      if (method === 'path') opened = await openFile(page, source);
      else {
        await page.keyboard.press('ControlOrMeta+o');
        const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(new URL(response.url()).pathname));
        await page.locator('#fileInput').setInputFiles(source);
        const response = await opening;
        expect(response.ok()).toBe(true);
        opened = await response.json();
        expect(opened.sourceId).toBeTruthy();
        await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
      }
      expect(opened.largeRead).toBeTruthy();
      result.documentId = opened.documentId;
      if (sheet) await page.locator('#workbookSheetSelect').selectOption({ label: sheetName });
      await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values, wait).toEqual(lifecycleRow(spec, 1, sheet));
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      const applyFilter = async replacement => {
        const version = (await snapshot(page)).largeView.viewVersion;
        await page.keyboard.press('ControlOrMeta+f');
        await page.locator('#commandInput').fill(lifecycleFilter(spec, replacement));
        await page.locator('#filterButton').click();
        await expect.poll(async () => {
          const view = (await snapshot(page)).largeView;
          if (view.state === 'failed') throw new Error(JSON.stringify(view));
          return view.viewVersion > version && view.state === 'ready' && view.totalFinal && view.rows === spec.rows / 100;
        }, wait).toBe(true);
      };
      await applyFilter(false);
      result.filtered = await verifyView(page, server, spec, sheet, false, false);
      console.log(`${spec.name}/${sheetName}/${method}/${number}: complete filter oracle`);
      const version = (await snapshot(page)).largeView.viewVersion;
      await page.locator('.saved-sort-chip').filter({ hasText: 'lifecycle-three-key' }).first().locator('button').first().click();
      await expect.poll(async () => {
        const view = (await snapshot(page)).largeView;
        if (view.state === 'failed') throw new Error(JSON.stringify(view));
        return view.viewVersion > version && view.state === 'ready' && view.sortKeys.length === 3;
      }, wait).toBe(true);
      result.sorted = await verifyView(page, server, spec, sheet, false, true);
      console.log(`${spec.name}/${sheetName}/${method}/${number}: complete sort oracle`);
      const sources = lifecycleSources(spec, false, 3), last = sources.length - 1;
      const expected = lifecycleRow(spec, sources[last], sheet), column = lifecycleTailColumn(spec);
      await page.keyboard.press('ControlOrMeta+f');
      await page.locator('#findScopeSelect').selectOption('view');
      if (await page.locator('#findWholeButton').getAttribute('aria-pressed') !== 'true') await page.locator('#findWholeButton').click();
      await page.locator('#commandInput').fill(expected[column]);
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready', wait);
      await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
      await expect.poll(async () => (await snapshot(page)).selected.row, wait).toBe(last);
      await expect.poll(async () => (await snapshot(page, [last])).records[0]?.values, wait).toEqual(expected);
      expect((await snapshot(page, [last])).records[0].source).toBe(sources[last]);
      result.tail = { viewRow: last, sourceRow: sources[last], column, allValues: true };
      if (number === 5 || number === 6) await page.screenshot({ path: info.outputPath(`tail-cycle-${number}.png`) });
      await applyFilter(true);
      result.replaced = await verifyView(page, server, spec, sheet, true, true);
      result.activeOwned = await owned();
      expect(result.activeOwned.directories.length).toBeGreaterThan(0);
      expect(result.activeOwned.scratchEntries.length).toBeGreaterThan(0);
      result.afterQueries = await metrics(server);
      result.native = nativeStorageDelta(result.before, result.afterQueries);
      expect(result.native.engines).toBe(lifecycleNativeEngines(spec));
      await command(page, 'view.clear');
      await expect.poll(async () => (await snapshot(page)).largeView.active, wait).toBe(false);
      await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values, wait).toEqual(lifecycleRow(spec, 1, sheet));
      const closeResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/close');
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
      expect((await closeResponse).ok()).toBe(true);
      result.closedOwned = await assertReleased();
      result.closedMetrics = await metrics(server);
      expect(result.closedMetrics).toEqual(result.afterQueries);
      const stale = await fetch(server.url + '/api/view/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result.replaced.identity) });
      expect(stale.status).toBe(400);
      result.closedIdentityError = await stale.json();
      result.scratch = await activeSampler.stop();
      activeSampler = null;
      expect(result.scratch.valid).toBe(true);
      for (const key of ['files', 'logicalBytes', 'allocatedBytes', 'spillBytes']) {
        expect(result.scratch.afterClose[key], `only the active editable companion remains: ${key}`).toBe(result.companionBaseline[key]);
      }
      result.companionAfterEditUndo = await exerciseCompanion(smallId, number);
      result.memory = await json(server, '/api/debug/memory');
      result.sourceSHA256 = await sha256(source);
      expect(result.sourceSHA256).toBe(spec.sha256);
      expect((await stat(source)).mtimeMs).toBe(initialStat.mtimeMs);
      result.complete = true;
      console.log(`${spec.name}/${sheetName}/${method}/${number}: closed, handles released, source unchanged`);
    };
    try {
      expect(initialStat.size).toBe(spec.bytes);
      report.initialMetrics = await metrics(server);
      expect(report.initialMetrics.enginesOpened).toBe(0);
      let small = await setupPage();
      for (let number = 1; number <= 5; number++) await cycle(number, small);
      expect(new Set(report.cycles.map(cycle => cycle.serverPid)).size).toBe(1);
      await closeTestDocuments(page, request);
      companionPath = null;
      await server.restart();
      report.serverPids.push(server.pid);
      expect(report.serverPids[1]).not.toBe(report.serverPids[0]);
      report.restartOwned = await assertReleased();
      report.restartMetrics = await metrics(server);
      expect(report.restartMetrics.enginesOpened).toBe(0);
      small = await setupPage();
      await cycle(6, small);
      expect(report.networkErrors).toEqual([]);
      report.complete = true;
    } catch (error) {
      report.error = error.message;
      throw error;
    } finally {
      try { await closeTestDocuments(page, request); } catch (error) { report.cleanupErrors.push(error.message); }
      companionPath = null;
      if (activeSampler) report.interruptedScratch = await activeSampler.stop();
      try { report.finalOwned = await assertReleased(); } catch (error) { report.cleanupErrors.push(error.message); }
      await mkdir(info.outputDir, { recursive: true });
      await writeFile(info.outputPath('workflow-lifecycle.json'), JSON.stringify(report, null, 2));
      await info.attach('workflow-lifecycle', { path: info.outputPath('workflow-lifecycle.json'), contentType: 'application/json' });
      if (!report.error) expect(report.cleanupErrors).toEqual([]);
    }
  });
}
