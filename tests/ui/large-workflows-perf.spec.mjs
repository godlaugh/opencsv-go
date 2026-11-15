import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, snapshot, populatedPixels, editCell, command, clickControl } from './helpers.mjs';
import { pageRenderer, startMemorySampling, recordPerformance, closeTestDocuments, captureBenchmarkEnvironment, waitForOwnedScratchCleanup } from './large-read-perf-helpers.mjs';
import { performanceFixtures, performanceRow, searchActions, searchWorkload, filterActions, filterWorkload,
  sortActions, sortWorkload, workbookManifests } from '../large-workflows/performance-oracle.mjs';
import { startScratchSampler } from '../large-workflows/scratch-sampler.mjs';
import { validateHighwaterCoverage } from '../large-workflows/rss-highwater-observer.mjs';
import { preparedWindowStarts, preparedWindowRows, preparedWindowSeed, preparedWindowP95 } from '../large-workflows/prepared-window-oracle.mjs';
import { verifySourceTransfer } from '../large-workflows/source-transfer-oracle.mjs';

const executable = process.env.OPENCSV_PERF_BINARY ? resolve(process.env.OPENCSV_PERF_BINARY) : binary;
const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));
const sha256 = async path => {
  const digest = createHash('sha256');
  for await (const block of createReadStream(path)) digest.update(block);
  return digest.digest('hex');
};
const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const parent = process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT
      ? await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) : resolve('.cache/large-workflows');
    const scratch = await mkdtemp(join(parent, 'performance-scratch-'));
    await use({ executable, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
      env: { TMPDIR: scratch, ...(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT ? { SQLITE_TMPDIR: scratch } : {}) }, verifyCleanExit: true });
    expect(await readdir(scratch), 'owned scratch after server shutdown').toEqual([]);
    await rmdir(scratch);
  }, { scope: 'worker' }],
});
test.use({ headless: true, permissions: [], trace: 'off', actionTimeout: 30_000 });
test.beforeEach(async ({ server }) => { await server.restart(); });

async function readVerifiedViewWindow(server, spec, view, plan, start, count) {
  const expected = Array.from({ length: Math.min(count, plan.count - start) }, (_, index) => plan.sourceAt(start + index));
  const began = performance.now();
  const response = await fetch(`${server.url}/api/view/window`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...identity(view), start, count }) });
  const result = await response.json(), elapsedMs = performance.now() - began;
  assert.equal(response.status, 200);
  assert.deepEqual(result.sourceRows ?? [], expected);
  assert.equal(result.rows.length, expected.length);
  assert.equal(result.totalRowsFinal, true);
  assert.equal(result.totalRows, plan.count);
  assert.equal(result.pending, false);
  assert.deepEqual(identity(result.status), identity(view));
  result.rows.forEach((row, index) => assert.deepEqual(row, performanceRow(spec, expected[index])));
  return { result, expected, elapsedMs };
}

async function measurePreparedWindows(page, server, spec, plan) {
  if (!plan.count) return { applicable: false, reason: 'empty accepted view has no 160-row windows' };
  const view = (await snapshot(page)).largeView, starts = preparedWindowStarts(plan.count), timingsMs = [];
  for (const start of starts) timingsMs.push((await readVerifiedViewWindow(server, spec, view, plan, start, preparedWindowRows)).elapsedMs);
  return { applicable: true, identity: identity(view), seed: preparedWindowSeed, starts, timingsMs,
    requestCount: starts.length, windowRows: preparedWindowRows, p95Ms: preparedWindowP95(timingsMs), maxMs: Math.max(...timingsMs),
    allSourceRowsAndCells: true, timing: 'Node monotonic fetch through JSON decode; correctness outside each clock; before full-result oracle scan' };
}

async function verifyView(page, server, spec, plan, progress) {
  const state = await snapshot(page);
  assert.equal(state.sourceRowCount, plan.count);
  const digest = createHash('sha256'), sources = createHash('sha256'), size = Buffer.alloc(8);
  const began = performance.now();
  let nextCheckpoint = 1_000_000;
  const checkpoint = async (rows, exactEOF) => progress?.({ verifiedRows: rows, verifiedCells: rows * spec.columns,
    expectedRows: plan.count, exactEOF, elapsedMs: performance.now() - began });
  await checkpoint(0, false);
  for (let start = 0; ; start = Math.min(plan.count, start + 1024)) {
    const { result, expected } = await readVerifiedViewWindow(server, spec, state.largeView, plan, start, 1024);
    for (let index = 0; index < expected.length; index++) {
      size.writeBigUInt64LE(BigInt(expected[index]));
      digest.update(size);
      sources.update(size);
      for (const value of result.rows[index]) {
        size.writeBigUInt64LE(BigInt(Buffer.byteLength(value)));
        digest.update(size).update(value);
      }
    }
    if (start === plan.count) {
      await checkpoint(plan.count, true);
      break;
    }
    if (start + expected.length >= nextCheckpoint) {
      await checkpoint(start + expected.length, false);
      nextCheckpoint += 1_000_000;
    }
  }
  return { rows: plan.count, cells: plan.count * spec.columns, allRowsAndCells: true, exactEOF: true,
    sourceRowsSHA256: sources.digest('hex'), sourceAndValuesSHA256: digest.digest('hex') };
}

