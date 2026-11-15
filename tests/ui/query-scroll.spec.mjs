import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, snapshot, populatedPixels, command, clickControl } from './helpers.mjs';
import { recordPerformance, closeTestDocuments, waitForOwnedScratchCleanup, captureBenchmarkEnvironment } from './large-read-perf-helpers.mjs';
import { performanceFixtures, performanceRow, sortWorkload } from '../large-workflows/performance-oracle.mjs';
import { queryScrollPolicy, scrollDurationMs, startScrollObservation, queryIdentity, validateQueryScroll } from './query-scroll-contract.mjs';

const policy = queryScrollPolicy();
const sha256 = async path => {
  const hash = createHash('sha256');
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest('hex');
};
const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/query-scroll-'));
    try {
      await use({ executable: binary, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch }, verifyCleanExit: true });
    } finally {
      expect(await readdir(scratch), 'owned scrolling scratch after shutdown').toEqual([]);
      await rmdir(scratch);
    }
  }, { scope: 'worker' }],
});
test.use({ permissions: [], trace: 'off' });
test.setTimeout(180_000);
test.beforeEach(async ({ server }) => { await server.restart(); });

async function readStatus(server, route, query) {
  const startedNodeMs = performance.now();
  const response = await fetch(`${server.url}${route}`, { signal: AbortSignal.timeout(5000),
    ...(query ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query) } : {}) });
  expect(response.ok).toBe(true);
  const value = await response.json();
  return { startedNodeMs, endedNodeMs: performance.now(), value };
}

async function finishTrace(cdp, path) {
  const completed = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.end');
  const { stream } = await completed;
  let trace = '';
  try {
    for (;;) {
      const chunk = await cdp.send('IO.read', { handle: stream });
      trace += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString() : chunk.data;
      if (chunk.eof) break;
    }
  } finally { await cdp.send('IO.close', { handle: stream }); }
  await writeFile(path, trace, { flag: 'wx' });
  return { path, sha256: createHash('sha256').update(trace).digest('hex') };
}

