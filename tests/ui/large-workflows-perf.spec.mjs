import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rmdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, snapshot, populatedPixels, editCell } from './helpers.mjs';
import { pageRenderer, startMemorySampling, recordPerformance, closeTestDocuments } from './large-read-perf-helpers.mjs';
import { compositionFixtures, compositionRow, compositionSources, compositionFilter } from '../large-workflows/composition-oracle.mjs';
import { startScratchSampler } from '../large-workflows/scratch-sampler.mjs';

const manifests = JSON.parse(await readFile(new URL('../large-workflows/workbook-manifests.json', import.meta.url)));
const workbook = manifests.X250.manifest;
const executable = process.env.OPENCSV_PERF_BINARY ? resolve(process.env.OPENCSV_PERF_BINARY) : binary;
const fixtures = [
  { ...compositionFixtures[0], firstScreenLimitMs: 2000, queryLimitMs: 8000 },
  { name: 'X250', path: '.cache/large-workflows/X250.xlsx', format: 'xlsx', rows: 250000, columns: 24,
    bytes: workbook.sourceBytes, sha256: workbook.sourceSHA256, firstScreenLimitMs: 3000, queryLimitMs: 10000 },
];
const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));
const sha256 = async path => {
  const digest = createHash('sha256');
  for await (const block of createReadStream(path)) digest.update(block);
  return digest.digest('hex');
};
const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/performance-scratch-'));
    await use({ executable, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
      env: { TMPDIR: scratch }, verifyCleanExit: true });
    expect(await readdir(scratch), 'owned scratch after server shutdown').toEqual([]);
    await rmdir(scratch);
  }, { scope: 'worker' }],
});
test.use({ headless: true, permissions: [], trace: 'off', actionTimeout: 30_000 });
test.beforeEach(async ({ server }) => { await server.restart(); });

async function verifyFiltered(page, server, spec) {
  const sources = compositionSources(spec);
  const state = await snapshot(page);
  assert.equal(state.sourceRowCount, sources.length);
  const digest = createHash('sha256'), size = Buffer.alloc(8);
  for (let start = 0; start < sources.length; start += 1024) {
    const response = await fetch(`${server.url}/api/view/window`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...identity(state.largeView), start, count: 1024 }) });
    assert.equal(response.status, 200);
    const result = await response.json(), expected = sources.slice(start, start + 1024);
    assert.deepEqual(result.sourceRows, expected);
    assert.equal(result.rows.length, expected.length);
    assert.equal(result.totalRowsFinal, true);
    for (let index = 0; index < expected.length; index++) {
      assert.deepEqual(result.rows[index], compositionRow(spec, expected[index]));
      size.writeBigUInt64LE(BigInt(expected[index]));
      digest.update(size);
      for (const value of result.rows[index]) {
        size.writeBigUInt64LE(BigInt(Buffer.byteLength(value)));
        digest.update(size).update(value);
      }
    }
  }
  return { rows: sources.length, cells: sources.length * spec.columns, allRowsAndCells: true,
    sourceAndValuesSHA256: digest.digest('hex') };
}

