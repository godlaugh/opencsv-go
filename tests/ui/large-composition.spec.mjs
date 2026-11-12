import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rmdir, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test as base, expect, openFile, command, snapshot, populatedPixels, binary } from './helpers.mjs';
import { compositionFixtures, compositionRow, compositionKeys, compositionFilter, compositionSources, compositionCSV } from '../large-workflows/composition-oracle.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/composition-scratch-'));
    await use({ executable: binary, args: ['serve'], addrFlag: '-addr', webFlag: '-web', env: { TMPDIR: scratch } });
    expect(await readdir(scratch), 'owned server scratch must be empty after shutdown').toEqual([]);
    await rmdir(scratch);
  }, { scope: 'worker' }],
});
const wait = { timeout: 600_000, intervals: [100, 250, 500] };
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));
const semanticKeys = keys => keys.map(({ column, mode, descending }) => ({ column, mode, descending }));
const sha256 = async path => {
  const digest = createHash('sha256');
  for await (const block of createReadStream(path)) digest.update(block);
  return digest.digest('hex');
};

async function ready(page, oldVersion, count, keys) {
  await expect.poll(async () => {
    const state = await snapshot(page);
    const view = state.largeView;
    if (view?.state === 'failed') throw new Error(JSON.stringify(view));
    return view?.viewVersion > oldVersion && view?.state === 'ready' && view.totalFinal &&
      state.sourceRowCount === count && (view.sortKeys?.length ?? 0) === keys;
  }, wait).toBe(true);
}

async function applyFilter(page, spec, replacement, keys) {
  const version = (await snapshot(page)).largeView?.viewVersion ?? 0;
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill(compositionFilter(spec, replacement));
  await page.locator('#filterButton').click();
  await ready(page, version, spec.rows / 100, keys);
}

async function applySort(page, key, index, spec) {
  let state = await snapshot(page);
  if (state.scrollX) {
    await page.locator('#grid').hover();
    await page.mouse.wheel(-state.scrollX, 0);
    await expect.poll(async () => (await snapshot(page)).scrollX).toBe(0);
    state = await snapshot(page);
  }
  const x = state.rowNumberWidth + state.columns.slice(0, key.column + 1).reduce((sum, item) => sum + item.width, 0) - 15 - state.scrollX;
  await page.locator('#grid').click({ position: { x, y: 20 } });
  await expect(page.locator('#columnMenu')).toBeVisible();
  await page.locator('#columnSortMode').selectOption(key.mode);
  await page.locator(`#column${index ? 'Add' : ''}Sort${key.descending ? 'Desc' : 'Asc'}`).click();
  await ready(page, state.largeView.viewVersion, spec.rows / 100, index + 1);
  expect(semanticKeys((await snapshot(page)).largeView.sortKeys)).toEqual(compositionKeys.slice(0, index + 1));
}

async function verifyView(page, server, spec, sheet, replacement, keyCount) {
  const sources = compositionSources(spec, replacement, keyCount);
  const state = await snapshot(page);
  expect(state.sourceRowCount).toBe(sources.length);
  const digest = createHash('sha256');
  const rowNumber = Buffer.alloc(8);
  for (let start = 0; start < sources.length; start += 1024) {
    // Result reads are the oracle only; every state-changing operation is a UI action.
    const response = await fetch(`${server.url}/api/view/window`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...identity(state.largeView), start, count: 1024 }) });
    assert.equal(response.status, 200);
    const window = await response.json();
    const expectedSources = sources.slice(start, start + 1024);
    assert.deepEqual(window.sourceRows, expectedSources, `source coordinates at ${start}`);
    assert.equal(window.rows.length, expectedSources.length);
    for (let index = 0; index < expectedSources.length; index++) {
      assert.deepEqual(window.rows[index], compositionRow(spec, expectedSources[index], sheet), `all cells at view row ${start + index}`);
      rowNumber.writeBigUInt64LE(BigInt(expectedSources[index]));
      digest.update(rowNumber);
      for (const value of window.rows[index]) {
        rowNumber.writeBigUInt64LE(BigInt(Buffer.byteLength(value)));
        digest.update(rowNumber).update(value);
      }
    }
  }
  await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values, wait).toEqual(compositionRow(spec, sources[0], sheet));
  return { rows: sources.length, cells: sources.length * spec.columns, allRowsAndCells: true, sourceAndValuesSHA256: digest.digest('hex') };
}

