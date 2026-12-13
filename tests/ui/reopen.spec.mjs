import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test as base, binary, cell, expect, openFile, snapshot, waitForObservedApp, populatedPixels } from './helpers.mjs';
import { compositionFilter, compositionKeys, compositionRow, compositionSources } from '../large-workflows/composition-oracle.mjs';
import { performanceFixtures } from '../large-workflows/performance-oracle.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/alpha/reopen-'));
    try {
      await use({ executable: binary, args: ['serve'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch, OPENCSV_CACHE_DIR: join(scratch, 'cache') }, verifyCleanExit: true });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],
});

const identity = ({ documentId, generation, worksheet, viewVersion, jobId }) =>
  ({ documentId, generation, worksheet, viewVersion, jobId });
const elapsed = start => +(performance.now() - start).toFixed(2);
async function api(server, route, data) {
  const response = await fetch(server.url + '/api/' + route, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  assert.equal(response.status, 200, route + ': ' + result.error);
  return result;
}

async function complete(status, warm, poll) {
  if (warm) assert.equal(status.state, 'ready', 'cache hit must be ready in the first response');
  while (status.state !== 'ready') {
    assert.ok(['running', 'queued', 'indexing'].includes(status.state), JSON.stringify(status));
    await delay(10);
    status = await poll();
  }
  return status;
}

async function closeChooser(page, documentId) {
  const closed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/close');
  await page.locator(`.file-tab-row[data-document-id="${documentId}"] .file-tab-close`).click();
  expect((await closed).ok()).toBe(true);
  await expect.poll(async () => (await snapshot(page)).documentId).toBeFalsy();
  await page.goto('about:blank');
}

async function distribution(callback) {
  const times = [];
  for (let i = 0; i < 55; i++) {
    const started = performance.now();
    await callback();
    if (i >= 5) times.push(elapsed(started));
  }
  times.sort((a, b) => a - b);
  return { p50: times[24], p95: times[47] };
}

const workloads = performanceFixtures.filter(s => !s.sheetIndex && ['C100', 'C1', 'X250', 'XM'].includes(s.name));
function fixturePath(spec, scratch) {
  if (process.env.OPENCSV_REGENERATE !== '1' && existsSync(spec.path)) return resolve(spec.path);
  const path = join(scratch, basename(spec.path));
  if (!existsSync(path)) {
    if (spec.format === 'csv') {
      execFileSync(binary, ['generate', '-rows', String(spec.rows), '-cols', String(spec.columns), path]);
    } else {
      execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook', spec.name, '-workbook-output', path]);
    }
  }
  return path;
}

for (const spec of workloads) for (const chooser of [false, true]) {
  if (chooser && !['C100', 'X250'].includes(spec.name)) continue;
  test(`${spec.name} ${chooser ? 'chooser' : 'path'} repeats index and queries across restarts`, async ({ page, server, serverLaunch }, info) => {
    const sheets = spec.name === 'XM' ? 3 : 1;
    const rows = sheets * spec.rows;
    const csv = spec.format === 'csv';
    const path = fixturePath(spec, serverLaunch.env.TMPDIR);
    const rowAt = n => compositionRow(spec, (n - 1) % spec.rows + 1, Math.floor((n - 1) / spec.rows));
    const query = csv ? `note row ${spec.rows} col 4` : 'tail-hit';
    const samples = [];
    await api(server, 'cache/clear', {});
    for (let run = 0; run < 4; run++) {
      const warm = run > 0;
      await server.restart();
      if (chooser) {
        await page.goto('/');
        await waitForObservedApp(page);
        await page.unrouteAll({ behavior: 'wait' });
      }
      const times = { warm, pid: server.pid };
      const start = performance.now();
      let opened;
      if (chooser) {
        const received = page.waitForResponse(r => /^\/api\/sources\/[^/]+\/open$/.test(new URL(r.url()).pathname));
        await page.locator('#fileInput').setInputFiles(path);
        opened = await (await received).json();
      } else {
        opened = await api(server, 'open', { path, previewRows: 160, mergeMatchingSheets: true });
      }
      times.preview = elapsed(start);
      const { documentId, largeRead } = opened;
      const control = { documentId, generation: largeRead.generation };
      const status = await complete(largeRead, warm, () => api(server, 'index-status?id=' + documentId));
      times.index = elapsed(start);
      assert.equal(status.indexedRows, rows + 1);
      assert.equal(status.totalRowsFinal, true);
      assert.deepEqual(opened.document.preview[1], rowAt(1));
      if (chooser) {
        await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values).toEqual(rowAt(1));
        expect(await populatedPixels(page)).toBeGreaterThan(10);
        times.transferred = (await api(server, 'sources/' + opened.sourceId)).received;
        if (warm) assert.ok(times.transferred < spec.bytes);
      }
      const window = (start, count) => api(server, `window?id=${documentId}&generation=${control.generation}&start=${start}&count=${count}&display=true`);
      assert.deepEqual((await window(rows, 1)).rows[0], rowAt(rows));
      const searchStart = performance.now();
      const searching = await api(server, 'search/start', { ...control, options: { scope: 'source', wholeCell: true, query } });
      const search = await complete(searching, warm, () => api(server, 'search/status', identity(searching)));
      const hits = await api(server, 'search/page', { ...identity(search), offset: 0, limit: 10 });
      times.search = elapsed(searchStart);
      assert.equal(search.matches, sheets);
      assert.deepEqual(hits.matches.map(m => m.row), Array.from({ length: sheets }, (_, i) => (i + 1) * spec.rows));
      for (const mode of ['filter', 'sort']) {
        const sorted = mode === 'sort';
        const sources = compositionSources(spec, false, sorted ? 3 : 0);
        const expected = sorted ? sources.flatMap(n => Array.from({ length: sheets }, (_, i) => i * spec.rows + n))
          : Array.from({ length: sheets }, (_, i) => sources.map(n => i * spec.rows + n)).flat();
        const options = sorted ? { keys: compositionKeys } : { mode: 'sql', expression: compositionFilter(spec) };
        const began = performance.now();
        const job = await api(server, mode + '/start', { ...control, options });
        const done = await complete(job, warm, () => api(server, sorted ? 'sort/status' : 'view/status', identity(job)));
        const view = sorted ? done.result : done;
        const read = start => api(server, 'view/window', { ...identity(view), start, count: 160, display: true });
        const first = await read(0);
        times[mode] = elapsed(began);
        assert.equal(view.rows, expected.length);
        assert.equal(view.totalFinal, true);
        for (const [offset, result] of [[0, first], [view.rows - 160, await read(view.rows - 160)]]) {
          const ids = expected.slice(offset, offset + 160);
          assert.deepEqual(result.sourceRows, ids);
          assert.deepEqual(result.rows, ids.map(rowAt));
        }
        if (sorted && run === 3 && !chooser) {
          times.window = await distribution(() => window(1, 160));
          times.view = await distribution(() => read(0));
          times.session = await distribution(() => api(server, 'session?id=' + documentId));
        }
      }
      if (chooser) {
        await closeChooser(page, documentId);
      } else {
        await api(server, 'close', { documentId, force: true });
      }
      const cache = await api(server, 'cache/status');
      assert.equal(cache.pinned, 0);
      assert.ok(cache.bytes <= cache.maxBytes);
      times.cacheBytes = cache.bytes;
      samples.push(times);
      console.log(spec.name, chooser ? 'chooser' : 'path', JSON.stringify(times));
    }
    assert.equal(new Set(samples.map(s => s.pid)).size, 4);
    await info.attach('reopen-ms', { body: JSON.stringify(samples), contentType: 'application/json' });
  });
}

