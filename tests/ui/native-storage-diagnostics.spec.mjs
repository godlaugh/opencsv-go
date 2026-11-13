import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { test as base, expect, binary, openFile, cell, command, snapshot, populatedPixels } from './helpers.mjs';
import { completedNativeStorage, nativeStorageDelta } from '../large-workflows/native-storage-metrics.mjs';
import { nativeStorageManifests, nativeStorageRow } from '../large-workflows/native-storage-oracle.mjs';
import { readDescriptors, descriptorsWithin } from '../large-workflows/owned-descriptors.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const parent = process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT
      ? await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) : resolve('.cache/large-workflows');
    const scratch = await mkdtemp(join(parent, 'native-metrics-scratch-'));
    try {
      await use({ executable: binary, args: ['serve', '-native-storage-diagnostics'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch, ...(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT ? { SQLITE_TMPDIR: scratch } : {}) }, verifyCleanExit: true });
    } finally {
      expect(await readdir(scratch), 'owned native diagnostics scratch after shutdown').toEqual([]);
      await rmdir(scratch);
    }
  }, { scope: 'worker' }],
});
test.use({ headless: true, permissions: [], trace: 'off' });
test.beforeEach(async ({ server }) => { await server.restart(); });
const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));
const total = 20000;
const row = nativeStorageRow;
const digest = async path => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};
const selectionGeometry = async page => page.evaluate(state => {
  const grid = document.querySelector('#grid');
  const frame = document.querySelector('.grid-frame').getBoundingClientRect();
  const top = state.headerHeight + state.selected.row * state.rowHeight - state.scrollY;
  const bottom = top + state.rowHeight;
  const layoutCurrent = grid.clientWidth === Math.round(frame.width) && grid.clientHeight === Math.round(frame.height);
  return { top, bottom, canvasWidth: grid.clientWidth, canvasHeight: grid.clientHeight,
    frameWidth: frame.width, frameHeight: frame.height, viewportWidth: innerWidth, viewportHeight: innerHeight, layoutCurrent,
    fullyVisible: layoutCurrent && top >= state.headerHeight && bottom <= Math.min(grid.clientHeight, frame.height) };
}, await snapshot(page));

