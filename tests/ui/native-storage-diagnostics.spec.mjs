import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rmdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test as base, expect, binary, openFile, cell, command, snapshot, populatedPixels } from './helpers.mjs';
import { completedNativeStorage, nativeStorageDelta } from '../large-workflows/native-storage-metrics.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/native-metrics-scratch-'));
    try {
      await use({ executable: binary, args: ['serve', '-native-storage-diagnostics'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch }, verifyCleanExit: true });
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
const row = source => [String(source), `group_${source % 3}`, 'x'.repeat(8192) + `key-${String(source).padStart(6, '0')}`];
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
      serverPid: server.pid, scratch: serverLaunch.env.TMPDIR, metrics: {} };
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
    const path = info.outputPath(`native-metrics.${format}`);
    execFileSync('go', ['run', './tests/large-workflows', '-generate-native-storage-ui', path], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    report.sourceSHA256 = await digest(path);
    try {
      const baseline = await metric('baseline');
      expect(baseline.enginesOpened).toBe(0);
      const memory = await request.get('/api/debug/memory');
      expect(memory.ok()).toBe(true);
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
      expect(await digest(path)).toBe(report.sourceSHA256);
      await server.restart();
      report.restartedServerPid = server.pid;
      expect(report.restartedServerPid).not.toBe(report.serverPid);
      expect((await metric('restarted')).enginesOpened).toBe(0);
      report.completed = true;
    } finally {
      await writeFile(info.outputPath('native-storage-integration.json'), JSON.stringify(report, null, 2));
      await info.attach('native-storage-integration', { path: info.outputPath('native-storage-integration.json'), contentType: 'application/json' });
    }
  });
}