test('CSV chooser invalidates same-metadata edits outside legacy samples', async ({ page, server, serverLaunch }) => {
  const path = join(serverLaunch.env.TMPDIR, 'same.csv');
  const line = 'ordinary,' + 'x'.repeat(100) + '\n';
  const header = 'name,note\n';
  const data = Buffer.from(header + line.repeat(100000));
  const modified = new Date('2025-01-01T00:00:00Z');
  await api(server, 'cache/clear', {});
  // Both edits fall in the last partial 4 MiB block, between legacy samples 7 and 8.
  for (const row of [93000, 93001]) {
    data.write('ordinary', header.length + (row - 2) * line.length);
    data.write('needle42', header.length + (row - 1) * line.length);
    await writeFile(path, data);
    await utimes(path, modified, modified);
    for (const warm of [false, true]) {
      await server.restart();
      await page.goto('/');
      await waitForObservedApp(page);
      await page.unrouteAll({ behavior: 'wait' });
      const received = page.waitForResponse(r => /^\/api\/sources\/[^/]+\/open$/.test(new URL(r.url()).pathname));
      await page.locator('#fileInput').setInputFiles(path);
      const { documentId, largeRead } = await (await received).json();
      assert.equal(largeRead.state === 'ready', warm, 'index reuse');
      await complete(largeRead, warm, () => api(server, 'index-status?id=' + documentId));
      const start = await api(server, 'search/start', {
        documentId, generation: largeRead.generation,
        options: { scope: 'source', wholeCell: true, query: 'needle42' },
      });
      assert.equal(start.state === 'ready', warm, 'search reuse');
      const search = await complete(start, warm, () => api(server, 'search/status', identity(start)));
      const hits = await api(server, 'search/page', { ...identity(search), offset: 0, limit: 2 });
      assert.equal(search.matches, 1);
      assert.deepEqual(hits.matches.map(m => m.row), [row]);
      await closeChooser(page, documentId);
      assert.equal((await api(server, 'cache/status')).pinned, 0);
    }
  }
});

