import { test, expect, fixture, openFile, command, snapshot, clickControl, cell } from './helpers.mjs';
import { readFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const values = ['001', '1', '', 'A', 'a', ' A_%\\\u4e2d\u6587 '];
const hash = data => createHash('sha256').update(data).digest('hex');
const record = row => [String(row), values[(row - 1) % values.length], 'x'.repeat(400)];
const csv = count => 'id,value,note\n' + Array.from({ length: count }, (_, i) => record(i + 1).join(',')).join('\n');

async function importFilters(page, filters) {
  await command(page, 'view.importSavedSets');
  await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 1, filters }));
  await page.locator('#applySavedViewImportButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', `${filters.length}:0`);
  await clickControl(page, '#gridTabButton');
}

async function readyRows(page, count) {
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
  const state = await snapshot(page);
  if (state.largeRead) await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
}

async function rows(page, request, start, count) {
  const state = await snapshot(page);
  const identity = Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, state.largeView?.[key]]));
  const response = state.largeRead
    ? await request.post('/api/view/window', { data: { ...identity, start, count } })
    : await request.get(`/api/window?id=${state.documentId}&start=${start}&count=${count}`);
  expect(response.ok()).toBe(true);
  return (await response.json()).rows;
}

for (const count of [12, 30000]) {
test(`saved exact filters roundtrip without SQL coercion on ${count} CSV rows`, async ({ page, request }, info) => {
  const data = csv(count), path = await fixture(info, 'saved-values.csv', data);
  const before = hash(await readFile(path));
  await page.goto('/');
  await openFile(page, path);
  expect(Boolean((await snapshot(page)).largeRead)).toBe(count > 12);
  const state = await snapshot(page);
  const x = state.rowNumberWidth + state.columns.slice(0, 2).reduce((sum, column) => sum + column.width, 0) - 15;
  await page.locator('#grid').click({ position: { x, y: 20 } });
  await page.locator('#columnMenuValues input[value="001"]').check();
  await page.locator('#columnApplyValues').click();
  await readyRows(page, count / 6);
  await command(page, 'view.saveFilter');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-filters')));
  expect(saved).toHaveLength(1);
  expect(saved[0].body).toEqual({ mode: 'values', column: 1, values: ['001'], includeBlank: false, excludeValues: false });
  expect(saved[0]).not.toHaveProperty('rows');
  await command(page, 'view.clear');
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, count / 6);
  for (let start = 0; start < count / 6; start += 160) {
    const actual = await rows(page, request, start, 160);
    expect(actual).toEqual(Array.from({ length: Math.min(160, count / 6 - start) }, (_, i) => record(1 + (start + i) * 6)));
  }
  if (count === 12) {
    await cell(page, 0, 0);
    await command(page, 'column.sortDescending');
    await expect.poll(async () => (await rows(page, request, 0, 2)).map(row => row[0])).toEqual(['7', '1']);
    await command(page, 'edit.undo');
    await expect.poll(async () => (await rows(page, request, 0, 2)).map(row => row[0])).toEqual(['1', '7']);
    await command(page, 'edit.redo');
    await expect.poll(async () => (await rows(page, request, 0, 2)).map(row => row[0])).toEqual(['7', '1']);
  }
  await command(page, 'view.exportSavedSets');
  const exported = await page.evaluate(() => window.__opencsvLastSavedViewExportText);
  expect(JSON.parse(exported).version).toBe(2);
  expect(JSON.parse(exported).filters[0].body).toEqual(saved[0].body);
  await command(page, 'view.importSavedSets');
  await page.locator('#resetSavedViewsButton').click();
  await clickControl(page, '#gridTabButton');
  await importFilters(page, JSON.parse(exported).filters);
  await command(page, 'view.clear');
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, count / 6);
  expect(await rows(page, request, count / 6 - 1, 1)).toEqual([record(count - 5)]);

  const presets = [
    { id: 'case-on', expression: "c2 LIKE '%A%'", body: { query: 'A', column: 1, caseSensitive: true }, expected: count / 3 },
    { id: 'case-off', expression: "c2 LIKE '%A%'", body: { query: 'A', column: 1, caseSensitive: false }, expected: count / 2 },
    { id: 'literal', expression: 'display only', body: { query: ' A_%\\\u4e2d\u6587 ', column: 1 }, expected: count / 6 },
    { id: 'exclude', expression: 'display only', body: { mode: 'values', column: 1, values: ['001'], includeBlank: true, excludeValues: true }, expected: count * 2 / 3 },
    { id: 'none', expression: '1 = 0', body: { mode: 'values', column: 1, values: [] }, expected: 0 },
    { id: 'all', expression: '1 = 1', body: { mode: 'values', column: 1, values: [], excludeValues: true }, expected: count },
    { id: 'legacy', expression: 'c1 = 2', expected: 1 },
  ];
  await importFilters(page, presets);
  for (const preset of presets) {
    await page.locator(`.saved-filter-chip[data-filter-id="${preset.id}"] button`).first().click();
    await readyRows(page, preset.expected);
    if (preset.id === 'exclude') {
      expect((await rows(page, request, 0, 4)).map(record => record[0])).toEqual(['2', '4', '5', '6']);
      expect((await rows(page, request, preset.expected - 1, 1))[0][0]).toBe(String(count));
    }
    if (preset.id === 'literal') expect((await rows(page, request, 0, 1))[0][1]).toBe(preset.body.query);
  }
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-recent-filters')));
  const variants = recent.filter(item => item.body.query === 'A');
  expect(variants.map(item => item.body.caseSensitive).sort()).toEqual([false, true]);
  const entry = variants.find(item => item.body.caseSensitive);
  await page.locator('#recentFilterSelect').locator('xpath=ancestor::details').locator('summary').click();
  await page.locator('#recentFilterSelect').selectOption(`recent:${entry.id}`);
  await readyRows(page, count / 3);
  expect(hash(await readFile(path))).toBe(before);
});
}

