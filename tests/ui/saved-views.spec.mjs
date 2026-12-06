import { test, expect, fixture, openFile, command, snapshot, clickControl, cell, editCell } from './helpers.mjs';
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

async function sortColumn(page, column, commandID) {
  const before = await snapshot(page);
  await cell(page, 0, column);
  await command(page, commandID);
  if (before.largeRead) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(before.largeView?.viewVersion ?? 0);
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  }
  await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', '1');
}

async function assertRows(page, request, expected) {
  await readyRows(page, expected.length);
  for (let start = 0; start < expected.length; start += 160) {
    expect(await rows(page, request, start, 160)).toEqual(expected.slice(start, start + 160));
  }
}

for (const count of [12, 30000]) {
test(`combined presets retain inherited stable ties across ${count} CSV rows`, async ({ page, request }, info) => {
  const path = await fixture(info, 'combined.csv', csv(count));
  const before = hash(await readFile(path));
  await page.goto('/');
  await openFile(page, path);
  const filter = { expression: 'display only', body: { mode: 'values', column: 1, values: ['001', '1', 'A', 'a'] } };
  await importFilters(page, [filter]);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, count * 2 / 3);
  await sortColumn(page, 0, 'column.sortDescending');
  await sortColumn(page, 1, 'column.sortLengthAscending');
  const expected = Array.from({ length: count }, (_, i) => record(i + 1))
    .filter(row => filter.body.values.includes(row[1]))
    .sort((a, b) => a[1].length - b[1].length || Number(b[0]) - Number(a[0]));
  await assertRows(page, request, expected);
  if (count === 12) {
    await command(page, 'edit.undo');
    await assertRows(page, request, [...expected].sort((a, b) => Number(b[0]) - Number(a[0])));
    await command(page, 'edit.redo');
    await assertRows(page, request, expected);
  }
  await page.locator('.active-sort-chip [data-command="view.saveCombined"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-saved-sort-count', '1');
  let saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
  expect(saved).toHaveLength(1);
  expect(saved[0].filter.body.values).toEqual(['001', '1', 'A', 'a']);
  expect(saved[0].keys.map(key => [key.column, key.mode, key.descending])).toEqual([[1, 'length', false], [0, 'number', true]]);
  expect(saved[0]).not.toHaveProperty('rows');
  await expect(page.locator('.saved-view-chip span')).toHaveText(`Saved view: ${saved[0].name}`);
  await command(page, 'view.clear');
  await readyRows(page, count);
  const requests = [];
  const capture = request => { if (/\/api\/(filter|sort)\/start$/.test(request.url())) requests.push(request.postDataJSON()); };
  page.on('request', capture);
  await page.locator('.saved-view-chip button').first().click();
  await assertRows(page, request, expected);
  if (count > 12) {
    expect(requests).toHaveLength(1);
    expect(requests[0].options.filter).toEqual(saved[0].filter.body);
  }
  page.off('request', capture);
  await command(page, 'view.exportSavedSets');
  const exported = await page.evaluate(() => window.__opencsvLastSavedViewExportText);
  expect(JSON.parse(exported).version).toBe(3);
  expect(JSON.parse(exported).sorts[0]).toEqual(saved[0]);
  await command(page, 'view.importSavedSets');
  await page.locator('#resetSavedViewsButton').click();
  await command(page, 'view.importSavedSets');
  await page.locator('#savedViewImportText').fill(exported);
  await page.locator('#applySavedViewImportButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '1:1');
  await clickControl(page, '#gridTabButton');
  await command(page, 'view.clear');
  await readyRows(page, count);
  await page.locator('.saved-view-chip button').first().click();
  await assertRows(page, request, expected);
  if (count === 12) {
    // Same ordering with a different exact predicate is a different preset.
    const different = structuredClone(saved[0]);
    delete different.id;
    different.filter.body.values = ['1'];
    await command(page, 'view.importSavedSets');
    await page.locator('#savedViewImportText').fill(JSON.stringify({ sorts: [different,
      { ...different, filter: { expression: '1 = 1', body: { mode: false } } },
      { ...different, keys: [{ column: 0, mode: 'unsupported' }] },
      { ...different, keys: [...different.keys, { column: -1, mode: 'text' }] },
      { ...different, stable: false }, { ...different, stable: 'false' },
      { ...different, keys: Array(65).fill(different.keys[0]) }] }));
    await page.locator('#applySavedViewImportButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '0:1');
    saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
    expect(saved).toHaveLength(2);
    expect(new Set(saved.map(item => item.id)).size).toBe(2);
    await clickControl(page, '#gridTabButton');
    await page.screenshot({ path: info.outputPath('combined-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.active-sort-chip').scrollIntoViewIfNeeded();
    const geometry = await page.locator('.active-sort-chip').evaluate(element => {
      const box = element.getBoundingClientRect();
      return { width: box.width, children: [...element.children].map(child => {
        const rect = child.getBoundingClientRect();
        return { left: rect.left - box.left, right: rect.right - box.left };
      }) };
    });
    for (const child of geometry.children) { expect(child.left).toBeGreaterThanOrEqual(0); expect(child.right).toBeLessThanOrEqual(geometry.width); }
    await page.screenshot({ path: info.outputPath('combined-narrow.png') });
  }
  expect(hash(await readFile(path))).toBe(before);
});
}

test('editing a tie-breaking column invalidates replay until the source filter is reapplied', async ({ page, request }, info) => {
  const path = await fixture(info, 'edited-ties.csv', csv(12));
  await page.goto('/');
  await openFile(page, path);
  await importFilters(page, [{ expression: "c2 = '001'", body: { mode: 'values', column: 1, values: ['001'] } }]);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 2);
  await sortColumn(page, 0, 'column.sortDescending');
  const save = page.locator('.active-sort-chip [data-command="view.saveCombined"]');
  await expect(save).toBeEnabled();
  await editCell(page, 0, 2, 'unrelated edit');
  await expect(save).toBeEnabled();
  await editCell(page, 0, 0, '-1');
  await expect(save).toBeDisabled();
  await sortColumn(page, 1, 'column.sortLengthAscending');
  await expect(save).toBeDisabled();
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 2);
  await sortColumn(page, 0, 'column.sortDescending');
  await expect(save).toBeEnabled();
  await save.click();
  await command(page, 'view.clear');
  await page.locator('.saved-view-chip button').first().click();
  await expect.poll(async () => (await rows(page, request, 0, 2)).map(row => row[0])).toEqual(['1', '-1']);
});

test('combined XLSX preset replays the complete order on another worksheet', async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('combined.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const before = hash(await readFile(path));
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption('zh-cn');
  await clickControl(page, '#gridTabButton');
  await openFile(page, path);
  await importFilters(page, [{ expression: "c9 = ''", body: { mode: 'values', column: 8, values: [], includeBlank: true } }]);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 299);
  await sortColumn(page, 0, 'column.sortDescending');
  await sortColumn(page, 1, 'column.sortLengthAscending');
  await command(page, 'view.saveCombined');
  await expect(page.locator('.saved-view-chip')).toHaveCount(1);
  const savedName = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts'))[0].name);
  await expect(page.locator('.saved-view-chip span')).toHaveText(`\u5df2\u4fdd\u5b58\u89c6\u56fe\uff1a${savedName}`);
  await page.screenshot({ path: info.outputPath('combined-zh.png') });
  await command(page, 'view.clear');
  await page.locator('.saved-view-chip button').first().click();
  await assertRows(page, request, Array.from({ length: 299 }, (_, i) => [String(299 - i), 'value']));
  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await page.locator('.saved-view-chip button').first().click();
  await expect.poll(async () => (await snapshot(page)).largeView?.sortKeys?.length).toBe(2);
  await assertRows(page, request, [['901', 'last'], ['900', 'other-sheet']]);
  expect(hash(await readFile(path))).toBe(before);
});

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
  await expect(page.locator('body')).toHaveAttribute('data-saved-filter-count', '1');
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
  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await page.locator('.saved-filter-chip button').first().click();
  await readyRows(page, 2);
  expect(await rows(page, request, 0, 2)).toEqual([['900', 'other-sheet'], ['901', 'last']]);
  await page.locator('#workbookTabs [data-sheet-index="1"]').click();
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
  await sortColumn(page, 0, 'column.sortDescending');
  await importFilters(page, [{ expression: "c2 = '001'", body: { mode: 'values', column: 1, values: ['001'] } }]);
  const sorts = [];
  page.on('request', request => { if (request.url().endsWith('/api/sort')) sorts.push(request.postDataJSON()); });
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
  expect(sorts).toEqual([]);
  await expect(page.locator('body')).toHaveAttribute('data-active-filter', '');
});