test('million-row CSV copy editor restores changes after restart and never replaces the source', async ({ page, server, serverLaunch }) => {
  const path = join(serverLaunch.env.TMPDIR, 'million.csv');
  const output = join(serverLaunch.env.TMPDIR, 'edited.csv');
  const line = 'original,unchanged\n';
  await writeFile(path, 'name,value\n' + line.repeat(1_000_000));
  const show = async () => {
    await page.goto('/');
    await waitForObservedApp(page);
    await openFile(page, path);
    await page.locator('#editLargeCopy').click();
    await expect(page.locator('#copyValue')).toBeEnabled();
  };
  await show();
  await page.locator('#copyRow').fill('1000001');
  await page.locator('#copyCol').fill('1');
  await page.locator('#copyLoad').click();
  await expect(page.locator('#copyAddress')).toContainText('1000001');
  const value = page.locator('#copyValue');
  await expect(value).toHaveValue('original');
  await value.fill('edited,"last"');
  await page.locator('#copyApply').click();
  await page.locator('#copyUndo').click();
  await expect(value).toHaveValue('original');
  await page.locator('#copyRedo').click();
  await expect(value).toHaveValue('edited,"last"');
  await page.goto('about:blank');
  await server.restart();
  await show();
  await expect(page.locator('#copyList option')).toHaveCount(1);
  await page.locator('#copyList').selectOption('1000000:0');
  await expect(value).toHaveValue('edited,"last"');
  const save = async target => {
    await page.locator('#copyPath').fill(target);
    const received = page.waitForResponse(r => r.url().endsWith('/api/large/edit-copy'));
    await page.locator('#copySave').click();
    return (await received).status();
  };
  assert.equal(await save(path), 400);
  await expect(page.locator('#copyList option')).toHaveCount(1);
  assert.equal(await save(output), 200);
  await expect(page.locator('#copyMessage')).toContainText(output);
  await expect(page.locator('#copyList option')).toHaveCount(0);
  await page.locator('#copyClose').click();
  const { documentId, largeRead } = await openFile(page, output);
  await complete(largeRead, false, () => api(server, 'index-status?id=' + documentId));
  const tail = await api(server, `window?id=${documentId}&generation=${largeRead.generation}&start=1000000&count=1`);
  assert.deepEqual(tail.rows, [['edited,"last"', 'unchanged']]);
  await page.locator('#editLargeCopy').click();
  await expect(value).toBeEnabled();
  await expect(page.locator('#copyList option')).toHaveCount(0);
  await page.locator('#copyClose').click();
  const source = 'name,value\n' + line.repeat(1_000_000);
  assert.ok(await readFile(path, 'utf8') === source);
  assert.ok(await readFile(output, 'utf8') === source.slice(0, -line.length) + '"edited,""last""",unchanged\n');
});