async function measureViewReuse(page, spec, plan, sort, report) {
  const before = identity((await snapshot(page)).largeView);
  const firstPage = Array.from({ length: Math.min(160, plan.count) }, (_, index) => {
    const source = plan.sourceAt(index);
    return { source, values: performanceRow(spec, source) };
  });
  const path = sort ? '/api/sort/start' : '/api/filter/start';
  const queryCountBefore = report.queryStarts.length;
  expect(report.queryStarts.filter(query => query.path === path)).toHaveLength(1);
  report.reuse = { beforeIdentity: before, expectedRows: plan.count, expectedFirstPageRows: firstPage.length };
  const starting = page.waitForResponse(response => new URL(response.url()).pathname === path);
  await page.evaluate(() => { globalThis.__workflowReuseArmed = true; });
  await page.locator(sort ? '.saved-sort-chip button' : '#filterButton').first().click();
  const response = await starting, started = await response.json();
  expect(response.ok()).toBe(true);
  report.reuse.response = started;
  report.reuse.sentOptions = response.request().postDataJSON().options;
  expect(report.reuse.sentOptions).toEqual(sort ? report.sort.sentOptions : report.filter.sentOptions);
  if (sort) expect(started.phase).toBe('cached');
  const returned = identity(sort ? started.result : started);
  report.reuse.returnedIdentity = returned;
  report.reuse.identityReused = Object.entries(before).every(([key, value]) => value === returned[key]);
  await page.waitForFunction(({ returned, count, firstPage, sourceCount }) => {
    const timing = globalThis.__workflowReuseTiming;
    if (timing.error) throw new Error(timing.error);
    const ready = state => Object.entries(returned).every(([key, value]) => (state.largeView?.[key] ?? '') === (value ?? '')) &&
      state.largeView?.active && state.largeView.state === 'ready' && state.largeView.totalFinal &&
      state.largeView.processedRows === sourceCount && state.sourceRowCount === count &&
      (count ? state.windowStart === 0 && state.windowEnd >= firstPage.length : !state.cacheRows && !state.mappingRows);
    if (!timing.end && !timing.paintPending && ready(__alphaRead())) {
      timing.paintPending = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const state = __alphaRead(firstPage.map((_, index) => index));
        if (ready(state)) {
          for (let index = 0; index < firstPage.length; index++) {
            const actual = state.records[index], expected = firstPage[index];
            if (actual.source !== expected.source || actual.values?.length !== expected.values.length ||
                expected.values.some((value, column) => actual.values[column] !== value)) {
              timing.error = `Incorrect reused first page at ordinal ${index}`;
              break;
            }
          }
          if (!timing.error) timing.end = performance.now();
        }
        timing.paintPending = false;
      }));
    }
    return Boolean(timing.end);
  }, { returned, count: plan.count, firstPage, sourceCount: spec.rows + 1 }, { timeout: Math.max(30_000, spec.queryLimitMs * 2) });
  report.reuse.timing = await page.evaluate(() => {
    globalThis.__workflowReuseArmed = false;
    return { ...__workflowReuseTiming, elapsedMs: __workflowReuseTiming.end - __workflowReuseTiming.clicked };
  });
  report.reuse.firstPageVerified = true;
  expect(report.queryStarts.slice(queryCountBefore).map(query => query.path)).toEqual([path]);
  expect(report.queryStarts.filter(query => query.path === path)).toHaveLength(2);
}

async function measureSearchReuse(page, spec, plan, report) {
  const before = identity((await snapshot(page)).largeFind.identity);
  const expected = Array.from({ length: Math.min(100, plan.count) }, (_, index) => plan.matchAt(index));
  const first = expected[0], value = first ? performanceRow(spec, first.row)[first.col] : null;
  const queryCountBefore = report.queryStarts.length;
  report.reuse = { kind: 'search', beforeIdentity: before, expectedMatches: plan.count, expectedFirstPageMatches: expected.length };
  if (plan.options.column !== undefined) {
    // An explicit Search captures the current selection, which navigation has
    // moved to a match. Restore the same column before the timed replay click.
    const state = await snapshot(page), column = plan.options.column;
    const x = state.rowNumberWidth + state.columns.slice(0, column).reduce((sum, item) => sum + item.width, 0) + 20 - state.scrollX;
    await page.locator('#grid').click({ position: { x, y: 15 } });
    report.reuse.restoredColumn = column;
    expect(report.queryStarts).toHaveLength(queryCountBefore);
  }
  const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search/start');
  await page.evaluate(() => { globalThis.__workflowReuseArmed = true; });
  await page.locator('#findButton').click();
  const response = await starting, started = await response.json();
  expect(response.ok()).toBe(true);
  report.reuse.response = started;
  report.reuse.sentOptions = response.request().postDataJSON().options;
  expect(report.reuse.sentOptions).toEqual(report.search.sentOptions);
  const returned = identity(started);
  report.reuse.returnedIdentity = returned;
  report.reuse.identityReused = Object.entries(before).every(([key, value]) => value === returned[key]);
  await page.waitForFunction(({ returned, expected, value, count, sourceCount }) => {
    const timing = globalThis.__workflowReuseTiming, first = expected[0];
    if (timing.error) throw new Error(timing.error);
    const ready = () => {
      const state = __alphaRead(first ? [first.row - 1] : [], true), search = state.largeFind;
      if (!search || !Object.entries(returned).every(([key, value]) => (search.identity[key] ?? '') === (value ?? '')) ||
          search.status.state !== 'ready' || !search.status.totalFinal || search.status.matches !== count ||
          search.status.processedRows !== sourceCount || search.page.offset !== 0 || search.page.index !== 0 ||
          search.page.matches.length !== expected.length) return false;
      for (let index = 0; index < expected.length; index++) {
        const actual = search.page.matches[index], match = expected[index];
        if (actual.row !== match.row || actual.col !== match.col || actual.viewRow !== undefined ||
            JSON.stringify(actual.ranges) !== JSON.stringify(match.ranges)) {
          timing.error = `Incorrect reused search locator at ordinal ${index}`;
          return false;
        }
      }
      return !first || (state.selected.row === first.row - 1 && state.selected.col === first.col &&
        state.records[0].source === first.row && state.records[0].values?.[first.col] === value &&
        document.body.dataset.findHighlight === first.ranges.map(range => `${first.row - 1}:${first.col}:${range.start}-${range.end}`).join(','));
    };
    if (!timing.end && !timing.paintPending && ready()) {
      timing.paintPending = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (ready()) timing.end = performance.now();
        timing.paintPending = false;
      }));
    }
    return Boolean(timing.end);
  }, { returned, expected, value, count: plan.count, sourceCount: spec.rows + 1 },
  { timeout: Math.max(30_000, spec.queryLimitMs * 2) });
  report.reuse.timing = await page.evaluate(() => {
    globalThis.__workflowReuseArmed = false;
    return { ...__workflowReuseTiming, elapsedMs: __workflowReuseTiming.end - __workflowReuseTiming.clicked };
  });
  report.reuse.firstPageVerified = true;
  expect(report.queryStarts.slice(queryCountBefore).map(query => query.path)).toEqual(['/api/search/start']);
}

