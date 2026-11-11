import { performance } from 'node:perf_hooks';
import { test, expect, openFile, cell, snapshot, populatedPixels, fixture, editCell } from './helpers.mjs';
import { requireDesktopTests } from './desktop-policy.mjs';
import {
  diagnosticsLaunch, referenceFixtures, generatedFixture, recordPerformance, closeTestDocuments,
  boundedJSON, waitForReady, verifiedWindows, verifyFixtureMetadata, pageRenderer, startMemorySampling, memoryWorkload, sourceDescriptors,
} from './large-read-perf-helpers.mjs';

test.use({ serverLaunch: diagnosticsLaunch });
test.beforeAll(() => { requireDesktopTests(); });
test.beforeEach(async ({ server }) => { await server.restart(); });
test.afterEach(async ({ page, request }) => { await closeTestDocuments(page, request); });
test.setTimeout(180_000);

for (const shape of referenceFixtures) {
  for (let run = 1; run <= 3; run++) {
    test(`LP-01 ${shape.name} interactive first screen run ${run}`, async ({ page, browser }, info) => {
      const data = await generatedFixture(shape);
      await page.addInitScript(() => {
        document.addEventListener('keydown', event => {
          if (event.target.id === 'pathInput' && event.key === 'Enter') globalThis.__largeOpenStart = performance.now();
        }, true);
        const original = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (...args) {
          const result = original.apply(this, args);
          if (this.canvas.id === 'grid' && args[0] === 'segment_0' && globalThis.__largeOpenStart && !globalThis.__largePaintPending) {
            globalThis.__largePaintPending = true;
            requestAnimationFrame(() => requestAnimationFrame(() => { globalThis.__largeFirstPaint = performance.now(); }));
          }
          return result;
        };
      });
      await page.goto('/');
      const transport = [];
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/open');
      const opened = await openFile(page, data.path);
      await expect.poll(() => page.evaluate(() => globalThis.__largeFirstPaint || 0)).toBeGreaterThan(0);
      await cell(page, 1, 1);
      const selected = await snapshot(page, [1]);
      expect(selected.selected).toEqual({ row: 1, col: 1 });
      expect(selected.records[0].values[1]).toBe('segment_1');
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      const measured = await page.evaluate(() => ({
        paintMs: __largeFirstPaint - __largeOpenStart,
        interactiveMs: performance.now() - __largeOpenStart,
      }));
      await boundedJSON(await response, 1024 ** 2, transport);
      await page.screenshot({ path: info.outputPath(`${shape.name}-${run}.png`) });
      await recordPerformance(info, `LP-01-${shape.name}-${run}`, browser, {
        fixture: data, run, firstRun: run === 1, ...measured, transport,
        metadata: verifyFixtureMetadata(opened, data),
        indexCompleteAtOpen: opened.document.rowIndex.complete,
        indexRowsAtOpen: opened.document.rowIndex.rows,
      });
      expect(measured.interactiveMs).toBeLessThan(shape.limitMs);
    });
  }
}

for (let run = 1; run <= 3; run++) {
  test(`LP-02 natural 1 GB full index and verified windows run ${run}`, async ({ page, request, browser }, info) => {
    const data = await generatedFixture(referenceFixtures[1]);
    await page.goto('/');
    const started = performance.now();
    const opened = await openFile(page, data.path);
    const final = await waitForReady(request, opened.documentId);
    const durationMs = performance.now() - started;
    expect(final.indexedRows).toBe(data.rows + 1);
    expect(final.processedBytes).toBe(data.bytes);
    expect(final.totalRowsFinal).toBe(true);
    const windows = await verifiedWindows(request, opened, data);
    await recordPerformance(info, `LP-02-${run}`, browser, { fixture: data, metadata: opened.document.metadata, run, durationMs, final, windows });
    expect(durationMs).toBeLessThan(15_000);
    for (const window of windows) expect(window.durationMs).toBeLessThan(100);
  });

  test(`LP-03 natural 1 GB cancel joins work and closes source run ${run}`, async ({ page, request, server, browser }, info) => {
    const data = await generatedFixture(referenceFixtures[1]);
    const smallPath = await fixture(info, 'cancel-small.csv', 'id,note\n1,small\n');
    await page.goto('/');
    const small = await openFile(page, smallPath);
    const opened = await openFile(page, data.path);
    const metadata = verifyFixtureMetadata(opened, data);
    await expect.poll(async () => (await snapshot(page)).largeRead.processedBytes).toBeGreaterThan(1 << 20);
    const before = (await snapshot(page)).largeRead;
    expect(before.state).toBe('indexing');
    const descriptorsBefore = await sourceDescriptors(server, data.path);
    expect(descriptorsBefore).toBeGreaterThan(0);
    await expect(page.locator('#cancelIndexButton')).toBeEnabled();
    const started = performance.now();
    await page.locator('#cancelIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead.state, { intervals: [10] }).toBe('cancelled');
    let descriptorsAfter;
    await expect.poll(async () => {
      descriptorsAfter = await sourceDescriptors(server, data.path);
      return descriptorsAfter;
    }, { intervals: [10] }).toBe(0);
    const durationMs = performance.now() - started;
    expect((await snapshot(page, [0])).records[0].values).toHaveLength(data.columns);
    const final = await (await request.get(`/api/index-status?id=${opened.documentId}`)).json();
    expect(final.state).toBe('cancelled');
    expect(final.totalRowsFinal).toBe(false);
    await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
    await editCell(page, 0, 1, 'usable after cancellation');
    await recordPerformance(info, `LP-03-${run}`, browser, {
      fixture: data, metadata, run, durationMs, before, final, descriptorsBefore, descriptorsAfter, smallTabEditable: true,
      workerTerminationEvidence: 'Cancel handler joins the owned job; lsof confirms the source descriptor is closed.',
    });
    expect(durationMs).toBeLessThan(1000);
  });
}

test('LP-04 1 GB plus small tab, continuous peak memory and 100 windows', async ({ page, request, server, browser }, info) => {
  const data = await generatedFixture(referenceFixtures[1]);
  const smallPath = await fixture(info, 'memory-small.csv', 'id,note\n1,small\n');
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  const renderer = await pageRenderer(browser, page, info.outputPath('renderer-before.json'));
  const sampler = await startMemorySampling(page, server, renderer.pid);
  let workload;
  let memory;
  try { workload = await memoryWorkload(page, request, data, smallPath, 100); }
  finally {
    memory = await sampler.stop();
    await recordPerformance(info, 'LP-04', browser, { fixture: data, renderer, memory, workload });
  }
  const rendererAfter = await pageRenderer(browser, page, info.outputPath('renderer-after.json'));
  expect(rendererAfter.pid, 'the measured page must remain in the same renderer').toBe(renderer.pid);
  expect(memory.samples.length).toBeGreaterThan(100);
  expect(memory.maxIntervalMs).toBeLessThanOrEqual(100);
  expect(memory.maxSampleDurationMs).toBeLessThanOrEqual(100);
  expect(memory.serverIncreaseBytes).toBeLessThanOrEqual(512 * 1024 ** 2);
  expect(memory.rendererIncreaseBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
  expect(workload.maxCachedRows).toBeLessThanOrEqual(4096);
});