async function editFixture(page, serverLaunch, name, chooser = false) {
  const path = join(serverLaunch.env.TMPDIR, name + '.csv');
  const data = 'id,name,amount,note\n' + '1,ordinary,20,unchanged-data-1234567890\n'.repeat(280000);
  await writeFile(path, data);
  await page.goto('/');
  await waitForObservedApp(page);
  if (chooser) {
    await page.unrouteAll({ behavior: 'wait' });
    await page.locator('#fileInput').setInputFiles(path);
  } else await openFile(page, path);
  await page.locator('#editLargeCopy').click();
  await expect(page.locator('#copyValue')).toBeEnabled();
  return { path, data };
}

const gridInput = (page, row, col) => page.locator(`#copyGrid textarea[aria-label="R${row}C${col}"]`);
async function pasteRange(input, text) {
  await input.focus();
  await input.evaluate((target, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', data);
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

test('P1 grid paste, fill, structure, undo and draft query snapshot', async ({ page, server, serverLaunch }) => {
  const { path, data } = await editFixture(page, serverLaunch, 'grid');
  const originalId = (await snapshot(page)).documentId;
  const input = (r, c) => gridInput(page, r, c);
  const click = name => page.locator('#copy' + name).click();
  await pasteRange(input(2, 2), 'uniqueA\t7\nuniqueB\t9');
  await expect(input(3, 3)).toHaveValue('9');
  await click('Undo');
  await expect(input(3, 3)).toHaveValue('20');
  await click('Redo');
  await expect(input(2, 2)).toHaveValue('uniqueA');
  await input(2, 2).click();
  await click('InsertRow');
  await expect(input(3, 2)).toHaveValue('uniqueA');
  await click('InsertColumn');
  await expect(input(3, 3)).toHaveValue('uniqueA');
  await expect(input(3, 5)).toHaveValue('unchanged-data-1234567890');
  await click('DeleteColumn');
  await expect(input(3, 2)).toHaveValue('uniqueA');
  await click('DeleteRow');
  await expect(input(2, 2)).toHaveValue('uniqueA');
  await input(2, 4).fill('filled');
  await page.locator('#copyHeight').fill('2');
  await click('Fill');
  await expect(input(3, 4)).toHaveValue('filled');
  await pasteRange(input(2, 4), 'too\tfar');
  await expect(page.locator('#copyMessage')).toContainText('Range exceeds');
  await expect(input(2, 4)).toHaveValue('filled');
  const received = page.waitForResponse(r => r.url().endsWith('/api/large/edit-copy'));
  await click('Query');
  const { documentId, largeRead } = await (await received).json();
  await expect(page.locator('#copyEditor')).not.toBeVisible();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(documentId);
  const ready = await complete(largeRead, false, () => api(server, 'index-status?id=' + documentId));
  assert.equal(ready.indexedRows, 280001);
  const control = { documentId, generation: ready.generation };
  const search = await api(server, 'search/start', { ...control, options: { scope: 'source', wholeCell: true, query: 'filled' } });
  const found = await complete(search, false, () => api(server, 'search/status', identity(search)));
  assert.equal(found.matches, 2);
  const filtered = await api(server, 'filter/start', { ...control, options: { mode: 'contains', query: 'unique', column: 1 } });
  const view = await complete(filtered, false, () => api(server, 'view/status', identity(filtered)));
  assert.equal(view.rows, 2);
  const sorting = await api(server, 'sort/start', { ...control, options: { keys: [{ column: 2, mode: 'number', descending: true }] } });
  const sorted = await complete(sorting, false, () => api(server, 'sort/status', identity(sorting)));
  const window = await api(server, 'view/window', { ...identity(sorted.result), start: 0, count: 2 });
  assert.deepEqual(window.rows, [['1', 'uniqueB', '9', 'filled'], ['1', 'uniqueA', '7', 'filled']]);
  assert.ok(await readFile(path, 'utf8') === data);
  const closed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/close');
  await page.locator(`.file-tab-row[data-document-id="${documentId}"] .file-tab-close`).click();
  expect((await closed).ok()).toBe(true);
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(originalId);
  await page.locator('#editLargeCopy').click();
  await expect(input(2, 2)).toHaveValue('uniqueA');
  await expect(input(3, 4)).toHaveValue('filled');
  const target = join(serverLaunch.env.TMPDIR, 'structure.csv');
  await page.locator('#copyPath').fill(target);
  await click('Save');
  await expect(page.locator('#copyMessage')).toContainText(target);
  const actual = await readFile(target, 'utf8');
  const untouched = '1,ordinary,20,unchanged-data-1234567890\n';
  assert.ok(actual === 'id,name,amount,note\n1,uniqueA,7,filled\n1,uniqueB,9,filled\n' + untouched.repeat(279998));
});

test('P1 browser upload edits survive reselect and save only as a new copy', async ({ page, server, serverLaunch }) => {
  const { path, data } = await editFixture(page, serverLaunch, 'upload-edit', true);
  await expect(page.locator('#copyReplace')).toBeHidden();
  await gridInput(page, 2, 2).fill('changed,你好');
  await page.goto('about:blank');
  await server.restart();
  await page.goto('/');
  await waitForObservedApp(page);
  await page.unrouteAll({ behavior: 'wait' });
  await page.locator('#fileInput').setInputFiles(path);
  await page.locator('#editLargeCopy').click();
  await expect(gridInput(page, 2, 2)).toHaveValue('changed,你好');
  const output = join(serverLaunch.env.TMPDIR, 'upload-copy.csv');
  await page.locator('#copyPath').fill(output);
  await page.locator('#copySave').click();
  await expect(page.locator('#copyMessage')).toContainText(output);
  assert.ok(await readFile(path, 'utf8') === data);
  assert.ok(await readFile(output, 'utf8') === data.replace('ordinary', '"changed,你好"'));
});

test('P1 cancel then confirm in-place replacement with byte-exact backup', async ({ page, serverLaunch }) => {
  const { path, data } = await editFixture(page, serverLaunch, 'replace');
  await gridInput(page, 2, 2).fill('replacement');
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#copyReplace').click();
  assert.ok(await readFile(path, 'utf8') === data);
  page.on('dialog', dialog => dialog.accept());
  const received = page.waitForResponse(r => r.url().endsWith('/api/large/edit-copy'));
  await page.locator('#copyReplace').click();
  const saved = await (await received).json();
  assert.equal(saved.value, path);
  assert.ok(await readFile(saved.backup, 'utf8') === data);
  assert.ok(await readFile(path, 'utf8') === data.replace('ordinary', 'replacement'));
  await expect(page.locator('#copyEditor')).not.toBeVisible();
  await expect(page.locator('#editLargeCopy')).toBeHidden();
});

test('P1 recover previous checkpoint after draft corruption and protect a newer tab', async ({ page, serverLaunch }) => {
  await editFixture(page, serverLaunch, 'recover');
  await gridInput(page, 2, 2).fill('first');
  await gridInput(page, 3, 2).fill('second');
  await page.locator('#copyClose').click();
  const key = await page.evaluate(() => {
    const k = Object.keys(localStorage).find(k => k.startsWith('opencsv.copy.v1.') && !k.endsWith('.previous'));
    localStorage.setItem(k, '{');
    return k;
  });
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#editLargeCopy').click();
  await expect(page.locator('#copyLoad')).toBeDisabled();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), '{');
  await page.locator('#copyClose').click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#editLargeCopy').click();
  await expect(gridInput(page, 2, 2)).toHaveValue('first');
  await expect(gridInput(page, 3, 2)).toHaveValue('ordinary');
  const peer = JSON.stringify({ ops: [{ row: 1, column: 1, value: 'peer' }], cursor: 1 });
  await page.evaluate(([key, peer]) => localStorage.setItem(key, peer), [key, peer]);
  await gridInput(page, 2, 2).fill('conflict');
  await expect(gridInput(page, 2, 2)).toHaveValue('first');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), peer);
  await page.locator('#copyClose').click();
  await page.locator('#editLargeCopy').click();
  await expect(gridInput(page, 2, 2)).toHaveValue('peer');
});

