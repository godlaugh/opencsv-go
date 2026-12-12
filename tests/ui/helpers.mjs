import { test as base, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { desktopTestPolicy, requireDesktopTests, windowWithinDisplay } from './desktop-policy.mjs';
import { cacheObserverSource } from './query-resource-observer.mjs';

export const alphaDir = resolve('.cache/alpha');
export const binary = join(alphaDir, 'opencsv');

export async function waitForObservedApp(page) {
  await expect.poll(() => page.evaluate(() => typeof globalThis.__alphaRead)).toBe('function');
}

export async function waitForDesktopPreflightPage(page) {
  await waitForObservedApp(page);
  await expect(page.locator('#welcomeScreen')).toBeVisible();
  await expect(page.locator('#grid')).toBeHidden();
}

// The route can be reinstalled after a restart, then removed before file uploads.
export async function observeApp(page, { resources = false } = {}) {
  await page.route('**/src/app.js*', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({ response, body: body + `\n
globalThis.__alphaRead = (indices = [], includeSearchPage = false) => ({
  documentId, dirty, readOnly, viewMode, sourceRowCount, totalRows,
  pendingLargeFindStarts: largeFindStarts.size,
  largeRead: largeRead ? {...largeRead} : null,
  largeView: largeView ? {...largeView} : null, viewMapped,
  largeFind: largeFindJobs.get(documentId) ? {
    identity: {...largeFindJobs.get(documentId).identity}, status: {...largeFindJobs.get(documentId).status},
    page: includeSearchPage ? {
      offset: largeFindJobs.get(documentId).findState.offset,
      index: largeFindJobs.get(documentId).findState.index,
      matches: largeFindJobs.get(documentId).findState.matches.map(match => ({...match,
        ranges: match.ranges?.map(range => ({...range})),
      })),
    } : undefined,
  } : null,
  largeReadPolling: Boolean(largeReadTimer || largeReadController),
  largeReadBusy: Boolean(largeReadControl), largeReadCopying: Boolean(largeCopyController),
  selected: {...selected}, selection: selectionSummary(), scrollY, scrollX,
  rowHeight, rowNumberWidth, headerHeight, loadingWindow, windowStart, windowEnd,
  cacheRows: rows.size, mappingRows: rowSource.size,
  columns: columns.map(c => ({name:c.name,width:c.width,sourceIndex:c.sourceIndex})),
  records: indices.map(i => ({row:i, values:rows.get(i), source:rowSource.get(i)})),
});\n` + (resources ? cacheObserverSource : '') });
  });
}

export const test = base.extend({
  observeResources: [false, { option: true }],
  mergeMatchingSheets: [undefined, { option: true }],
  serverLaunch: [{ executable: binary, args: ['serve'], addrFlag: '-addr', webFlag: '-web', env: {} }, { scope: 'worker' }],
  server: [async ({ serverLaunch }, use, workerInfo) => {
    if (workerInfo.project.name === 'performance' || workerInfo.project.name === 'large-read-perf') {
      requireDesktopTests();
    }
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise((done) => reservation.close(done));
    const url = `http://127.0.0.1:${port}`;
    let child;
    let output = '';
    const stop = async () => {
      if (!child) return;
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      if (serverLaunch.verifyCleanExit) {
        const run = (process.env.ALPHA_RUN || 'baseline').replace(/[^a-zA-Z0-9_-]/g, '_');
        await writeFile(join(alphaDir, `${run}-${workerInfo.project.name}-worker-${workerInfo.workerIndex}.log`), output);
        expect(child.exitCode, output).toBe(0);
        expect(output).not.toContain('WARNING: DATA RACE');
      }
    };
    const start = async () => {
      child = spawn(serverLaunch.executable, [...serverLaunch.args, serverLaunch.addrFlag, `127.0.0.1:${port}`, serverLaunch.webFlag, resolve('web')], {
        env: { OPENCSV_CACHE_DIR: 'off', ...process.env, ...serverLaunch.env },
      });
      child.stdout.on('data', (data) => { output += data; });
      child.stderr.on('data', (data) => { output += data; });
      await expect.poll(async () => {
        if (child.exitCode !== null) throw new Error(output);
        try { return (await fetch(url)).ok; } catch { return false; }
      }).toBe(true);
    };
    await start();
    try { await use({ url, get pid() { return child?.pid; }, restart: async () => { await stop(); await start(); } }); }
    finally { await stop(); }
  }, { scope: 'worker' }],
  baseURL: async ({ server }, use) => { await use(server.url); },
  page: async ({ page, observeResources, mergeMatchingSheets }, use, info) => {
    if (mergeMatchingSheets !== undefined) {
      await page.addInitScript(value => {
        if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
        try { localStorage.setItem('opencsv-merge-matching-sheets', String(value)); } catch {}
      }, mergeMatchingSheets);
    }
    const policy = desktopTestPolicy();
    const checkWindow = async phase => {
      if (!policy.desktop || info.project.use.headless === true) return;
      const cdp = await page.context().newCDPSession(page);
      try {
        const window = await cdp.send('Browser.getWindowForTarget');
        await info.attach(`desktop-window-${phase}`, { body: JSON.stringify({ display: policy.display, displayBounds: policy.bounds, ...window }), contentType: 'application/json' });
        expect(windowWithinDisplay(window.bounds, policy.bounds), 'test window must stay on the authorized work screen').toBe(true);
      } finally { await cdp.detach(); }
    };
    await checkWindow('before');
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error' && !message.text().includes('400 (Bad Request)')) errors.push(message.text());
    });
    // Read-only observability in the test-served module, not a production API.
    await observeApp(page, { resources: observeResources });
    await use(page);
    await checkWindow('after');
    await info.attach('console-errors', { body: JSON.stringify(errors, null, 2), contentType: 'application/json' });
    expect(errors, 'unexpected browser errors').toEqual([]);
  },
});
export { expect };

