import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, snapshot, populatedPixels,
  editCell, command, clickControl } from './helpers.mjs';
import { recordPerformance, closeTestDocuments, captureBenchmarkEnvironment } from './large-read-perf-helpers.mjs';
import { performanceFixtures, performanceRow, sortWorkload, searchWorkload, filterWorkload } from '../large-workflows/performance-oracle.mjs';
import { readDescriptors, descriptorsWithin } from '../large-workflows/owned-descriptors.mjs';
import { cancellationWorkloads } from '../large-workflows/cancellation-workloads.mjs';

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
    const scratch = await mkdtemp(join(parent, 'cancellation-scratch-'));
    try {
      await use({ executable: binary, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch, ...(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT ? { SQLITE_TMPDIR: scratch } : {}) }, verifyCleanExit: true });
    } finally {
      expect(await readdir(scratch), 'owned scratch after server shutdown').toEqual([]);
      await rmdir(scratch);
    }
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
for (const [label, action] of cancellationWorkloads) for (const method of ['path', 'chooser']) for (let run = 1; run <= 3; run++) {
  test(`${label} ${method} ${action} cancellation run ${run}`, async ({ page, request, server, serverLaunch, browser }, info) => {
    const spec = performanceFixtures.find(item => item.label === label);
    assert.ok(spec);
    const source = resolve(spec.path), before = await stat(source), root = serverLaunch.env.TMPDIR;
    expect(before.size).toBe(spec.bytes);
    const preparing = action === 'prepare', sorting = action.startsWith('sort-'), searching = action === 'search', filtering = action === 'filter';
    const retaining = searching || filtering, phase = sorting ? action.slice('sort-'.length) : null;
    const kind = sorting ? 'sort' : action, statusRoute = filtering ? '/api/view/status' : `/api/${kind}/status`;
    const keys = sorting ? sortWorkload(spec, 'sort-three-key').keys : null;
    const search = searching ? searchWorkload(spec, 'search-many') : null;
    const filter = filtering ? filterWorkload(spec, 'filter-fifty-percent') : null;
    let sourceHandlesPath = source;
    const report = { acceptance: false, scope: 'Natural cancellation timing and retained uncached windows; not full LQP-06/LQ-10/LQP-08 or desktop responsiveness acceptance',
      fixture: spec, action, run, method, limitMs: 1000,
      timing: 'Node monotonic clock before actual Cancel click through joined API response, UI state and lsof/owned-directory release evidence; includes observation overhead',
      sourceVerification: 'No source pre-hash or pre-scan; frozen source hash checked after timing and close',
      executable: binary, binarySHA256: await sha256(binary),
      buildInfo: execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' }),
      workerPid: process.pid, serverPid: server.pid, scratchRoot: root,
      harnessSHA256: {}, webSHA256: {}, hostEnvironment: {}, queryStarts: [], cleanupErrors: [],
      phaseEvents: [], networkEvents: [] };
    report.serverScratchEnvironment = serverLaunch.env;
    report.scratchFilesystemDevice = (await stat(root)).dev;
    if (process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT) report.storageEnvelopeParent = await realpath(process.env.OPENCSV_WORKFLOW_SCRATCH_PARENT);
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
    for (const path of ['tests/ui/large-workflows-cancel.spec.mjs', 'tests/ui/helpers.mjs',
      'tests/ui/large-read-perf-helpers.mjs', 'tests/large-workflows/owned-descriptors.mjs',
      'tests/large-workflows/cancellation-workloads.mjs',
      'tests/large-workflows/performance-oracle.mjs', 'tests/large-workflows/composition-oracle.mjs',
      'tests/large-workflows/workbook-manifests.json']) report.harnessSHA256[path] = await sha256(path);
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
      report.webSHA256[path] = await sha256(path);
    }
    try {
      markPhase('startup');
      report.hostEnvironment.before = captureBenchmarkEnvironment();
      report.runtimeBefore = await status(server, '/api/debug/memory');
      expect(report.runtimeBefore.runtime.gcPercent).toBe(400);
      await page.goto('/');
      await page.evaluate(() => document.fonts.ready);
      await page.unrouteAll({ behavior: 'wait' });
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (/^\/api\/(search|filter|sort)\/start$/.test(path)) report.queryStarts.push({ path, body: request.postDataJSON() });
      });
      const small = await openFile(page, await fixture(info, 'cancellation-companion.csv', 'id,note\n1,small\n'));
      if (keys) {
        await command(page, 'view.importSavedSets');
        await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
          sorts: [{ name: 'cancellation-three-key', keys, stable: true }] }));
        await page.locator('#applySavedViewImportButton').click();
        await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
        await clickControl(page, '#gridTabButton');
      }
      console.log(`${label}/${method}/${action}/${run}: opening`);
      markPhase('opening');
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
        expect(opened.sourceId).toBeTruthy();
        const roots = (await readdir(root)).filter(name => name.startsWith('opencsv-source-'));
        expect(roots).toHaveLength(1);
        sourceHandlesPath = join(root, roots[0]);
        report.sourceOwner = JSON.parse(await readFile(join(sourceHandlesPath, 'owner.json')));
        expect(report.sourceOwner).toEqual({ version: 1, id: opened.sourceId, size: spec.bytes });
      }
      expect(opened.largeRead).toBeTruthy();
      report.opened = { documentId: opened.documentId, sourceId: opened.sourceId, largeRead: opened.largeRead };
      report.sourceHandlesPath = sourceHandlesPath;
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(performanceRow(spec, 1));
      await cell(page, 0, 1);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      const readStatus = () => status(server, `/api/index-status?id=${opened.documentId}`);
      let query;
      markPhase(preparing ? 'preparing' : 'starting-query');
      if (preparing) {
        await expect.poll(async () => {
          report.observedStatus = await readStatus();
          expect(report.observedStatus.state).toBe('indexing');
          return report.observedStatus.availableRows;
        }, { intervals: [10, 25, 50] }).toBeGreaterThan(1000);
      } else {
        if (retaining) {
          if (searching) {
            const state = await snapshot(page), column = search.options.column ?? 1;
            const x = state.rowNumberWidth + state.columns.slice(0, column).reduce((sum, item) => sum + item.width, 0) + 20 - state.scrollX;
            await page.locator('#grid').click({ position: { x, y: 15 } });
          }
          await page.keyboard.press(filtering ? 'ControlOrMeta+Shift+f' : 'ControlOrMeta+f');
          if (search) for (const [name, desired] of [['Case', search.options.caseSensitive], ['Whole', search.options.wholeCell], ['Selection', search.options.column !== undefined]]) {
            const control = page.locator(`#find${name}Button`);
            if ((await control.getAttribute('aria-pressed') === 'true') !== Boolean(desired)) await control.click();
          }
          await page.locator('#commandInput').fill((search || filter).query);
        }
        const starting = page.waitForResponse(response => new URL(response.url()).pathname === `/api/${kind}/start`);
        if (sorting) await page.locator('.saved-sort-chip button').first().click();
        else if (searching) await page.locator('#commandInput').press('Enter');
        else await page.locator('#filterButton').click();
        const response = await starting;
        expect(response.ok()).toBe(true);
        report.sentOptions = response.request().postDataJSON().options;
        if (sorting) expect(report.sentOptions.keys.map(({ column, mode, descending }) => ({ column, mode, descending }))).toEqual(keys);
        if (searching) {
          expect(report.sentOptions.query).toBe(search.query);
          for (const [key, value] of Object.entries(search.options)) expect(report.sentOptions[key]).toBe(value);
          expect(report.sentOptions.scope).toBe('view');
          expect(report.sentOptions.regex).toBe(false);
        }
        if (filtering) {
          expect(report.sentOptions.mode).toBe('sql');
          expect(`where ${report.sentOptions.expression}`).toBe(filter.query);
        }
        query = identity(await response.json());
        expect(query.documentId).toBe(opened.documentId);
        report.queryIdentity = query;
        markPhase('running-query');
        await expect.poll(async () => {
          report.observedStatus = await status(server, statusRoute, query);
          expect(report.observedStatus.state, 'must cancel a running job, not completed work').toBe('running');
          return (!sorting || report.observedStatus.phase === phase) && report.observedStatus.processedRows >= (label === 'C10' ? 2_000_000 : 100_000) &&
            (!retaining || (searching ? report.observedStatus.matches : report.observedStatus.rows) > 1000);
        }, { timeout: 240_000, intervals: [25, 50, 100] }).toBe(true);
      }
      const prefix = preparing ? 'opencsv-strings-' : sorting ? 'opencsv-native-view-' : 'opencsv-row-log-';
      await expect.poll(async () => {
        report.beforeCancel = await observeOwned(server, root, sourceHandlesPath);
        if (label !== 'C10' || !sorting) return true;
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
      if (label === 'C10' && sorting) expect(report.targetDescriptors.length, 'real native spill handles').toBeGreaterThan(0);
      if (retaining) {
        expect(report.targetRoots).toHaveLength(1);
        expect(report.targetDescriptors.map(entry => entry.access).sort()).toEqual(['r', 'w']);
        expect(report.targetDescriptors.every(entry => basename(entry.path) === 'ids.bin')).toBe(true);
      }
      if (method === 'chooser') {
        expect(report.beforeCancel.sourceEntries.map(entry => basename(entry.path)).sort()).toEqual(['available', 'data']);
        expect(report.beforeCancel.sourceEntries.every(entry => entry.access === 'u')).toBe(true);
        expect(descriptorsWithin((await readDescriptors(server.pid)).entries, source)).toEqual([]);
      }
      report.immediatelyBeforeCancel = preparing ? await readStatus() : await status(server, statusRoute, query);
      expect(report.immediatelyBeforeCancel.state).toBe(preparing ? 'indexing' : 'running');
      if (sorting) expect(report.immediatelyBeforeCancel.phase).toBe(phase);
      console.log(`${label}/${method}/${action}/${run}: cancelling at ${report.immediatelyBeforeCancel.processedRows ?? report.immediatelyBeforeCancel.availableRows} rows`);
      const cancelled = page.waitForResponse(response => new URL(response.url()).pathname === (preparing ? '/api/index-cancel' : `/api/${kind}/cancel`));
      markPhase('cancelling');
      const began = performance.now();
      await page.locator(preparing ? '#cancelIndexButton' : searching ? '#cancelFindButton' : '#cancelLargeViewButton').click();
      const response = await cancelled;
      expect(response.ok()).toBe(true);
      report.cancelResponse = await response.json();
      report.joinedResponseMs = performance.now() - began;
      expect(report.cancelResponse.state).toBe('cancelled');
      if (!preparing) {
        expect(identity(report.cancelResponse)).toEqual(query);
        if (sorting) {
          expect(report.cancelResponse.phase).toBe(phase);
          await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', '');
        } else {
          await expect.poll(async () => {
            const current = await snapshot(page);
            return (searching ? current.largeFind.status : current.largeView).state;
          }, { intervals: [10] }).toBe('cancelled');
          expect(report.cancelResponse.totalFinal).toBe(false);
        }
      } else await expect.poll(async () => (await snapshot(page)).largeRead.state, { intervals: [10] }).toBe('cancelled');
      report.releaseObservations = [];
      await expect.poll(async () => {
        const indexStatus = await readStatus();
        const observation = await observeOwned(server, root, sourceHandlesPath);
        observation.indexStatus = indexStatus;
        observation.elapsedMs = performance.now() - began;
        report.releaseObservations.push(observation);
        const targetEntries = observation.entries.filter(entry => report.targetRoots.some(target => descriptorsWithin([entry], target).length));
        const targetsReleased = retaining
          ? targetEntries.length === 1 && targetEntries[0].access === 'r' && basename(targetEntries[0].path) === 'ids.bin'
          : !observation.directories.some(name => name.startsWith(prefix)) && !targetEntries.length;
        const sourceValid = method === 'chooser'
          ? observation.sourceEntries.length === 2 && observation.sourceEntries.every(entry => entry.access === 'u')
          : observation.sourceEntries.length <= (indexStatus.state === 'indexing' ? 1 : 0) && (!preparing || observation.sourceEntries.length === 0);
        return targetsReleased && sourceValid;
      }, { timeout: 10_000, intervals: [10] }).toBe(true);
      report.cancelToReleaseMs = performance.now() - began;
      expect(report.cancelToReleaseMs).toBeLessThan(report.limitMs);
      report.cancellationPassed = true;
      markPhase('retained-results');
      // Released producer resources must not invalidate retained results.
      const retained = await snapshot(page, Array.from({ length: 20 }, (_, index) => index));
      expect(retained.documentId).toBe(opened.documentId);
      expect(retained.largeView.active).toBe(filtering);
      if (searching) expect(identity(retained.largeFind.identity)).toEqual(query);
      if (filtering) expect(identity(retained.largeView)).toEqual(query);
      if (!searching) retained.records.forEach((record, index) => {
        const sourceRow = filtering ? filter.sourceAt(index) : index + 1;
        expect(record.source).toBe(sourceRow);
        expect(record.values).toEqual(performanceRow(spec, sourceRow));
      });
      if (preparing) {
        expect(retained.largeRead.totalRowsFinal).toBe(false);
        expect(retained.largeRead.availableRows).toBeGreaterThan(1000);
        expect(retained.largeRead.availableRows).toBeLessThan(spec.rows);
      }
      report.retainedPrefix = { rows: searching ? 0 : 20, cells: searching ? 0 : 20 * spec.columns,
        allValuesVerified: !searching, largeRead: retained.largeRead };
      // Use fresh server reads outside the browser's initial cache, after the
      // release clock has stopped. Cancelled results remain partial, not final.
      const resultRows = filtering ? report.cancelResponse.rows : retained.largeRead.availableRows;
      const start = Math.floor(resultRows / 2), count = 20;
      expect(start).toBeGreaterThan(160);
      expect(start + count).toBeLessThanOrEqual(resultRows);
      const window = filtering ? await status(server, '/api/view/window', { ...query, start, count })
        : await status(server, `/api/window?id=${opened.documentId}&generation=${retained.largeRead.generation}&start=${start}&count=${count}`);
      const sources = Array.from({ length: count }, (_, index) => filtering ? filter.sourceAt(start + index) : start + index);
      expect(window.sourceRows).toEqual(sources);
      expect(window.rows).toEqual(sources.map(sourceRow => performanceRow(spec, sourceRow)));
      expect(window.pending).toBe(false);
      expect(filtering ? identity(window.status) : window.generation).toEqual(filtering ? query : retained.largeRead.generation);
      if (preparing || filtering) expect(window.totalRowsFinal).toBe(false);
      report.retainedWindow = { start, count, sourceRows: sources, rows: window.rows, pending: window.pending,
        totalRowsFinal: window.totalRowsFinal, generation: window.generation, status: window.status };
      if (retaining) {
        // Frozen source ordinals are monotone; count the published prefix
        // independently of the application's result map.
        const plan = search || filter;
        let low = 0, high = plan.count;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          const row = searching ? search.matchAt(middle).row : filter.sourceAt(middle);
          if (row < report.cancelResponse.processedRows) low = middle + 1;
          else high = middle;
        }
        const actual = searching ? report.cancelResponse.matches : report.cancelResponse.rows;
        expect(actual).toBe(low);
        report.cancelledPrefixCount = { processedRows: report.cancelResponse.processedRows, expected: low, actual };
      }
      if (searching) {
        const offset = Math.floor(report.cancelResponse.matches / 2), limit = 20;
        expect(offset).toBeGreaterThan(200);
        const result = await status(server, '/api/search/page', { ...query, offset, limit });
        expect(result.offset).toBe(offset);
        expect(identity(result.status)).toEqual(query);
        expect(result.status.state).toBe('cancelled');
        expect(result.status.totalFinal).toBe(false);
        const expected = Array.from({ length: limit }, (_, index) => search.matchAt(offset + index));
        expect(result.matches.map(({ row, col, ranges }) => ({ row, col, ranges }))).toEqual(expected);
        expect(result.matches.every(match => match.viewRow === undefined)).toBe(true);
        report.retainedSearchPage = result;
      }
      expect(report.queryStarts.map(item => item.path)).toEqual(preparing ? [] : [`/api/${kind}/start`]);
      await page.locator(`.file-tab-row[data-document-id="${small.documentId}"] .file-button`).click();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
      await editCell(page, 0, 1, 'editable after cancellation');
      report.smallTabEditable = true;
      markPhase('closing');
      const closing = page.waitForResponse(response => new URL(response.url()).pathname === '/api/close' &&
        response.request().postDataJSON().documentId === opened.documentId);
      const closeBegan = performance.now();
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
      expect((await closing).ok()).toBe(true);
      await expect.poll(async () => {
        report.afterClose = await observeOwned(server, root, sourceHandlesPath);
        return !report.afterClose.directories.length && !report.afterClose.entries.length && !report.afterClose.sourceEntries.length;
      }, { timeout: 10_000, intervals: [10] }).toBe(true);
      report.closeToReleaseMs = performance.now() - closeBegan;
      const gone = await request.get(`/api/session?id=${opened.documentId}`);
      try { expect(gone.status()).toBe(400); expect(await gone.json()).toEqual({ error: 'document not found' }); }
      finally { await gone.dispose(); }
      if (method === 'chooser') {
        await expect.poll(async () => {
          const response = await fetch(`${server.url}/api/sources/${opened.sourceId}`);
          report.closedSource = { status: response.status, body: await response.json() };
          return response.status;
        }, { intervals: [10] }).toBe(404);
        expect(report.closedSource.body).toEqual({ error: 'file source not found' });
      }
      report.complete = true;
    } catch (error) {
      report.failure = { message: error.message, stack: error.stack };
      throw error;
    } finally {
      markPhase('cleanup');
      try { report.closed = await closeTestDocuments(page, request); }
      catch (error) { report.cleanupErrors.push(error.message); }
      try {
        report.afterCleanup = await observeOwned(server, root, sourceHandlesPath);
        expect(report.afterCleanup.directories).toEqual([]);
        expect(report.afterCleanup.entries).toEqual([]);
        expect(report.afterCleanup.sourceEntries).toEqual([]);
      } catch (error) { report.cleanupErrors.push(error.message); }
      try {
        markPhase('source-verification');
        report.sourceSHA256 = await sha256(source);
        const after = await stat(source);
        report.sourceUnchanged = report.sourceSHA256 === spec.sha256 && after.size === before.size && after.mtimeMs === before.mtimeMs;
        expect(report.sourceUnchanged).toBe(true);
        report.hostEnvironment.after = captureBenchmarkEnvironment();
      } catch (error) { report.cleanupErrors.push(error.message); }
      markPhase('reporting');
      report.transportErrors = report.networkEvents.filter(event =>
        event.kind === 'console' || event.error !== 'net::ERR_ABORTED');
      await recordPerformance(info, `${label}-${method}-${action}-cancel-${run}`, browser, report);
      expect(report.cleanupErrors).toEqual([]);
      expect(report.transportErrors, 'no failed source polls/uploads during cancellation or close').toEqual([]);
    }
  });
}