async function waitSortCompletion(page, spec, plan, started) {
  await page.waitForFunction(({ count, keys, started }) => {
    if (document.body.dataset.largeSortState === 'failed') throw new Error(document.querySelector('#largeViewMessage').textContent);
    const ready = state => state.largeView?.active && state.largeView.state === 'ready' && state.largeView.totalFinal &&
      state.sourceRowCount === count && state.largeView.processedRows === count + 1 &&
      ['documentId', 'generation', 'worksheet', 'jobId'].every(key => (state.largeView[key] ?? '') === (started[key] ?? '')) &&
      state.largeView.viewVersion > started.viewVersion && state.largeView.sortKeys?.length === keys.length &&
      keys.every((key, index) => Object.entries(key).every(([name, value]) => state.largeView.sortKeys[index][name] === value)) &&
      state.windowStart === 0 && state.windowEnd >= Math.min(160, count) && !state.loadingWindow;
    const time = globalThis.__workflowTiming;
    if (!time.sortPaintPending && !time.queryEnd && ready(__alphaRead())) {
      time.sortPaintPending = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (ready(__alphaRead())) time.queryEnd = performance.now();
        time.sortPaintPending = false;
      }));
    }
    return Boolean(time.queryEnd);
  }, { count: spec.rows, keys: plan.keys, started }, { timeout: Math.max(30_000, plan.limitMs * 2) });
}

async function waitFilterCompletion(page, spec, plan, firstPage, expectedIdentity) {
  await page.waitForFunction(({ count, sourceCount, firstPage, expectedIdentity }) => {
    const time = globalThis.__workflowTiming;
    if (time.filterPageError) throw new Error(time.filterPageError);
    const current = state => state.largeView?.active && Object.entries(expectedIdentity)
      .every(([key, value]) => (state.largeView[key] ?? '') === (value ?? ''));
    const ready = state => current(state) && state.largeView.state === 'ready' && state.largeView.totalFinal &&
      state.largeView.processedRows === sourceCount && state.sourceRowCount === count &&
      (count ? state.records[0]?.source === firstPage[0].source : state.cacheRows === 0 && state.mappingRows === 0);
    const state = __alphaRead([0]);
    if (current(state) && state.largeView.state === 'failed') throw new Error(JSON.stringify(state.largeView));
    // Record final publication independently of the first-page observation.
    if (ready(state) && !time.queryEnd) time.queryEnd = performance.now();
    if (!count) return Boolean(time.queryEnd);
    const available = current(state) && state.windowStart === 0 && state.windowEnd >= firstPage.length;
    if (!time.firstFilterPagePainted && !time.filterPageMissing && !time.filterPaintPending &&
        (available || (ready(state) && !state.loadingWindow))) {
      time.filterPaintPending = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const painted = __alphaRead(firstPage.map((_, index) => index));
        if (current(painted) && painted.windowStart === 0 && painted.windowEnd >= firstPage.length) {
          for (let index = 0; index < firstPage.length; index++) {
            const actual = painted.records[index], expected = firstPage[index];
            if (actual.source !== expected.source || actual.values?.length !== expected.values.length ||
                expected.values.some((value, column) => actual.values[column] !== value)) {
              time.filterPageError = `Incorrect first filter page at ordinal ${index}`;
              break;
            }
          }
          if (!time.filterPageError) {
            time.firstFilterPagePainted = performance.now();
            time.firstFilterPageStatus = { rows: painted.largeView.rows, processedRows: painted.largeView.processedRows,
              totalFinal: painted.largeView.totalFinal, windowStart: painted.windowStart, windowEnd: painted.windowEnd };
          }
        } else if (ready(painted) && !painted.loadingWindow) {
          time.filterPageMissing = true;
          time.finalFilterWindow = { start: painted.windowStart, end: painted.windowEnd, cachedRows: painted.cacheRows };
        }
        time.filterPaintPending = false;
      }));
    }
    return Boolean(time.queryEnd && (time.firstFilterPagePainted || time.filterPageMissing));
  }, { count: plan.count, sourceCount: spec.rows + 1, firstPage, expectedIdentity },
  { timeout: Math.max(30_000, spec.queryLimitMs * 2) });
}