test('combined editable replay does not inherit unrelated active sort ties', async ({ page, request }, info) => {
  const path = await fixture(info, 'isolated-combined.csv', csv(12));
  await page.goto('/');
  await openFile(page, path);
  await sortColumn(page, 0, 'column.sortDescending');
  await command(page, 'view.importSavedSets');
  await page.locator('#savedViewImportText').fill(JSON.stringify({ version: 3, sorts: [{
    keys: [{ column: 1, mode: 'length', descending: false }],
    filter: { expression: 'all rows', body: { mode: 'sql', expression: '1 = 1' } },
  }] }));
  await page.locator('#applySavedViewImportButton').click();
  await clickControl(page, '#gridTabButton');
  const sorts = [];
  page.on('request', request => { if (request.url().endsWith('/api/sort')) sorts.push(request.postDataJSON()); });
  const sorted = page.waitForResponse(response => response.url().endsWith('/api/sort'));
  await page.locator('.saved-view-chip button').first().click();
  expect((await sorted).ok()).toBe(true);
  const expected = Array.from({ length: 12 }, (_, i) => record(i + 1))
    .sort((a, b) => Number(!a[1]) - Number(!b[1]) || a[1].length - b[1].length || Number(a[0]) - Number(b[0]));
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe(expected[0][0]);
  await assertRows(page, request, expected);
  expect(sorts).toHaveLength(1);
  expect(sorts[0].keys).toHaveLength(1);
  expect(sorts[0].keys[0]).toMatchObject({ column: 1, mode: 'length', descending: false });
});

