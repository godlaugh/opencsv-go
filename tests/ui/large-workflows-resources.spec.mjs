import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rmdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test as base, expect, binary, fixture, openFile, editCell, command, clickControl, snapshot, waitForObservedApp } from './helpers.mjs';
import { captureBenchmarkEnvironment, closeTestDocuments, pageRenderer, recordPerformance, startMemorySampling, waitForOwnedScratchCleanup } from './large-read-perf-helpers.mjs';
import { observeMetadataResponses, validateCacheLedger } from './query-resource-observer.mjs';
import { performanceFixtures, performanceRow, searchWorkload, sortWorkload } from '../large-workflows/performance-oracle.mjs';
import { preparedWindowStarts } from '../large-workflows/prepared-window-oracle.mjs';
import { validateHighwaterCoverage } from '../large-workflows/rss-highwater-observer.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/resource-scratch-'));
    await use({ executable: binary, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
      env: { TMPDIR: scratch }, verifyCleanExit: true });
    expect(await readdir(scratch)).toEqual([]);
    await rmdir(scratch);
  }, { scope: 'worker' }],
});
test.use({ observeResources: true, headless: true, permissions: [], trace: 'off', actionTimeout: 30000 });
test.beforeEach(async ({ server }) => { await server.restart(); });
const hash = async path => {
  const digest = createHash('sha256');
  for await (const block of createReadStream(path)) digest.update(block);
  return digest.digest('hex');
};

async function browseWindows(page, spec, sourceAt, phase) {
  const starts = preparedWindowStarts(spec.rows).slice(0, 100);
  let cells = 0;
  for (const row of starts) {
    await page.locator('#largeReadRowInput').fill(String(row + 1));
    await page.locator('#largeReadRowInput').press('Enter');
    const source = sourceAt(row);
    // A cached row can be readable before the previous jump finishes moving focus.
    await expect.poll(async () => {
      const state = await snapshot(page, [row]);
      return { row: state.selected.row, loading: state.loadingWindow,
        activeWindow: state.windowStart <= row && row < state.windowEnd,
        source: state.records[0].source };
    }).toEqual({ row, loading: false, activeWindow: true, source });
    await expect(page.locator('#grid')).toBeFocused();
    const state = await snapshot(page, [row]);
    expect(state.records[0].values).toEqual(performanceRow(spec, source));
    expect(state.cacheRows).toBeLessThanOrEqual(4096);
    expect(state.mappingRows).toBeLessThanOrEqual(4096);
    cells += spec.columns;
  }
  return { phase, starts, windows: starts.length, assertedRows: starts.length, assertedCells: cells,
    scope: 'actual grid navigation, independent source/value checks; not a complete result oracle or window-latency trial' };
}