async function verifySearch(server, current, spec, plan) {
  const digest = createHash('sha256'), coordinates = createHash('sha256'), size = Buffer.alloc(8);
  for (let offset = 0; ; offset = Math.min(plan.count, offset + 200)) {
    const response = await fetch(`${server.url}/api/search/page`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...current.identity, offset, limit: 200 }) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(identity(result.status), identity(current.identity));
    assert.equal(result.status.totalFinal, true);
    assert.equal(result.status.matches, plan.count);
    assert.equal(result.status.processedRows, spec.rows + 1);
    assert.equal(result.offset, offset);
    const expected = Array.from({ length: Math.min(200, plan.count - offset) }, (_, index) => plan.matchAt(offset + index));
    assert.deepEqual((result.matches ?? []).map(({ row, col, ranges }) => ({ row, col, ranges })), expected);
    assert.ok((result.matches ?? []).every(match => match.viewRow === undefined));
    for (const match of expected) {
      size.writeBigUInt64LE(BigInt(match.row)); digest.update(size);
      coordinates.update(JSON.stringify(match)).update('\n');
    }
    // Always request exact EOF as well, including a non-page-aligned final page.
    if (offset === plan.count) break;
  }
  return { allMatches: true, matches: plan.count, sourceRowsSHA256: digest.digest('hex'),
    coordinatesSHA256: coordinates.digest('hex'), exactEOF: true };
}

async function waitSearchMatch(page, spec, match, recordTiming = false) {
  await page.waitForFunction(({ match, value, recordTiming }) => {
    const valid = () => {
      const state = __alphaRead([match.row - 1]);
      if (document.body.dataset.largeFindState === 'failed') throw new Error('search failed');
      return state.largeFind?.status?.matches > 0 && state.selected.row === match.row - 1 && state.selected.col === match.col &&
        state.records[0].source === match.row && state.records[0].values?.[match.col] === value &&
        document.body.dataset.findHighlight === match.ranges.map(range => `${match.row - 1}:${match.col}:${range.start}-${range.end}`).join(',');
    };
    if (!valid()) return false;
    if (!recordTiming) return true;
    const timing = globalThis.__workflowTiming;
    if (!timing.firstMatchPending) {
      timing.firstMatchPending = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (valid()) timing.firstMatchPainted = performance.now();
        else timing.firstMatchPending = false;
      }));
    }
    return timing.firstMatchPainted > 0;
  }, { match, value: performanceRow(spec, match.row)[match.col], recordTiming }, { timeout: Math.max(30_000, spec.queryLimitMs * 2) });
}