export async function fixture(info, name, text) {
  const directory = join(alphaDir, 'fixtures', info.testId.replace(/[^a-z0-9]/gi, '_'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  await writeFile(path, text);
  return path;
}

export async function openFile(page, path) {
  if (!(await page.locator('#openFileDialog').isVisible())) await page.keyboard.press('ControlOrMeta+o');
  await expect(page.locator('#openFileDialog')).toBeVisible();
  await page.locator('#pathInput').fill(path);
  const response = page.waitForResponse((r) => r.url().endsWith('/api/open') && r.request().method() === 'POST');
  await page.locator('#pathInput').press('Enter');
  const payload = await (await response).json();
  expect(payload.error).toBeUndefined();
  await expect.poll(() => page.evaluate(() => globalThis.__alphaRead?.().documentId)).toBe(payload.documentId);
  await expect(page.locator('#grid')).toBeFocused();
  return payload;
}

export async function cell(page, row, col, options = {}) {
  const state = await page.evaluate(() => __alphaRead());
  const x = state.rowNumberWidth + state.columns.slice(0, col).reduce((sum, c) => sum + c.width, 0) + 20 - state.scrollX;
  const y = state.headerHeight + row * state.rowHeight + state.rowHeight / 2 - state.scrollY;
  await page.locator('#grid').click({ position: { x, y }, ...options });
}

export async function editCell(page, row, col, value) {
  await cell(page, row, col);
  if (!(await page.locator('#cellValueInput').isVisible())) await page.locator('#inspectorToggleButton').click();
  await page.locator('#cellValueInput').fill(value);
  await page.locator('#applyCellValueButton').click();
  await expect.poll(async () => (await snapshot(page, [row])).records[0].values?.[col]).toBe(value);
}

export async function command(page, id) {
  await page.locator('#paletteButton').click();
  await page.locator('#paletteInput').fill(id);
  await page.locator('#paletteInput').press('Enter');
  await expect(page.locator('#commandPalette')).toBeHidden();
}

export async function clickControl(page, selector) {
  const control = page.locator(selector);
  const menu = control.locator('xpath=ancestor::details');
  if (await menu.count() && !(await control.isVisible())) await menu.locator('summary').click();
  await control.click();
}

export const snapshot = (page, indices = []) => page.evaluate((rows) => __alphaRead(rows), indices);
export async function apiRows(page, request, start = 0, count = 20) {
  const { documentId } = await snapshot(page);
  const response = await request.get(`/api/window?id=${documentId}&start=${start}&count=${count}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).rows;
}

export async function populatedPixels(page) {
  return page.locator('#grid').evaluate((canvas) => {
    const context = canvas.getContext('2d');
    const scale = canvas.width / canvas.clientWidth;
    const pixels = context.getImageData(60 * scale, 50 * scale, 200 * scale, 70 * scale).data;
    const colors = new Set();
    for (let i = 0; i < pixels.length; i += 4) colors.add(`${pixels[i]},${pixels[i+1]},${pixels[i+2]}`);
    return colors.size;
  });
}