test('a late combined filter never starts sorting a different editable tab', async ({ page }, info) => {
  const first = await fixture(info, 'combined-first.csv', csv(12));
  const second = await fixture(info, 'combined-second.csv', 'id,value\n101,untouched\n102,other\n');
  await page.goto('/');
  await openFile(page, first);
  await command(page, 'view.importSavedSets');
  await page.locator('#savedViewImportText').fill(JSON.stringify({ version: 3, sorts: [{
    keys: [{ column: 0, mode: 'number', descending: true }],
    filter: { expression: "c2 = '001'", body: { mode: 'values', column: 1, values: ['001'] } },
  }] }));
  await page.locator('#applySavedViewImportButton').click();
  await clickControl(page, '#gridTabButton');
  let started, release;
  const pending = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const sorts = [];
  page.on('request', request => { if (request.url().endsWith('/api/sort')) sorts.push(request.postDataJSON()); });
  await page.route('**/api/filter-values', async route => {
    const response = await route.fetch();
    started();
    await held;
    await route.fulfill({ response });
  });
  await page.locator('.saved-view-chip button').first().click();
  await pending;
  const opened = await openFile(page, second);
  const returned = page.waitForResponse(response => response.url().endsWith('/api/filter-values'));
  release();
  await (await returned).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await snapshot(page)).documentId).toBe(opened.documentId);
  expect((await snapshot(page)).viewMapped).toBe(false);
  expect(sorts).toEqual([]);
});