// This is not the complete LQP matrix. Every action
// gets its own fresh server/context; result oracles never prepare the timed source.
for (const spec of performanceFixtures) for (const method of ['path', 'chooser']) {
  for (const action of [...searchActions, ...filterActions, ...sortActions]) for (let run = 1; run <= 3; run++) {
    test(`${spec.label} ${method} ${action} first use run ${run}`, async ({ page, request, server, serverLaunch, browser }, info) => {
      const plan = action.startsWith('search-') ? searchWorkload(spec, action) : null;
      const filterPlan = action.startsWith('filter-') ? filterWorkload(spec, action) : null;
      const sortPlan = action.startsWith('sort-') ? sortWorkload(spec, action) : null;
      // User-approved full C10 validation budget; the query gate stays 180 seconds.
      if (spec.name === 'C10' && sortPlan) test.setTimeout(3_600_000);
      const firstFilterPage = filterPlan ? Array.from({ length: filterPlan.firstPageSize }, (_, ordinal) => {
        const source = filterPlan.sourceAt(ordinal);
        return { source, values: performanceRow(spec, source) };
      }) : [];
      const source = resolve(spec.path), before = await stat(source);
      expect(before.size).toBe(spec.bytes);
      if (spec.format === 'xlsx') {
        const oracle = JSON.parse(await readFile(resolve(`.cache/large-workflows/${spec.name}-oracle.json`)));
        expect(oracle.sourceSHA256).toBe(spec.sha256);
      }
      const report = { acceptance: false, fixture: spec, method, action, run, firstRun: run === 1,
        scope: 'LQP-01/02/03/04 first use plus LQP-05 filter/sort windows and exact-current-query reuse; full resource/lifecycle gates remain pending',
        timing: 'Browser open event to painted correct data and selection; query first-use starts at that selection, includes UI entry, preparation and publication; complete oracle reads follow timing.',
        sourceVerification: 'No source pre-hash or pre-scan; frozen hash checked after measurement. OS cache is not flushed or claimed cold.',
        executable, binarySHA256: await sha256(executable), buildInfo: execFileSync('go', ['version', '-m', executable], { encoding: 'utf8' }),
        harnessSHA256: {}, webSHA256: {}, transport: { blocks: 0, bytes: 0, maxBlock: 0, legacyUploads: 0,
          measurement: 'Actual request Content-Length headers plus server received-byte/sealed status; no body interception' },
        search: plan ? { query: plan.query, options: plan.options, expectedMatches: plan.count } : null,
        filter: filterPlan ? { query: filterPlan.query, expectedRows: filterPlan.count, firstPageSize: filterPlan.firstPageSize,
          firstPageLimitMs: filterPlan.firstPageLimitMs, firstPageScope: filterPlan.firstPageScope } : null,
        sort: sortPlan ? { keys: sortPlan.keys, expectedRows: sortPlan.count, limitMs: sortPlan.limitMs,
          submission: 'one normal saved-sort Apply after first screen; semantic keys imported before opening the timed source' } : null,
        queryStarts: [], testTimeoutMs: info.timeout, scratchEnvironment: { ...serverLaunch.env },
        hostEnvironment: {}, cleanupErrors: [], phaseEvents: [], networkEvents: [] };
      let stage = 'setup';
      const markPhase = next => {
        stage = next;
        report.phaseEvents.push({ phase: stage, observedAt: new Date().toISOString(), timeMs: performance.now() });
      };
      const networkEvent = event => {
        const observation = { phase: stage, observedAt: new Date().toISOString(), timeMs: performance.now(), ...event };
        report.networkEvents.push(observation);
        if (event.error !== 'net::ERR_ABORTED') console.log(`browser-network-event ${JSON.stringify(observation)}`);
      };
      page.on('requestfailed', request => networkEvent({ kind: 'requestfailed', url: request.url(),
        method: request.method(), resourceType: request.resourceType(), error: request.failure()?.errorText }));
      page.on('console', message => {
        if (message.type() === 'error') networkEvent({ kind: 'console', error: message.text(), location: message.location() });
      });
      for (const path of ['tests/ui/large-workflows-perf.spec.mjs', 'tests/ui/large-read-perf-helpers.mjs',
        'tests/ui/rss-sampler.c', 'tests/ui/rss-sampler.mjs',
        'tests/large-workflows/rss-highwater.c', 'tests/large-workflows/rss-highwater-observer.mjs',
        'tests/ui/helpers.mjs', 'tests/large-workflows/composition-oracle.mjs', 'tests/large-workflows/performance-oracle.mjs',
        'tests/large-workflows/workbook-manifests.json', 'tests/large-workflows/prepared-window-oracle.mjs',
        'tests/large-workflows/source-transfer-oracle.mjs']) report.harnessSHA256[path] = await sha256(path);
      for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
        report.webSHA256[path] = await sha256(path);
      }
      const transfers = [], blockPaths = new Set();
      report.transport.uploadedBlocks = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path === '/api/upload-open') report.transport.legacyUploads++;
        if (/^\/api\/(search|filter|sort)\/start$/.test(path)) report.queryStarts.push({ path, body: request.postDataJSON() });
      });
      page.on('requestfinished', request => {
        const path = new URL(request.url()).pathname;
        const block = path.match(/^\/api\/sources\/([^/]+)\/blocks\/(\d+)$/);
        if (block) transfers.push(request.allHeaders().then(async headers => {
          const bytes = Number(headers['content-length']);
          assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 4 * 1024 * 1024, 'actual bounded request Content-Length');
          assert.equal((await request.response()).ok(), true, 'block upload succeeded');
          assert.equal(blockPaths.has(path), false, 'duplicate source block');
          blockPaths.add(path);
          report.transport.blocks++; report.transport.bytes += bytes;
          report.transport.maxBlock = Math.max(report.transport.maxBlock, bytes);
          report.transport.uploadedBlocks.push({ sourceId: decodeURIComponent(block[1]), block: Number(block[2]), bytes });
        }));
      });
      await page.addInitScript(({ marker, sheet }) => {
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
          if (event.target.closest?.('#findButton, #filterButton, .saved-sort-chip button') && globalThis.__workflowTiming?.interactiveEnd) {
            if (globalThis.__workflowReuseArmed) globalThis.__workflowReuseTiming = { clicked: performance.now() };
            else globalThis.__workflowTiming.submitted = performance.now();
          }
        }, true);
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function(...args) {
          const result = fillText.apply(this, args), timing = globalThis.__workflowTiming;
          if (this.canvas.id === 'grid' && args[0] === marker && timing && !timing.paintPending &&
              (!sheet || document.body.dataset.workbookSheet === sheet)) {
            timing.paintPending = true;
            requestAnimationFrame(() => requestAnimationFrame(() => { timing.painted = performance.now(); }));
          }
          return result;
        };
      }, { marker: performanceRow(spec, 1)[1], sheet: spec.sheet });
      markPhase('startup');
      await page.goto('/');
      await page.evaluate(() => document.fonts.ready);
      // Keep the injected read-only observer, but disable Chromium's all-request
      // interception before uploading: even unmatched Blob bodies otherwise cross CDP.
      await page.unrouteAll({ behavior: 'wait' });
      report.requestInterceptionDuringMeasurement = false;
      const small = await openFile(page, await fixture(info, 'performance-small.csv', 'id,note\n1,small\n'));
      if (sortPlan) {
        await command(page, 'view.importSavedSets');
        await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
          sorts: [{ name: action, keys: sortPlan.keys, stable: true }] }));
        await page.locator('#applySavedViewImportButton').click();
        await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
        await clickControl(page, '#gridTabButton');
        expect(report.queryStarts).toEqual([]);
      }
      const renderer = await pageRenderer(browser, page, info.outputPath('renderer-before.json'));
      report.renderer = renderer;
      report.processes = { workerPid: process.pid, serverPid: server.pid, rendererPid: renderer.pid };
      let memory, scratch;
      try {
        report.hostEnvironment.before = captureBenchmarkEnvironment();
        memory = await startMemorySampling(page, server, renderer.pid, 25, { kernelHighwater: true });
        scratch = await startScratchSampler(serverLaunch.env.TMPDIR);
        markPhase('opening');
        console.log(`${spec.label}/${method}/${action}/${run}: opening`);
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
        if (spec.sheetIndex > 0) {
          await page.locator('#workbookSheetSelect').selectOption({ label: spec.sheet });
          await page.waitForFunction(sheet => document.body.dataset.workbookSheet === sheet, spec.sheet);
        }
        await page.waitForFunction(() => globalThis.__workflowTiming?.painted > 0, null, { timeout: 30_000 });
        const active = await snapshot(page, [0]);
        expect(active.records[0].values).toEqual(performanceRow(spec, 1));
        report.selectedSource = { documentId: active.documentId, generation: active.largeRead.generation, worksheet: spec.sheet ?? null };
        await cell(page, 0, 1);
        expect((await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
        expect(await populatedPixels(page)).toBeGreaterThan(10);
        await page.evaluate(() => { globalThis.__workflowTiming.interactiveEnd = performance.now(); });
        markPhase('first-use');

        if (plan?.options.column !== undefined) {
          const state = await snapshot(page), column = plan.options.column;
          const x = state.rowNumberWidth + state.columns.slice(0, column).reduce((sum, item) => sum + item.width, 0) + 20 - state.scrollX;
          await page.locator('#grid').click({ position: { x, y: 15 } });
        }
        if (!sortPlan) await page.keyboard.press('ControlOrMeta+f');
        if (plan) {
          for (const [name, desired] of [['Case', plan.options.caseSensitive], ['Whole', plan.options.wholeCell], ['Selection', plan.options.column !== undefined]]) {
            const control = page.locator(`#find${name}Button`);
            if ((await control.getAttribute('aria-pressed') === 'true') !== Boolean(desired)) await control.click();
          }
          await page.locator('#commandInput').fill(plan.query);
          const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/search/start' &&
            response.request().postDataJSON().options.query === plan.query);
          await page.locator('#commandInput').press('Enter');
          const response = await starting;
          expect(response.ok()).toBe(true);
          const options = response.request().postDataJSON().options;
          expect(options.query).toBe(plan.query);
          for (const [key, value] of Object.entries(plan.options)) expect(options[key]).toBe(value);
          expect(options.regex).toBe(false);
          expect(options.scope).toBe('view');
          report.search.sentOptions = options;
          if (plan.count) await waitSearchMatch(page, spec, plan.matchAt(0), true);
          await page.waitForFunction(({ count, rows }) => {
            const state = __alphaRead();
            if (document.body.dataset.largeFindState === 'failed') throw new Error('search failed');
            if (document.body.dataset.largeFindState !== 'ready' || document.body.dataset.largeFindFinal !== 'true' ||
                state.largeFind?.status?.state !== 'ready' || !state.largeFind.status.totalFinal ||
                state.largeFind.status.matches !== count || state.largeFind.status.processedRows !== rows + 1) return false;
            globalThis.__workflowTiming.queryEnd = performance.now();
            return true;
          }, { count: plan.count, rows: spec.rows }, { timeout: Math.max(30_000, spec.queryLimitMs * 2) });
        } else if (filterPlan) {
          await page.locator('#commandInput').fill(filterPlan.query);
          const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/filter/start');
          await page.locator('#filterButton').click();
          const response = await starting;
          expect(response.ok()).toBe(true);
          const options = response.request().postDataJSON().options;
          expect(options.mode).toBe('sql');
          expect(`where ${options.expression}`).toBe(filterPlan.query);
          report.filter.sentOptions = options;
          report.filter.identity = identity(await response.json());
          expect(report.filter.identity.documentId).toBe(opened.documentId);
          expect(report.filter.identity.generation).toBe(report.selectedSource.generation);
          expect(report.filter.identity.worksheet || '').toBe(spec.worksheetPath || '');
          await waitFilterCompletion(page, spec, filterPlan, firstFilterPage, report.filter.identity);
        } else {
          const starting = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sort/start');
          await page.locator('.saved-sort-chip button').first().click();
          const response = await starting;
          expect(response.ok()).toBe(true);
          const options = response.request().postDataJSON().options, started = await response.json();
          expect(options.filter).toBeUndefined();
          expect(options.keys.map(({ column, mode, descending }) => ({ column, mode, descending }))).toEqual(sortPlan.keys);
          expect(report.queryStarts).toHaveLength(1);
          expect(report.queryStarts[0].path).toBe('/api/sort/start');
          expect(started.phase).not.toBe('cached');
          report.sort.sentOptions = options;
          report.sort.identity = identity(started);
          expect(started.documentId).toBe(opened.documentId);
          expect(started.generation).toBe(report.selectedSource.generation);
          expect(started.worksheet || '').toBe(spec.worksheetPath || '');
          await waitSortCompletion(page, spec, sortPlan, report.sort.identity);
        }
        report.times = await page.evaluate(() => {
          const time = globalThis.__workflowTiming;
          return { ...time, firstScreenMs: time.interactiveEnd - time.openStart, firstPaintMs: time.painted - time.openStart,
            firstUseMs: time.queryEnd - time.interactiveEnd, submittedMs: time.queryEnd - time.submitted,
            dispatchGapMs: time.submitted - time.interactiveEnd,
            firstHitMs: time.firstMatchPainted ? time.firstMatchPainted - time.submitted : null,
            firstHitFromScreenMs: time.firstMatchPainted ? time.firstMatchPainted - time.interactiveEnd : null,
            firstFilterPageMs: time.firstFilterPagePainted ? time.firstFilterPagePainted - time.submitted : null,
            firstFilterPageFromScreenMs: time.firstFilterPagePainted ? time.firstFilterPagePainted - time.interactiveEnd : null };
        });
        console.log(`${spec.label}/${method}/${action}/${run}: ${JSON.stringify(report.times)}`);
        expect(report.times.submitted).toBeGreaterThan(report.times.interactiveEnd);
        const verificationStarted = performance.now();
        if (plan) {
          // Typing may start a debounced job before Enter replaces it. Verify the
          // final job selected by the UI, not a superseded first start response.
          const current = (await snapshot(page)).largeFind;
          expect(current.identity.documentId).toBe(opened.documentId);
          expect(current.identity.generation).toBe(report.selectedSource.generation);
          expect(current.identity.worksheet || '').toBe(spec.worksheetPath || '');
          report.searchIdentity = current.identity;
          markPhase('full-result-oracle');
          report.oracle = await verifySearch(server, current, spec, plan);
          report.oracleMs = performance.now() - verificationStarted;
          if (plan.count > 10000) {
            await page.locator('#findPrevButton').click();
            await waitSearchMatch(page, spec, plan.matchAt(plan.count - 1));
            await expect(page.locator('#findMatchCount')).toHaveText(`${plan.count.toLocaleString('en-US')}/${plan.count.toLocaleString('en-US')}`);
            await page.locator('#findNextButton').click();
            await waitSearchMatch(page, spec, plan.matchAt(0));
            await expect(page.locator('#findMatchCount')).toHaveText(`1/${plan.count.toLocaleString('en-US')}`);
            report.navigation = { lastOrdinal: plan.count - 1, wrapToFirst: true };
          }
          markPhase('query-reuse');
          await measureSearchReuse(page, spec, plan, report);
        } else if (filterPlan) {
          markPhase('prepared-windows');
          report.preparedWindows = await measurePreparedWindows(page, server, spec, filterPlan);
          markPhase('full-result-oracle');
          const fullOracleStarted = performance.now();
          report.oracle = await verifyView(page, server, spec, filterPlan);
          report.oracleMs = performance.now() - fullOracleStarted;
          markPhase('query-reuse');
          await measureViewReuse(page, spec, filterPlan, false, report);
        } else {
          markPhase('sort-oracle-preparation');
          const oracle = sortPlan.prepareOracle();
          report.sort.oraclePreparationMs = performance.now() - verificationStarted;
          report.sort.oracleRetainedRowIDs = oracle.retainedRowIDs;
          report.sort.oracleGroupCount = oracle.groupCount;
          const firstPage = await snapshot(page, Array.from({ length: Math.min(160, oracle.count) }, (_, index) => index));
          firstPage.records.forEach((record, index) => {
            const source = oracle.sourceAt(index);
            expect(record.source).toBe(source);
            expect(record.values).toEqual(performanceRow(spec, source));
          });
          report.sort.firstPageVerified = true;
          markPhase('prepared-windows');
          report.preparedWindows = await measurePreparedWindows(page, server, spec, oracle);
          await recordPerformance(info, `${spec.label}-${method}-${action}-${run}-before-oracle`, browser,
            { ...report, checkpointOnly: true, completion: 'incomplete; full oracle, reuse and resources pending' });
          markPhase('full-result-oracle');
          const fullOracleStarted = performance.now();
          report.oracle = await verifyView(page, server, spec, oracle, async progress => {
            report.oracleProgress = progress;
            await appendFile(info.outputPath('oracle-progress.jsonl'), JSON.stringify(progress) + '\n');
            console.log(`${spec.label}/${method}/${action}/${run}: oracle ${progress.verifiedRows}/${progress.expectedRows}, EOF=${progress.exactEOF}`);
          });
          if (spec.format === 'xlsx') {
            const frozen = workbookManifests[spec.name].actions[action === 'sort-one-key' ? 'sort1' : 'sort3'];
            expect(report.oracle.rows).toBe(frozen.rows);
            expect(report.oracle.sourceRowsSHA256).toBe(frozen.sourceRowsSHA256);
          }
          expect(report.queryStarts).toHaveLength(1);
          report.oracleMs = performance.now() - fullOracleStarted;
          markPhase('query-reuse');
          await measureViewReuse(page, spec, oracle, true, report);
        }
        markPhase('companion-tab');
        report.maxObservedCachedRows = (await snapshot(page)).cacheRows;
        await page.screenshot({ path: info.outputPath('query-complete.png') });
        await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
        await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
        await editCell(page, 0, 1, 'editable alongside query');
        report.smallTabEditable = true;
        expect((await pageRenderer(browser, page, info.outputPath('renderer-after.json'))).pid).toBe(renderer.pid);
        markPhase('transfer-verification');
        await Promise.all(transfers);
        expect(report.transport.legacyUploads).toBe(0);
        if (method === 'chooser') {
          const status = await request.get(`/api/sources/${opened.sourceId}`);
          try {
            expect(status.ok()).toBe(true);
            report.transport.serverSource = await status.json();
            report.transport.verification = verifySourceTransfer({ sourceId: opened.sourceId, sourceBytes: spec.bytes,
              partialWorkbook: spec.format === 'xlsx' && workbookManifests[spec.name].manifest.sheets.length > 1 }, report.transport);
          } finally { await status.dispose(); }
        }
        expect(report.transport.maxBlock).toBeLessThanOrEqual(4 * 1024 * 1024);
      } catch (error) {
        report.failure = String(error);
        try {
          report.failureState = await page.evaluate(() => ({
            state: globalThis.__alphaRead?.([globalThis.__alphaRead?.().selected.row ?? 0]),
            timing: globalThis.__workflowTiming, highlight: document.body.dataset.findHighlight,
            query: document.querySelector('#commandInput')?.value,
          }));
          await page.screenshot({ path: info.outputPath('query-failed.png'), timeout: 5000 });
        } catch (diagnosticError) { report.diagnosticError = String(diagnosticError); }
        throw error;
      } finally {
        for (const [name, cleanup] of [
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
          ['scratch', async () => { if (scratch) report.scratch = await scratch.stop(); }],
          ['hostEnvironment', async () => { report.hostEnvironment.after = captureBenchmarkEnvironment(); }],
        ]) {
          markPhase(`cleanup-${name}`);
          try { await cleanup(); } catch (error) { report.cleanupErrors.push({ name, error: String(error) }); }
        }
        markPhase('source-verification');
        report.sourceSHA256After = await sha256(source);
        report.sourceStatUnchanged = before.mtimeMs === (await stat(source)).mtimeMs;
        report.ownedScratchAfterClose = await readdir(serverLaunch.env.TMPDIR);
        markPhase('reporting');
        report.transportErrors = report.networkEvents.filter(event =>
          event.kind === 'console' || event.error !== 'net::ERR_ABORTED');
        await recordPerformance(info, `${spec.label}-${method}-${action}-${run}`, browser, report);
      }
      expect(report.cleanupErrors).toEqual([]);
      expect(report.transportErrors, 'no console or non-abort transport errors').toEqual([]);
      expect(report.sourceSHA256After).toBe(spec.sha256);
      expect(report.sourceStatUnchanged).toBe(true);
      expect(report.ownedScratchAfterClose).toEqual([]);
      if (report.preparedWindows?.applicable) {
        expect.soft(report.preparedWindows.p95Ms, 'LQP-05 200 prepared 160-row windows').toBeLessThan(100);
      }
      if (report.reuse) {
        expect.soft(report.reuse.identityReused, 'reuse the already fully verified immutable query result').toBe(true);
        expect(report.reuse.firstPageVerified).toBe(true);
        expect(report.reuse.timing.elapsedMs).toBeGreaterThan(0);
        expect.soft(report.reuse.timing.elapsedMs, 'LQP-05 identical-query first page').toBeLessThan(200);
      }
      expect.soft(report.times.firstScreenMs, 'LQP-01 first screen').toBeLessThan(spec.firstScreenLimitMs);
      expect.soft(report.times.firstUseMs, 'LQP-02/03/04 first use, including UI entry').toBeLessThan(sortPlan?.limitMs ?? spec.queryLimitMs);
      if (action === 'search-prefix') {
        expect(report.times.firstHitFromScreenMs).toBeGreaterThan(0);
        expect.soft(report.times.firstHitFromScreenMs, 'LQP-02 painted prefix hit, including UI entry').toBeLessThan(spec.prefixLimitMs);
      }
      if (filterPlan?.count) {
        expect.soft(report.times.filterPageMissing ?? false, 'complete first filter page delivered to the grid').toBe(false);
        expect.soft(report.times.firstFilterPageFromScreenMs, 'first filter page is painted').toBeGreaterThan(0);
        if (filterPlan.firstPageLimitMs !== null && report.times.firstFilterPageFromScreenMs !== null) {
          expect.soft(report.times.firstFilterPageFromScreenMs, 'LQP-03 painted first 160-row page, including UI entry')
            .toBeLessThan(filterPlan.firstPageLimitMs);
        }
      }
      const coveredPhases = ['opening', 'first-use', 'query-reuse', 'companion-tab',
        'transfer-verification', 'cleanup-documents', 'cleanup-scratch-drain', 'cleanup-renderer-lifetime', 'cleanup-memory'];
      expect(report.memory.kernelHighwaterError).toBeUndefined();
      expect(report.scratchDrain.empty).toBe(true);
      validateHighwaterCoverage(report.memory.kernelHighwater, [...coveredPhases.map(phase => {
        const event = report.phaseEvents.find(event => event.phase === phase);
        expect(event, `missing observed phase ${phase}`).toBeTruthy();
        return event.timeMs;
      }), report.scratchDrain.completedTimeMs]);
      expect.soft(report.memory.maxSampleDurationMs).toBeLessThanOrEqual(100);
      expect.soft(report.memory.kernelHighwater.serverIncreaseBytes).toBeLessThanOrEqual(1024 ** 3);
      expect.soft(report.memory.kernelHighwater.rendererIncreaseBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
      expect(report.maxObservedCachedRows).toBeLessThanOrEqual(4096);
    });
  }
}