// C10 and X1 naturally run longer than the ten-second observation. No routes,
// timers, source reads or workers are held to manufacture concurrent load.
for (const label of ['C10', 'X1']) for (let run = 1; run <= policy.runs; run++) {
  test(`${label} live preparation/sort scrolling run ${run}`, async ({ page, request, server, serverLaunch, browser }, info) => {
    const spec = performanceFixtures.find(item => item.label === label);
    const source = resolve(spec.path), sort = sortWorkload(spec, 'sort-three-key');
    const report = { policy, acceptance: false, scope: policy.acceptance ? 'LQP-06 real-display query scrolling only' : 'Background harness diagnostic; no display acceptance credit',
      headless: info.project.use.headless, format: spec.format, fixture: spec, run, queryStarts: [], statuses: [], interactions: [],
      wheelEvents: 0, cleanupErrors: [], serverPid: server.pid, scratchRoot: serverLaunch.env.TMPDIR,
      binarySHA256: await sha256(binary), harnessSHA256: {}, webSHA256: {} };
    for (const path of ['tests/ui/query-scroll.spec.mjs', 'tests/ui/query-scroll-contract.mjs', 'tests/ui/helpers.mjs',
      'tests/ui/desktop-policy.mjs', 'tests/ui/large-read-perf-helpers.mjs', 'tests/large-workflows/performance-oracle.mjs']) report.harnessSHA256[path] = await sha256(path);
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) report.webSHA256[path] = await sha256(path);
    let cdp, tracing = false, observing = false;
    try {
      expect(info.retry).toBe(0);
      if (policy.acceptance) expect(execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(), 'formal evidence needs a clean candidate').toBe('');
      expect((await stat(source)).size).toBe(spec.bytes);
      report.hostBefore = captureBenchmarkEnvironment();
      await page.goto('/');
      await page.evaluate(() => document.fonts.ready);
      await page.unrouteAll({ behavior: 'wait' });
      const small = await openFile(page, await fixture(info, 'scroll-companion.csv', 'id,note\n1,editable\n'));
      await command(page, 'view.importSavedSets');
      await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
        sorts: [{ name: 'scroll-three-key', keys: sort.keys, stable: true }] }));
      await page.locator('#applySavedViewImportButton').click();
      await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
      await clickControl(page, '#gridTabButton');
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/sort/start') report.queryStarts.push(request.postDataJSON());
      });
      const opened = await openFile(page, source);
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(performanceRow(spec, 1));
      await cell(page, 0, 1);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      report.indexBeforeQuery = (await readStatus(server, `/api/index-status?id=${opened.documentId}`)).value;
      if (spec.format === 'xlsx') expect(report.indexBeforeQuery.state).toBe('indexing');
      const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sort/start');
      await page.locator('.saved-sort-chip button').first().click();
      const response = await starting;
      expect(response.ok()).toBe(true);
      report.query = queryIdentity(await response.json());
      expect(report.query.documentId).toBe(opened.documentId);
      expect(report.queryStarts).toHaveLength(1);
      expect(report.queryStarts[0].options.keys.map(({ column, mode, descending }) => ({ column, mode, descending }))).toEqual(sort.keys);
      cdp = await page.context().newCDPSession(page);
      report.windowBefore = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Tracing.start', { categories: 'devtools.timeline,v8,blink.user_timing', transferMode: 'ReturnAsStream' });
      tracing = true;
      const liveStatus = () => readStatus(server, '/api/sort/status', report.query);
      report.statuses.push(await liveStatus());
      expect(report.statuses[0].value.state).toBe('running');
      report.scrollBefore = (await snapshot(page)).scrollY;
      let box = await page.locator('#grid').boundingBox();
      report.startedNodeMs = performance.now();
      await page.evaluate(startScrollObservation);
      observing = true;
      let lastPoll = report.startedNodeMs, interacted = false;
      while (performance.now() - report.startedNodeMs < scrollDurationMs + 30) {
        const now = performance.now();
        if (!interacted && now - report.startedNodeMs >= 3000) {
          for (const [kind, id, expectedValues] of [['small-tab-selection', small.documentId, ['1', 'editable']],
            ['large-tab-selection', opened.documentId, performanceRow(spec, 1)]]) {
            const interaction = { kind, startedNodeMs: performance.now(), expectedDocumentId: id,
              expectedSelected: { row: 0, col: 1 }, expectedValues };
            await page.locator(`.file-tab-row[data-document-id="${id}"] .file-button`).click();
            await expect.poll(async () => (await snapshot(page)).documentId).toBe(id);
            // Return with real wheel input, keeping the selected source value
            // independently checkable while the new sort remains unpublished.
            const stateBeforeSelection = await snapshot(page);
            const tabBox = await page.locator('#grid').boundingBox();
            if (stateBeforeSelection.scrollY) await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel', x: tabBox.x + 200, y: tabBox.y + 100, deltaX: 0, deltaY: -stateBeforeSelection.scrollY,
            });
            await expect.poll(async () => (await snapshot(page)).scrollY).toBe(0);
            await cell(page, 0, 1);
            await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(expectedValues);
            const state = await snapshot(page, [0]);
            Object.assign(interaction, { endedNodeMs: performance.now(), actualDocumentId: state.documentId,
              actualSelected: state.selected, actualValues: state.records[0].values });
            report.interactions.push(interaction);
          }
          interacted = true;
          box = await page.locator('#grid').boundingBox();
        }
        if (now - lastPoll >= 200) {
          report.statuses.push(await liveStatus());
          lastPoll = performance.now();
          expect(report.statuses.at(-1).value.state).toBe('running');
        }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x + 200, y: box.y + 100, deltaX: 0, deltaY: 56 });
        report.wheelEvents++;
        await new Promise(resolve => setTimeout(resolve, 8));
      }
      report.observation = await page.evaluate(() => __stopQueryScroll());
      observing = false;
      report.endedNodeMs = performance.now();
      report.statuses.push(await liveStatus());
      report.scrollAfter = (await snapshot(page)).scrollY;
      report.windowAfter = await cdp.send('Browser.getWindowForTarget');
      report.trace = await finishTrace(cdp, info.outputPath('query-scroll-trace.json'));
      tracing = false;
      report.measurement = validateQueryScroll(report);
      expect(report.queryStarts).toHaveLength(1);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath('query-scroll-complete.png') });
    } catch (error) {
      report.failure = String(error);
      throw error;
    } finally {
      for (const [name, cleanup] of [
        ['observation', async () => { if (observing) report.observation = await page.evaluate(() => __stopQueryScroll()); }],
        ['trace', async () => { if (tracing) report.trace = await finishTrace(cdp, info.outputPath('query-scroll-failure-trace.json')); }],
        ['cdp', async () => { await cdp?.detach(); }],
        ['documents', async () => { report.closedDocuments = await closeTestDocuments(page, request); }],
        ['scratch', async () => { report.scratchCleanup = await waitForOwnedScratchCleanup(serverLaunch.env.TMPDIR); }],
        ['source', async () => { report.sourceSHA256After = await sha256(source); expect(report.sourceSHA256After).toBe(spec.sha256); }],
        ['environment', async () => { report.hostAfter = captureBenchmarkEnvironment(); }],
      ]) {
        try { await cleanup(); } catch (error) { report.cleanupErrors.push({ name, error: String(error) }); }
      }
      report.acceptance = policy.acceptance && Boolean(report.measurement) && !report.failure && report.cleanupErrors.length === 0;
      await recordPerformance(info, `query-scroll-${label}-${run}`, browser, report);
      expect(report.cleanupErrors).toEqual([]);
    }
  });
}