for (const format of ['csv', 'xlsx']) {
  test(`${format} production native diagnostics survive recovery, mapped search, close and restart`, async ({ page, request, server, serverLaunch }, info) => {
    const report = { acceptance: false, scope: 'native component integration, not total storage or latency acceptance', format,
      baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      trackedChanges: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }), binarySHA256: await digest(binary),
      serverPid: server.pid, workerPid: process.pid, scratch: serverLaunch.env.TMPDIR, metrics: {}, networkErrors: [] };
    page.on('requestfailed', request => {
      if (request.failure()?.errorText !== 'net::ERR_ABORTED') report.networkErrors.push({ url: request.url(), error: request.failure()?.errorText });
    });
    page.on('console', message => {
      if (message.type() === 'error') report.networkErrors.push({ error: message.text(), location: message.location() });
    });
    report.buildInfo = execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' });
    report.serverScratchEnvironment = serverLaunch.env;
    report.scratchFilesystemDevice = (await stat(report.scratch)).dev;
    if (process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) report.storageEnvelopeParent = await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT);
    report.harnessSHA256 = {};
    for (const path of ['tests/ui/native-storage-diagnostics.spec.mjs', 'tests/ui/helpers.mjs',
      'tests/large-workflows/native-storage-fixture.go', 'tests/large-workflows/native-storage-oracle.mjs',
      'tests/large-workflows/native-storage-manifests.json', 'tests/large-workflows/native-storage-metrics.mjs',
      'tests/large-workflows/owned-descriptors.mjs']) report.harnessSHA256[path] = await digest(path);
    report.webSHA256 = {};
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) report.webSHA256[path] = await digest(path);
    const metric = async name => {
      const response = await request.get('/api/debug/native-storage');
      expect(response.ok()).toBe(true);
      expect(response.headers()['cache-control']).toBe('no-store');
      const data = await response.body();
      expect(data.length).toBeLessThanOrEqual(4096);
      const value = completedNativeStorage(JSON.parse(data));
      report.metrics[name] = value;
      await response.dispose();
      return value;
    };
    await mkdir(info.outputDir, { recursive: true });
    const path = process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT
      ? resolve(nativeStorageManifests[format].path) : info.outputPath(`native-metrics.${format}`);
    if (!process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) {
      execFileSync('go', ['run', './tests/large-workflows', '-generate-native-storage-ui', path], {
        env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
      });
    }
    report.sourcePath = path;
    const sourceBefore = await stat(path);
    report.sourceSHA256 = await digest(path);
    report.sourceBytes = sourceBefore.size;
    if (process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) {
      report.fixture = nativeStorageManifests[format];
      expect(report.sourceBytes).toBe(report.fixture.bytes);
      expect(report.sourceSHA256).toBe(report.fixture.sha256);
    }
    const owned = async () => {
      const observation = await readDescriptors(server.pid);
      return { ...observation, scratchEntries: descriptorsWithin(observation.entries, report.scratch),
        sourceEntries: descriptorsWithin(observation.entries, path), directories: (await readdir(report.scratch)).sort() };
    };
    const released = async () => {
      const observation = await owned();
      expect(observation.scratchEntries).toEqual([]);
      expect(observation.sourceEntries).toEqual([]);
      expect(observation.directories).toEqual([]);
      return observation;
    };
    try {
      console.log(`native-recovery/${format}: start`);
      report.initialOwned = await released();
      const baseline = await metric('baseline');
      expect(baseline.enginesOpened).toBe(0);
      const memory = await request.get('/api/debug/memory');
      expect(memory.ok()).toBe(true);
      report.runtimeBefore = await memory.json();
      await memory.dispose();
      await page.goto('/');
      let opened;
      if (format === 'csv') opened = await openFile(page, path);
      else {
        const response = page.waitForResponse(value => value.url().endsWith('/api/upload-open'));
        await page.keyboard.press('ControlOrMeta+o');
        await page.locator('#fileInput').setInputFiles(path);
        const opening = await response;
        expect(opening.ok()).toBe(true);
        opened = await opening.json();
        expect(opened.sourceKind).toBe('upload');
      }
      await expect.poll(async () => (await snapshot(page)).largeRead?.state, { timeout: 60_000 }).toBe('ready');
      expect((await snapshot(page)).sourceRowCount).toBe(total);
      await cell(page, 0, 2);
      const response = page.waitForResponse(async value => value.url().endsWith('/api/sort/status') &&
        value.ok() && (await value.json()).state === 'ready', { timeout: 60_000 });
      await command(page, 'column.sortAscending');
      report.sort = await (await response).json();
      expect(report.sort.recoveryEngine).toBe('sqlite');
      await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
      const view = (await snapshot(page)).largeView;
      const values = createHash('sha256');
      for (let start = 0; start <= total; start += 160) {
        const response = await request.post('/api/view/window', { data: { ...identity(view), start, count: 160 } });
        expect(response.ok()).toBe(true);
        const window = await response.json();
        const sources = Array.from({ length: Math.min(160, total - start) }, (_, index) => start + index + 1);
        assert.deepEqual(window.sourceRows ?? [], sources);
        assert.deepEqual(window.rows, sources.map(row));
        expect(window.totalRowsFinal).toBe(true);
        values.update(JSON.stringify(window.rows));
        await response.dispose();
      }
      report.oracle = { rows: total, cells: total * 3, everyValueAndSourceRow: true, exactEOF: true, valuesSHA256: values.digest('hex') };
      expect(report.oracle.valuesSHA256).toBe(nativeStorageManifests[format].valuesSHA256);
      const sorted = await metric('sorted');
      expect(sorted.enginesClosed).toBe(2);
      expect(sorted.maxEnginePeakSpillBytes).toBeGreaterThan(0);
      await command(page, 'column.sortAscending');
      expect(await metric('reused')).toEqual(sorted);
      await page.keyboard.press('ControlOrMeta+f');
      await page.locator('#findScopeSelect').selectOption('view');
      await page.locator('#commandInput').fill('key-020000');
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
      await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: total - 1, col: 2 });
      const searched = await metric('searched');
      expect(searched.enginesClosed).toBe(3);
      report.nativeComponent = nativeStorageDelta(baseline, searched);
      await expect(page.locator('#findSourceValue mark')).toHaveText('key-020000');
      await expect.poll(async () => {
        report.tailSelectionGeometry = await selectionGeometry(page);
        return report.tailSelectionGeometry.fullyVisible;
      }, { message: 'tail selection after long-cell preview' }).toBe(true);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath('tail-result.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('#findSourceValue mark')).toHaveText('key-020000');
      await expect.poll(async () => {
        report.narrowTailSelectionGeometry = await selectionGeometry(page);
        return report.narrowTailSelectionGeometry.fullyVisible;
      }, { message: 'narrow tail selection after long-cell preview' }).toBe(true);
      expect((await snapshot(page)).selected).toEqual({ row: total - 1, col: 2 });
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath('tail-result-narrow.png') });
      await command(page, 'view.clear');
      await expect.poll(async () => (await snapshot(page)).largeView.active).toBe(false);
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
      await expect.poll(() => readdir(serverLaunch.env.TMPDIR)).toEqual([]);
      expect(await metric('closed')).toEqual(searched);
      report.closedOwned = await released();
      expect(await digest(path)).toBe(report.sourceSHA256);
      const sourceAfter = await stat(path);
      report.sourceUnchanged = sourceAfter.size === sourceBefore.size && sourceAfter.mtimeMs === sourceBefore.mtimeMs;
      expect(report.sourceUnchanged).toBe(true);
      await server.restart();
      report.restartedServerPid = server.pid;
      console.log(`native-recovery/${format}: restart`);
      expect(report.restartedServerPid).not.toBe(report.serverPid);
      expect((await metric('restarted')).enginesOpened).toBe(0);
      report.restartedOwned = await released();
      expect(report.networkErrors).toEqual([]);
      report.completed = true;
    } catch (error) {
      report.error = error.stack;
      throw error;
    } finally {
      await writeFile(info.outputPath('native-storage-integration.json'), JSON.stringify(report, null, 2));
      await info.attach('native-storage-integration', { path: info.outputPath('native-storage-integration.json'), contentType: 'application/json' });
    }
  });
}