for (const spec of performanceFixtures.filter(spec => ['C100', 'C1', 'C10', 'X1', 'XS'].includes(spec.label))) {
for (const method of ['path', 'chooser']) {
  const readingOnly = spec.name === 'C1';
  test(`${spec.label} ${method} ${readingOnly ? 'reading-only' : 'query'} cache transport and RSS`, async ({ page, request, server, serverLaunch, browser }, info) => {
    const source = resolve(spec.path), initial = await stat(source);
    expect(initial.size).toBe(spec.bytes);
    expect(await hash(source)).toBe(spec.sha256);
    const report = { acceptance: false, fixture: spec, method, readingOnly, timingTrial: false,
      scope: 'headless LQP-07 resource workflow; C1 preserves the LP-04 512 MiB budget, not real-display acceptance',
      stages: [], windows: [], cleanupErrors: [], processes: { workerPid: process.pid, serverPid: server.pid },
      build: execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' }), gogc: process.env.GOGC || 'default', sourceSHA256: {} };
    for (const path of [binary, 'web/src/app.js', 'web/src/workbench.js', 'tests/ui/helpers.mjs', 'tests/ui/query-resource-observer.mjs',
      'tests/ui/large-workflows-resources.spec.mjs', 'tests/ui/large-read-perf-helpers.mjs', 'tests/ui/rss-sampler.c',
      'tests/ui/rss-sampler.mjs', 'tests/large-workflows/rss-highwater.c', 'tests/large-workflows/rss-highwater-observer.mjs',
      'tests/large-workflows/performance-oracle.mjs', 'tests/large-workflows/prepared-window-oracle.mjs']) {
      report.sourceSHA256[path] = await hash(path);
    }
    const stage = name => { report.stages.push({ name, timeMs: performance.now(), wallTimeMs: Date.now() }); console.log(`${spec.label}/${method}: ${name}`); };
    await page.goto('/');
    await waitForObservedApp(page);
    await page.evaluate(() => document.fonts.ready);
    await page.unrouteAll({ behavior: 'wait' });
    report.requestInterceptionDuringMeasurement = false;
    const renderer = await pageRenderer(browser, page, info.outputPath('renderer-before.json'));
    report.renderer = renderer;
    report.processes.rendererPid = renderer.pid;
    report.environmentBefore = captureBenchmarkEnvironment();
    await info.attach('resource-start', { body: JSON.stringify(report), contentType: 'application/json' });
    const transport = observeMetadataResponses(page);
    let memory, opened, small;
    try {
      memory = await startMemorySampling(page, server, renderer.pid, 25, { kernelHighwater: true });
      const smallPath = await fixture(info, 'resource-small.csv', 'id,note\n1,editable\n');
      small = await openFile(page, smallPath);
      const sort = readingOnly ? null : sortWorkload(spec, 'sort-three-key');
      if (sort) {
        await command(page, 'view.importSavedSets');
        await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
          sorts: [{ name: 'resource-sort', keys: sort.keys, stable: true }] }));
        await page.locator('#applySavedViewImportButton').click();
        await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
        await clickControl(page, '#gridTabButton');
      }
      stage('open');
      if (method === 'path') opened = await openFile(page, source);
      else {
        await page.keyboard.press('ControlOrMeta+o');
        const opening = page.waitForResponse(response => /^\/api\/sources\/[^/]+\/open$/.test(new URL(response.url()).pathname));
        await page.locator('#fileInput').setInputFiles(source);
        opened = await (await opening).json();
        expect(opened.error).toBeUndefined();
        await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
      }
      report.opened = { documentId: opened.documentId, sourceId: opened.sourceId, sourceKind: opened.sourceKind };
      expect(opened.largeRead).toBeTruthy();
      await expect.poll(async () => (await snapshot(page)).largeRead?.state, { timeout: 180000 }).toBe('ready');
      expect((await snapshot(page)).sourceRowCount).toBe(spec.rows);
      stage('original-windows');
      report.windows.push(await browseWindows(page, spec, row => row + 1, 'original'));
      if (!readingOnly) {
        stage('search');
        const search = searchWorkload(spec, 'search-many');
        const state = await snapshot(page), column = search.options.column ?? 1;
        const x = state.rowNumberWidth + state.columns.slice(0, column).reduce((sum, item) => sum + item.width, 0) + 20 - state.scrollX;
        await page.locator('#grid').click({ position: { x, y: 15 } });
        await page.keyboard.press('ControlOrMeta+f');
        for (const [name, enabled] of [['Case', search.options.caseSensitive], ['Whole', search.options.wholeCell], ['Selection', search.options.column !== undefined]]) {
          const control = page.locator(`#find${name}Button`);
          if ((await control.getAttribute('aria-pressed') === 'true') !== Boolean(enabled)) await control.click();
        }
        await page.locator('#commandInput').fill(search.query);
        await page.locator('#findButton').click();
        await expect.poll(async () => (await snapshot(page)).largeFind?.status?.state, { timeout: 180000 }).toBe('ready');
        expect((await snapshot(page)).largeFind.status.matches).toBe(search.count);
        await page.locator('#findPrevButton').click();
        const last = search.matchAt(search.count - 1);
        await expect.poll(async () => (await snapshot(page)).selected.row).toBe(last.row - 1);
        await expect.poll(async () => (await snapshot(page, [last.row - 1])).records[0].values).toEqual(performanceRow(spec, last.row));
        report.search = { expectedMatches: search.count, lastMatch: last };
        stage('filter');
        await page.locator('#commandInput').fill('where CAST(c1 AS number) >= 1');
        await page.locator('#filterButton').click();
        await expect.poll(async () => (await snapshot(page)).largeView?.state, { timeout: 180000 }).toBe('ready');
        expect((await snapshot(page)).sourceRowCount).toBe(spec.rows);
        stage('filter-windows');
        report.windows.push(await browseWindows(page, spec, row => row + 1, 'filter'));
        stage('sort');
        await page.locator('.saved-sort-chip button').first().click();
        await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready', { timeout: 240000 });
        const oracle = sort.prepareOracle();
        expect((await snapshot(page)).sourceRowCount).toBe(oracle.count);
        stage('sort-windows');
        report.windows.push(await browseWindows(page, spec, row => oracle.sourceAt(row), 'sort'));
      }
      stage('small-tab');
      await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', 'editable']);
      stage('small-tab-edit');
      await editCell(page, 0, 1, 'editable alongside resource workload');
      report.smallTabEditable = true;
      stage('restore-large-tab');
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-button`).click();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
      report.cache = await page.evaluate(() => __alphaCacheResources());
      validateCacheLedger(report.cache, [opened.documentId, small.documentId]);
      const cache = report.cache.documents.find(item => item.documentId === opened.documentId);
      expect(cache.maxRows).toBe(4096);
      expect(cache.trims).toBeGreaterThan(90);
      stage('renderer-check');
      expect((await pageRenderer(browser, page, info.outputPath('renderer-after.json'))).pid).toBe(renderer.pid);
      await page.screenshot({ path: info.outputPath('resource-complete.png') });
    } catch (error) {
      report.failure = String(error);
      try {
        report.failureState = await snapshot(page);
        report.failureInput = await page.locator('#largeReadRowInput').inputValue();
        report.failureFocus = await page.evaluate(() => document.activeElement?.id);
        report.cache = await page.evaluate(() => __alphaCacheResources());
      } catch {}
      throw error;
    } finally {
      for (const [name, cleanup] of [
        ['transport', async () => { report.transport = await transport.stop(); }],
        ['documents', async () => { report.closedDocuments = await closeTestDocuments(page, request); }],
        ['scratch-drain', async () => {
          try { report.scratchDrain = await waitForOwnedScratchCleanup(serverLaunch.env.TMPDIR); }
          catch (error) { report.scratchDrain = error.scratchDrain; throw error; }
        }],
        ['renderer-lifetime', async () => {
          report.finalRenderer = await pageRenderer(browser, page, info.outputPath('renderer-final.json'));
          expect(report.finalRenderer.pid).toBe(renderer.pid);
        }],
        ['memory', async () => { if (memory) report.memory = await memory.stop(); }],
      ]) {
        stage(`cleanup-${name}`);
        try { await cleanup(); } catch (error) { report.cleanupErrors.push({ name, error: String(error) }); }
      }
      report.environmentAfter = captureBenchmarkEnvironment();
      report.sourceSHA256After = await hash(source);
      report.sourceStatUnchanged = initial.mtimeMs === (await stat(source)).mtimeMs;
      report.ownedScratchAfterClose = await readdir(serverLaunch.env.TMPDIR);
      await recordPerformance(info, `resources-${spec.label}-${method}`, browser, report);
    }
    expect(report.cleanupErrors).toEqual([]);
    expect(report.transport.failures, JSON.stringify(report.transport.errors)).toBe(0);
    expect(report.transport.routes.some(route => route.path === '/api/session')).toBe(true);
    for (const path of ['/api/index-status', ...(readingOnly ? [] : ['/api/search/start', '/api/filter/start', '/api/sort/start'])]) {
      expect(report.transport.routes.some(route => route.path === path), `missing observed ${path}`).toBe(true);
    }
    expect(report.memory.samples.length).toBeGreaterThan(100);
    expect(report.memory.kernelHighwaterError).toBeUndefined();
    expect(report.scratchDrain.empty).toBe(true);
    validateHighwaterCoverage(report.memory.kernelHighwater, [...report.stages.map(stage => stage.timeMs), report.scratchDrain.completedTimeMs]);
    expect(report.memory.maxSampleDurationMs).toBeLessThanOrEqual(100);
    expect(report.memory.kernelHighwater.serverIncreaseBytes).toBeLessThanOrEqual((readingOnly ? 512 : 1024) * 1024 ** 2);
    expect(report.memory.kernelHighwater.rendererIncreaseBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
    expect(report.sourceSHA256After).toBe(spec.sha256);
    expect(report.sourceStatUnchanged).toBe(true);
    expect(report.ownedScratchAfterClose).toEqual([]);
  });
}
}