test('P1 uploaded XLSX cell edit preserves workbook and reopens the edited copy', async ({ page, server, serverLaunch }) => {
  const spec = workloads.find(spec => spec.name === 'X250');
  const path = fixturePath(spec, serverLaunch.env.TMPDIR);
  const target = join(serverLaunch.env.TMPDIR, 'workbook-copy.xlsx');
  await page.goto('/');
  await waitForObservedApp(page);
  await page.unrouteAll({ behavior: 'wait' });
  await page.locator('#fileInput').setInputFiles(path);
  await page.locator('#editLargeCopy').click({ timeout: 180000 });
  await expect(page.locator('#copyReplace')).toBeHidden();
  await gridInput(page, 2, 2).fill('edited-XLSX-β');
  await page.locator('#copyPath').fill(target);
  await page.locator('#copySave').click();
  await expect(page.locator('#copyMessage')).toContainText(target, { timeout: 180000 });
  await page.locator('#copyClose').click();
  const opened = await openFile(page, target);
  assert.equal(opened.document.preview[1][1], 'edited-XLSX-β');
  assert.ok(opened.document.metadata.workbook);
  const { documentId, largeRead } = opened;
  const ready = await complete(largeRead, false, () => api(server, 'index-status?id=' + documentId));
  assert.equal(ready.indexedRows, spec.rows + 1);
  const tail = await api(server, `window?id=${documentId}&generation=${ready.generation}&start=${spec.rows}&count=1&display=true`);
  assert.deepEqual(tail.rows, [compositionRow(spec, spec.rows, 0)]);
});