async function clearView(page, spec, sheet) {
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).largeView?.active, wait).toBe(false);
  await expect.poll(async () => (await snapshot(page)).sourceRowCount, wait).toBe(spec.rows);
  for (const row of [0, Math.floor(spec.rows / 2), spec.rows - 1]) {
    await page.locator('#largeReadRowInput').fill(String(row + 1));
    await page.locator('#largeReadRowInput').press('Enter');
    await expect.poll(async () => (await snapshot(page, [row])).records[0]?.values, wait).toEqual(compositionRow(spec, row + 1, sheet));
    expect((await snapshot(page, [row])).records[0].source).toBe(row + 1);
  }
}

for (const spec of compositionFixtures) for (const method of ['path', 'chooser']) {
  test(`${spec.name} ${method}: complete query composition on every sheet`, async ({ page, server, serverLaunch }, info) => {
    const source = resolve(spec.path);
    const report = { acceptance: false, passed: false, fixture: spec.name, method, source, sourceSHA256: spec.sha256,
      implementation: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      worktree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(),
      scope: 'headless functional composition; source hash warms cache; not latency/RSS/desktop acceptance', steps: [] };
    report.harnessSHA256 = Object.fromEntries(await Array.fromAsync([
      'tests/ui/large-composition.spec.mjs', 'tests/large-workflows/composition-oracle.mjs', 'tests/ui/helpers.mjs',
    ], async path => [path, await sha256(path)]));
    report.binarySHA256 = await sha256(binary);
    const webFiles = execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    report.webSHA256 = Object.fromEntries(await Array.fromAsync(webFiles, async path => [path, await sha256(path)]));
    report.runtime = { node: process.version, browser: page.context().browser().version(), platform: process.platform, arch: process.arch };
    const step = async (name, action) => {
      console.log(`${spec.name}/${method}: ${name}`);
      const began = performance.now();
      const result = await action();
      report.steps.push({ name, diagnosticMs: performance.now() - began, result });
      return result;
    };
    const transport = { measurement: 'request.sizes().requestBodySize after requestfinished', legacyUpload: 0, blocks: 0, bytes: 0, maxBlock: 0 };
    const blocks = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/upload-open') transport.legacyUpload++;
    });
    page.on('requestfinished', request => {
      const path = new URL(request.url()).pathname;
      if (/\/api\/sources\/[^/]+\/blocks\/\d+$/.test(path)) blocks.push(request.sizes().then(sizes => {
        const bytes = sizes.requestBodySize;
        transport.blocks++; transport.bytes += bytes; transport.maxBlock = Math.max(transport.maxBlock, bytes);
        return { path, bytes };
      }));
    });
    try {
      expect((await stat(source)).size).toBe(spec.bytes);
      expect(await sha256(source)).toBe(spec.sha256);
      if (spec.format === 'xlsx') {
        const independent = JSON.parse(await readFile(resolve(`.cache/large-workflows/${spec.name}-oracle.json`), 'utf8'));
        expect(independent.sourceSHA256).toBe(spec.sha256);
        expect(independent.sheets.map(sheet => sheet.sheet)).toEqual(spec.sheets);
      }
      await page.addInitScript(() => {
        const original = Blob.prototype.arrayBuffer;
        Blob.prototype.arrayBuffer = function(...args) {
          if (this.size > 4 * 1024 * 1024) throw new Error('unbounded Blob.arrayBuffer');
          return original.apply(this, args);
        };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          write: async items => { globalThis.__compositionCopied = await (await items[0].getType('text/plain')).text(); },
        } });
      });
      await page.goto('/');
      const opened = await step('ordinary open', async () => {
        if (method === 'path') return openFile(page, source);
        await page.keyboard.press('ControlOrMeta+o');
        const response = page.waitForResponse(r => /\/api\/sources\/[^/]+\/open$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
        await page.locator('#fileInput').setInputFiles(source);
        const payload = await (await response).json();
        expect(payload.error).toBeUndefined();
        await expect.poll(async () => (await snapshot(page)).documentId, wait).toBe(payload.documentId);
        return payload;
      });
      report.documentId = opened.documentId;
      report.steps[0].result = { documentId: opened.documentId };
      for (let sheet = 0; sheet < spec.sheets.length; sheet++) {
        if (sheet) await step(`switch to ${spec.sheets[sheet]}`, async () => {
          const before = (await snapshot(page)).largeRead.generation;
          await page.locator('#workbookSheetSelect').selectOption({ label: spec.sheets[sheet] });
          await expect.poll(async () => (await snapshot(page)).largeRead.generation, wait).toBeGreaterThan(before);
          expect((await snapshot(page)).largeView.active).toBe(false);
          expect((await snapshot(page)).scrollX).toBe(0);
          expect((await snapshot(page)).scrollY).toBe(0);
          await expect(page.locator('#largeReadMessage')).toBeHidden();
        });
        const label = spec.sheets[sheet];
        await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values, wait).toEqual(compositionRow(spec, 1, sheet));
        expect(await populatedPixels(page)).toBeGreaterThan(10);
        await step(`${label}: filter 1%`, async () => {
          await applyFilter(page, spec, false, 0);
          return verifyView(page, server, spec, sheet, false, 0);
        });
        for (let index = 0; index < compositionKeys.length; index++) await step(`${label}: ${index + 1}-key sort`, async () => {
          await applySort(page, compositionKeys[index], index, spec);
          return verifyView(page, server, spec, sheet, false, index + 1);
        });
        await step(`${label}: save semantic view`, async () => {
          await command(page, 'view.saveCombined');
          await expect(page.locator('.saved-view-chip')).toHaveCount(1);
          const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
          expect(saved).toHaveLength(1);
          expect(semanticKeys(saved[0].keys)).toEqual(compositionKeys);
          expect(saved[0].filter.body.mode).toBe('sql');
          for (const key of ['rows', 'sourceRows', 'documentId', 'generation', 'viewVersion', 'jobId']) expect(saved[0]).not.toHaveProperty(key);
          return saved[0];
        });
        await step(`${label}: tail match, navigation and bounded copy`, async () => {
          const sources = compositionSources(spec, false, 3), last = sources.length - 1;
          const expected = compositionRow(spec, sources[last], sheet);
          const column = spec.format === 'csv' ? 3 : 14;
          await page.keyboard.press('ControlOrMeta+f');
          await page.locator('#findScopeSelect').selectOption('view');
          if (await page.locator('#findWholeButton').getAttribute('aria-pressed') !== 'true') await page.locator('#findWholeButton').click();
          await page.locator('#commandInput').fill(expected[column]);
          await page.locator('#commandInput').press('Enter');
          await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready', wait);
          await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
          await expect.poll(async () => (await snapshot(page)).selected.row, wait).toBe(last);
          await expect.poll(async () => (await snapshot(page, [last])).records[0]?.values, wait).toEqual(expected);
          expect((await snapshot(page, [last])).records[0].source).toBe(sources[last]);
          for (const selector of ['#findPrevButton', '#findNextButton']) {
            await page.locator(selector).click();
            expect((await snapshot(page)).selected.row).toBe(last);
          }
          await command(page, 'edit.copyRowCsv');
          await expect.poll(() => page.evaluate(() => globalThis.__compositionCopied), wait).toBe(compositionCSV(expected));
          await page.screenshot({ path: info.outputPath(`tail-${sheet + 1}.png`) });
          return { viewRow: last, sourceRow: sources[last], column, matches: 1, copiedCells: expected.length };
        });
        await step(`${label}: replace condition`, async () => {
          await applyFilter(page, spec, true, 3);
          return verifyView(page, server, spec, sheet, true, 3);
        });
        await step(`${label}: clear and restore source order`, () => clearView(page, spec, sheet));
        await step(`${label}: replay saved view`, async () => {
          const version = (await snapshot(page)).largeView.viewVersion;
          await page.locator('.saved-view-chip button').first().click();
          await ready(page, version, spec.rows / 100, 3);
          return verifyView(page, server, spec, sheet, false, 3);
        });
        await step(`${label}: clear replay`, () => clearView(page, spec, sheet));
      }
      await expect(page.locator('body')).toHaveAttribute('data-large-read-state', 'ready', wait);
      expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);
      expect(transport.legacyUpload).toBe(0);
      if (method === 'chooser') {
        await expect.poll(() => blocks.length).toBe(Math.ceil(spec.bytes / (4 * 1024 * 1024)));
        const uploaded = await Promise.all(blocks);
        expect(new Set(uploaded.map(block => block.path)).size).toBe(uploaded.length);
        expect(uploaded.every(block => Number.isSafeInteger(block.bytes) && block.bytes > 0)).toBe(true);
        expect(transport.blocks).toBeGreaterThan(0);
        expect(transport.bytes).toBe(spec.bytes);
        expect(transport.maxBlock).toBeLessThanOrEqual(4 * 1024 * 1024);
      }
      await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
      await expect.poll(() => readdir(serverLaunch.env.TMPDIR), wait).toEqual([]);
      report.ownedScratchAfterClose = [];
      expect(await sha256(source)).toBe(spec.sha256);
      report.sourceUnchanged = true;
      report.passed = true;
    } finally {
      report.transport = transport;
      await writeFile(info.outputPath('composition.json'), JSON.stringify(report, null, 2));
      await info.attach('composition', { path: info.outputPath('composition.json'), contentType: 'application/json' });
    }
  });
}