// This is the first performance slice, not the complete LQP matrix. Every action
// gets its own fresh server/context; result oracles never prepare the timed source.
for (const spec of fixtures) for (const method of ['path', 'chooser']) {
  for (const action of ['search-tail', 'filter-one-percent']) for (let run = 1; run <= 3; run++) {
    test(`${spec.name} ${method} ${action} first use run ${run}`, async ({ page, request, server, serverLaunch, browser }, info) => {
      const source = resolve(spec.path), before = await stat(source);
      expect(before.size).toBe(spec.bytes);
      if (spec.format === 'xlsx') {
        const oracle = JSON.parse(await readFile(resolve(`.cache/large-workflows/${spec.name}-oracle.json`)));
        expect(oracle.sourceSHA256).toBe(spec.sha256);
      }
      const report = { acceptance: false, fixture: spec, method, action, run, firstRun: run === 1,
        scope: 'LQP-01 and tail-search/1%-filter first-use slice; other workloads and gates remain pending',
        timing: 'Browser open event to painted correct data and selection; query first-use starts at that selection, includes UI entry, preparation and publication; complete oracle reads follow timing.',
        sourceVerification: 'No source pre-hash or pre-scan; frozen hash checked after measurement. OS cache is not flushed or claimed cold.',
        executable, binarySHA256: await sha256(executable), buildInfo: execFileSync('go', ['version', '-m', executable], { encoding: 'utf8' }),
        harnessSHA256: {}, webSHA256: {}, transport: { blocks: 0, bytes: 0, maxBlock: 0, legacyUploads: 0,
          measurement: 'Actual request Content-Length headers plus server received-byte/sealed status; no body interception' },
        cleanupErrors: [] };
      for (const path of ['tests/ui/large-workflows-perf.spec.mjs', 'tests/ui/large-read-perf-helpers.mjs',
        'tests/ui/helpers.mjs', 'tests/large-workflows/composition-oracle.mjs']) report.harnessSHA256[path] = await sha256(path);
      for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
        report.webSHA256[path] = await sha256(path);
      }
      const transfers = [], blockPaths = new Set();
      page.on('request', request => { if (new URL(request.url()).pathname === '/api/upload-open') report.transport.legacyUploads++; });
      page.on('requestfinished', request => {
        const path = new URL(request.url()).pathname;
        if (/\/api\/sources\/[^/]+\/blocks\/\d+$/.test(path)) transfers.push(request.allHeaders().then(async headers => {
          const bytes = Number(headers['content-length']);
          assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 4 * 1024 * 1024, 'actual bounded request Content-Length');
          assert.equal((await request.response()).ok(), true, 'block upload succeeded');
          assert.equal(blockPaths.has(path), false, 'duplicate source block');
          blockPaths.add(path);
          report.transport.blocks++; report.transport.bytes += bytes;
          report.transport.maxBlock = Math.max(report.transport.maxBlock, bytes);
        }));
      });
      await page.addInitScript(({ marker }) => {
        const original = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function(...args) {
          if (this.size > 4 * 1024 * 1024) throw new Error('unbounded Blob.arrayBuffer');
          return original.apply(this, args);
        };
        const begin = () => {
          if (globalThis.__workflowArmed) globalThis.__workflowTiming = { openStart: performance.now() };
        };
        document.addEventListener('change', event => { if (event.target.id === 'fileInput') begin(); }, true);
        document.addEventListener('keydown', event => {
          if (event.target.id === 'pathInput' && event.key === 'Enter') begin();
          if (event.target.id === 'commandInput' && event.key === 'Enter' && globalThis.__workflowTiming?.interactiveEnd) {
            globalThis.__workflowTiming.submitted = performance.now();
          }
        }, true);
        document.addEventListener('click', event => {
          if (event.target.closest?.('#filterButton') && globalThis.__workflowTiming?.interactiveEnd) {
            globalThis.__workflowTiming.submitted = performance.now();
          }
        }, true);
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function(...args) {
          const result = fillText.apply(this, args), timing = globalThis.__workflowTiming;
          if (this.canvas.id === 'grid' && args[0] === marker && timing && !timing.paintPending) {
            timing.paintPending = true;
            requestAnimationFrame(() => requestAnimationFrame(() => { timing.painted = performance.now(); }));
          }
          return result;
        };
      }, { marker: compositionRow(spec, 1)[1] });
      await page.goto('/');
      await page.evaluate(() => document.fonts.ready);
      // Keep the injected read-only observer, but disable Chromium's all-request
      // interception before uploading: even unmatched Blob bodies otherwise cross CDP.
      await page.unrouteAll({ behavior: 'wait' });
      report.requestInterceptionDuringMeasurement = false;
      const small = await openFile(page, await fixture(info, 'performance-small.csv', 'id,note\n1,small\n'));
      const renderer = await pageRenderer(browser, page, info.outputPath('renderer-before.json'));
      report.renderer = renderer;
      let memory, scratch;
      try {
        memory = await startMemorySampling(page, server, renderer.pid);
        scratch = await startScratchSampler(serverLaunch.env.TMPDIR);
        console.log(`${spec.name}/${method}/${action}/${run}: opening`);
        await page.evaluate(() => { globalThis.__workflowArmed = true; });
        let opened;
        if (method === 'path') opened = await openFile(page, source);
        else {
          await page.keyboard.press('ControlOrMeta+o');
          const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(new URL(response.url()).pathname));
          await page.locator('#fileInput').setInputFiles(source);
          const response = await opening;
          expect(response.ok()).toBe(true);
          opened = await response.json();
          await page.waitForFunction(id => globalThis.__alphaRead?.().documentId === id, opened.documentId);
        }
        report.opened = { documentId: opened.documentId, sourceId: opened.sourceId, largeRead: opened.largeRead,
          metadata: opened.document.metadata, rowIndex: opened.document.rowIndex };
        expect(opened.largeRead).toBeTruthy();
        await page.waitForFunction(() => globalThis.__workflowTiming?.painted > 0, null, { timeout: 30_000 });
        expect((await snapshot(page, [0])).records[0].values).toEqual(compositionRow(spec, 1));
        await cell(page, 0, 1);
        expect((await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
        expect(await populatedPixels(page)).toBeGreaterThan(10);
        await page.evaluate(() => { globalThis.__workflowTiming.interactiveEnd = performance.now(); });

        await page.keyboard.press('ControlOrMeta+f');
        let search;
        if (action === 'search-tail') {
          const query = spec.format === 'csv' ? `note row ${spec.rows} col 4` : 'tail-hit';
          await page.locator('#commandInput').fill(query);
          const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search/start');
          await page.locator('#commandInput').press('Enter');
          const response = await starting;
          expect(response.ok()).toBe(true);
          search = await response.json();
          await page.waitForFunction(({ row, col, value }) => {
            const state = __alphaRead([row]);
            if (document.body.dataset.largeFindState === 'failed') throw new Error('search failed');
            if (document.body.dataset.largeFindState !== 'ready' || document.body.dataset.largeFindFinal !== 'true' ||
                state.largeFind?.status?.state !== 'ready' || !state.largeFind.status.totalFinal ||
                state.selected.row !== row || state.selected.col !== col || state.records[0].values?.[col] !== value) return false;
            globalThis.__workflowTiming.queryEnd = performance.now();
            return true;
          }, { row: spec.rows - 1, col: spec.format === 'csv' ? 3 : 7, value: query }, { timeout: 600_000 });
        } else {
          await page.locator('#commandInput').fill(compositionFilter(spec));
          await page.locator('#filterButton').click();
          const first = compositionSources(spec)[0];
          await page.waitForFunction(({ count, first }) => {
            const state = __alphaRead([0]);
            if (state.largeView?.state === 'failed') throw new Error(JSON.stringify(state.largeView));
            if (state.largeView?.state !== 'ready' || !state.largeView.totalFinal || state.sourceRowCount !== count ||
                state.records[0].source !== first) return false;
            globalThis.__workflowTiming.queryEnd = performance.now();
            return true;
          }, { count: spec.rows / 100, first }, { timeout: 600_000 });
        }
        report.times = await page.evaluate(() => {
          const time = globalThis.__workflowTiming;
          return { ...time, firstScreenMs: time.interactiveEnd - time.openStart, firstPaintMs: time.painted - time.openStart,
            firstUseMs: time.queryEnd - time.interactiveEnd, submittedMs: time.queryEnd - time.submitted,
            dispatchGapMs: time.submitted - time.interactiveEnd };
        });
        console.log(`${spec.name}/${method}/${action}/${run}: ${JSON.stringify(report.times)}`);
        expect(report.times.submitted).toBeGreaterThan(report.times.interactiveEnd);
        if (search) {
          // Typing may start a debounced job before Enter replaces it. Verify the
          // final job selected by the UI, not a superseded first start response.
          const current = (await snapshot(page)).largeFind;
          expect(current.identity.documentId).toBe(opened.documentId);
          expect(current.identity.generation).toBe(opened.largeRead.generation);
          report.searchIdentity = current.identity;
          const response = await request.post('/api/search/page', { data: { ...current.identity, offset: 0, limit: 200 } });
          expect(response.ok()).toBe(true);
          const result = await response.json();
          expect(result.status.totalFinal).toBe(true);
          expect(result.status.matches).toBe(1);
          expect(result.matches.map(({ row, col, ranges }) => ({ row, col, ranges }))).toEqual([
            { row: spec.rows, col: spec.format === 'csv' ? 3 : 7,
              ranges: [{ start: 0, end: spec.format === 'csv' ? `note row ${spec.rows} col 4`.length : 8 }] },
          ]);
          await response.dispose();
          report.oracle = { allMatches: true, matches: 1, sourceRow: spec.rows };
        } else report.oracle = await verifyFiltered(page, server, spec);
        report.maxObservedCachedRows = (await snapshot(page)).cacheRows;
        await page.screenshot({ path: info.outputPath('query-complete.png') });
        await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
        await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
        await editCell(page, 0, 1, 'editable alongside query');
        report.smallTabEditable = true;
        expect((await pageRenderer(browser, page, info.outputPath('renderer-after.json'))).pid).toBe(renderer.pid);
        await Promise.all(transfers);
        expect(report.transport.legacyUploads).toBe(0);
        if (method === 'chooser') {
          expect(report.transport.bytes).toBe(spec.bytes);
          const status = await request.get(`/api/sources/${opened.sourceId}`);
          try {
            expect(status.ok()).toBe(true);
            report.transport.serverSource = await status.json();
            expect(report.transport.serverSource).toEqual({ id: opened.sourceId, size: spec.bytes, received: spec.bytes, sealed: true });
          } finally { await status.dispose(); }
        }
        expect(report.transport.maxBlock).toBeLessThanOrEqual(4 * 1024 * 1024);
      } catch (error) {
        report.failure = String(error);
        throw error;
      } finally {
        for (const [name, cleanup] of [
          ['documents', async () => { report.closedDocuments = await closeTestDocuments(page, request); }],
          ['memory', async () => { if (memory) report.memory = await memory.stop(); }],
          ['scratch', async () => { if (scratch) report.scratch = await scratch.stop(); }],
        ]) {
          try { await cleanup(); } catch (error) { report.cleanupErrors.push({ name, error: String(error) }); }
        }
        report.sourceSHA256After = await sha256(source);
        report.sourceStatUnchanged = before.mtimeMs === (await stat(source)).mtimeMs;
        report.ownedScratchAfterClose = await readdir(serverLaunch.env.TMPDIR);
        await recordPerformance(info, `${spec.name}-${method}-${action}-${run}`, browser, report);
      }
      expect(report.cleanupErrors).toEqual([]);
      expect(report.sourceSHA256After).toBe(spec.sha256);
      expect(report.sourceStatUnchanged).toBe(true);
      expect(report.ownedScratchAfterClose).toEqual([]);
      expect.soft(report.times.firstScreenMs, 'LQP-01 first screen').toBeLessThan(spec.firstScreenLimitMs);
      expect.soft(report.times.firstUseMs, 'LQP-02/03 first use, including UI entry').toBeLessThan(spec.queryLimitMs);
      expect.soft(report.memory.maxIntervalMs, 'continuous RSS sampling gap').toBeLessThanOrEqual(100);
      expect.soft(report.memory.maxSampleDurationMs).toBeLessThanOrEqual(100);
      expect.soft(report.memory.serverIncreaseBytes).toBeLessThanOrEqual(1024 ** 3);
      expect.soft(report.memory.rendererIncreaseBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
      expect(report.maxObservedCachedRows).toBeLessThanOrEqual(4096);
    });
  }
}