test('P1 double-click targets the selected source cell and external changes block replacement', async ({ page, serverLaunch }) => {
  const { path, data } = await editFixture(page, serverLaunch, 'conflict');
  await page.locator('#copyClose').click();
  await cell(page, 3, 1, { clickCount: 2 });
  await expect(page.locator('#copyEditor')).toBeVisible();
  await expect(page.locator('#copyValue')).toHaveValue('ordinary');
  await expect(page.locator('#copyCol')).toHaveValue('2');
  const row = Number(await page.locator('#copyRow').inputValue());
  assert.equal(row, 5);
  await gridInput(page, row, 2).fill('draft');
  const newer = data.replace('ordinary', 'external');
  await writeFile(path, newer);
  page.once('dialog', dialog => dialog.accept());
  const response = page.waitForResponse(r => r.url().endsWith('/api/large/edit-copy'));
  await page.locator('#copyReplace').click();
  assert.equal((await response).status(), 400);
  await expect(page.locator('#copyEditor')).toBeVisible();
  await expect(gridInput(page, row, 2)).toHaveValue('draft');
  assert.ok(await readFile(path, 'utf8') === newer);
});

test('P1 persistent splices survive restart, keyboard undo/redo and full copy export', async ({ page, server, serverLaunch }) => {
  const { path, data } = await editFixture(page, serverLaunch, 'splices');
  const at = (r, c) => gridInput(page, r, c);
  await at(2, 2).fill('shifted');
  await page.locator('#copyInsertRow').click();
  await expect(at(3, 2)).toHaveValue('shifted');
  await page.locator('#copyInsertColumn').click();
  await expect(at(3, 3)).toHaveValue('shifted');
  await at(2, 2).fill('new');
  await page.goto('about:blank');
  await server.restart();
  await page.goto('/');
  await waitForObservedApp(page);
  await openFile(page, path);
  await page.locator('#editLargeCopy').click();
  await expect(page.locator('#copySize')).toContainText('280002 × 5');
  await expect(at(3, 3)).toHaveValue('shifted');
  await expect(at(2, 2)).toHaveValue('new');
  await at(2, 2).press('Control+z');
  await expect(at(2, 2)).toHaveValue('');
  await expect(at(2, 2)).toBeFocused();
  await page.keyboard.press('Control+Shift+z');
  await expect(at(2, 2)).toHaveValue('new');
  const copy = join(serverLaunch.env.TMPDIR, 'spliced.csv');
  await page.locator('#copyPath').fill(copy);
  await page.locator('#copySave').click();
  await expect(page.locator('#copyMessage')).toContainText(copy);
  assert.ok(await readFile(path, 'utf8') === data);
  const expected = 'id,,name,amount,note\n,new,,,\n1,,shifted,20,unchanged-data-1234567890\n'
    + '1,,ordinary,20,unchanged-data-1234567890\n'.repeat(279999);
  assert.ok(await readFile(copy, 'utf8') === expected);
});
