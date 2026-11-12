import { test, expect, fixture, openFile } from './helpers.mjs';
import {
  diagnosticsLaunch, referenceFixtures, generatedFixture, recordPerformance, closeTestDocuments,
  waitForReady, verifiedWindows, pageRenderer, startMemorySampling, memoryWorkload,
} from './large-read-perf-helpers.mjs';

// This project only calibrates instrumentation. It never satisfies LP/AP gates.
test.use({ serverLaunch: { ...diagnosticsLaunch, env: { GOGC: '', GOMEMLIMIT: '' } }, headless: true, permissions: [], trace: 'off' });
test.beforeEach(async ({ server }) => { await server.restart(); });
test.afterEach(async ({ page, request }) => { await closeTestDocuments(page, request); });

const shape = { name: 'telemetry-smoke', rows: 100000, columns: 16, minimumBytes: 10_000_000, maximumBytes: 30_000_000 };

for (const [sampleShape, windowCount] of [[shape, 10], [referenceFixtures[1], 100]]) {
  test(`background ${sampleShape.name} telemetry identifies the page process and samples real memory`, async ({ page, request, server, browser }, info) => {
    const data = await generatedFixture(sampleShape);
    const small = await fixture(info, 'small.csv', 'id,note\n1,small\n');
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);
    const renderer = await pageRenderer(browser, page, info.outputPath('renderer-before.json'));
    const sampler = await startMemorySampling(page, server, renderer.pid);
    let workload;
    let memory;
    try { workload = await memoryWorkload(page, request, data, small, windowCount); }
    finally {
      memory = await sampler.stop();
      await recordPerformance(info, `telemetry-${sampleShape.name}`, browser, { acceptance: false, fixture: data, renderer, memory, workload });
    }
    expect((await pageRenderer(browser, page, info.outputPath('renderer-after.json'))).pid).toBe(renderer.pid);
    expect(memory.samples.length).toBeGreaterThan(10);
    expect(memory.maxIntervalMs).toBeLessThanOrEqual(100);
    expect(memory.maxSampleDurationMs).toBeLessThanOrEqual(100);
    expect(memory.peakGoHeapBytes).toBeGreaterThan(0);
    for (const { go } of memory.heapSamples) {
      expect(go.runtime).toEqual({ gcPercent: 400, memoryLimitBytes: '9223372036854775807' });
      expect(go.goManagedBytes).toBe(go.sysBytes - go.heapReleasedBytes);
    }
    expect(memory.serverIncreaseBytes).toBeLessThanOrEqual(512 * 1024 ** 2);
    expect(memory.rendererIncreaseBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
    expect(workload.counts).toHaveLength(windowCount);
    expect(workload.maxCachedRows).toBeLessThanOrEqual(4096);
    expect(workload.transport.some(item => item.route === '/api/open')).toBe(true);
    expect(workload.transport.some(item => item.route === '/api/session')).toBe(true);
    expect(workload.transport.some(item => item.route === '/api/index-status')).toBe(true);
  });
}

test('background full-index window oracle validates every field and source row', async ({ page, request, browser }, info) => {
  const data = await generatedFixture(shape);
  await page.goto('/');
  const opened = await openFile(page, data.path);
  const final = await waitForReady(request, opened.documentId);
  expect(final.indexedRows).toBe(shape.rows + 1);
  expect(final.processedBytes).toBe(data.bytes);
  const windows = await verifiedWindows(request, opened, data);
  await recordPerformance(info, 'telemetry-oracle', browser, { acceptance: false, fixture: data, metadata: opened.document.metadata, final, windows });
});