test('saved XLSX filter and sort replay query semantics across worksheet generations', async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('saved.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const before = hash(await readFile(path));
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption('zh-cn');
  await clickControl(page, '#gridTabButton');
  await openFile(page, path);
  await importFilters(page, [{ id: 'blanks', name: 'Missing or empty', expression: "c9 = ''", body: { mode: 'values', column: 8, values: [], includeBlank: true } }]);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 299);
  await command(page, 'view.saveFilter');
  await command(page, 'column.sortDescending');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await command(page, 'view.saveSort');
  await command(page, 'view.clear');
  await page.locator('#workbookSheetSelect').selectOption('2');
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 2);
  expect(await rows(page, request, 0, 2)).toEqual([['900', 'other-sheet'], ['901', 'last']]);
  await page.locator('#workbookSheetSelect').selectOption('1');
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(3);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 299);
  await page.locator('.saved-sort-chip button').first().click();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  for (let start = 0; start < 299; start += 160) {
    expect(await rows(page, request, start, 160)).toEqual(Array.from({ length: Math.min(160, 299 - start) }, (_, i) => [String(299 - start - i), 'value']));
  }
  await command(page, 'view.importSavedSets');
  const unchanged = await page.evaluate(() => localStorage.getItem('opencsv-saved-filters'));
  await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 999, filters: [{ expression: '1 = 1' }] }));
  await page.locator('#applySavedViewImportButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', 'error');
  expect(await page.evaluate(() => localStorage.getItem('opencsv-saved-filters'))).toBe(unchanged);
  const queries = [];
  page.on('request', request => { if (/\/api\/(filter|sort)\/start$/.test(request.url())) queries.push(request.url()); });
  await page.locator('#savedViewImportText').fill(JSON.stringify({ kind: 'opencsv-saved-views', version: 2,
    filters: [{ expression: '1 = 1', body: { mode: false, query: 'value' } }] }));
  await page.locator('#applySavedViewImportButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:0');
  expect(await page.evaluate(() => localStorage.getItem('opencsv-saved-filters'))).toBe(unchanged);
  await clickControl(page, '#gridTabButton');
  expect((await snapshot(page)).sourceRowCount).toBe(299);
  expect(queries).toEqual([]);
  expect(hash(await readFile(path))).toBe(before);
});

test('a late saved value-filter response cannot replace another editable tab', async ({ page }, info) => {
  const first = await fixture(info, 'first.csv', csv(12));
  const second = await fixture(info, 'second.csv', 'id,value\n101,untouched\n102,other\n');
  await page.goto('/');
  await openFile(page, first);
  await importFilters(page, [{ expression: "c2 = '001'", body: { mode: 'values', column: 1, values: ['001'] } }]);
  let started, release;
  const pending = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/api/filter-values', async route => {
    const response = await route.fetch();
    started();
    await held;
    await route.fulfill({ response });
  });
  await page.locator('.saved-filter-chip button').first().click();
  await pending;
  const opened = await openFile(page, second);
  const returned = page.waitForResponse(response => response.url().endsWith('/api/filter-values'));
  release();
  await (await returned).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const state = await snapshot(page, [0, 1]);
  expect(state.documentId).toBe(opened.documentId);
  expect(state.viewMapped).toBe(false);
  expect(state.records.map(row => row.values)).toEqual([['101', 'untouched'], ['102', 'other']]);
  await expect(page.locator('body')).toHaveAttribute('data-active-filter', '');
});
