import { test, expect, fixture, openFile, command, snapshot, clickControl, cell, populatedPixels } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const values = ['10', '2', '001', '1.0', '9007199254740993', '9007199254740992',
  '2024-01-02', '2023-12-31', 'not-a-date', 'A', 'z', '\u4e2d', '\ud83d\ude00', '', ' ', 'NaN', '-2', '1e0',
  '2024-01-01T00:00:00Z', '2024-01-01T01:00:00+01:00'];
// Finite ranks are independent of the application's parsers and projected keys.
const numbers = new Map([[16, 0], [2, 1], [3, 1], [17, 1], [1, 2], [0, 3], [5, 4], [4, 5]]);
const dates = new Map([[7, 0], [18, 1], [19, 1], [6, 2]]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const record = (source, padding) => [String(source), values[(source - 1) % values.length], source % 3 ? 'keep' : 'drop', padding];
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));

function valueKey(index, mode) {
  const text = values[index];
  if (!text) return [3, ''];
  if (mode === 'number') return numbers.has(index) ? [0, numbers.get(index)] : [1, text];
  if (mode === 'date') return dates.has(index) ? [0, dates.get(index)] : [1, text];
  if (mode === 'auto') return numbers.has(index) ? [0, numbers.get(index)] : dates.has(index) ? [1, dates.get(index)] : [2, text];
  return [0, mode === 'length' ? Array.from(text).length : text];
}

function ordered(input, keys) {
  return input.map((source, ordinal) => ({ source, ordinal })).sort((a, b) => {
    for (const key of keys) {
      const project = source => key.column === 1 ? valueKey((source - 1) % values.length, key.mode)
        : [0, key.column === 0 ? source : source % 3 ? 'keep' : 'drop'];
      const left = project(a.source), right = project(b.source);
      if (left[0] !== right[0]) return left[0] - right[0];
      const compared = typeof left[1] === 'number' ? left[1] - right[1] : Buffer.compare(Buffer.from(left[1]), Buffer.from(right[1]));
      if (compared) return key.descending ? -compared : compared;
    }
    return a.ordinal - b.ordinal;
  }).map(row => row.source);
}

async function openColumn(page, column) {
  const state = await snapshot(page);
  const x = state.rowNumberWidth + state.columns.slice(0, column + 1).reduce((sum, item) => sum + item.width, 0) - 15 - state.scrollX;
  await page.locator('#grid').click({ position: { x, y: 20 } });
  await expect(page.locator('#columnMenu')).toBeVisible();
}

async function applyMode(page, key, append = false) {
  const before = await snapshot(page);
  await openColumn(page, key.column);
  await page.locator('#columnSortMode').selectOption(key.mode);
  const endpoint = before.largeRead ? '/api/sort/start' : '/api/sort';
  const sent = page.waitForRequest(request => new URL(request.url()).pathname === endpoint);
  await page.locator(`#column${append ? 'Add' : ''}Sort${key.descending ? 'Desc' : 'Asc'}`).click();
  const body = (await sent).postDataJSON();
  const keys = before.largeRead ? body.options.keys : body.keys;
  expect(keys.at(-1)).toMatchObject(key);
  if (before.largeRead) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(before.largeView?.viewVersion ?? 0);
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  } else {
    await expect(page.locator('#columnMenu')).toBeHidden();
    await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', String(keys.length));
  }
  return keys;
}

async function assertRows(page, request, expected, padding) {
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe(String(expected[0]));
  const state = await snapshot(page);
  expect(state.sourceRowCount).toBe(expected.length);
  for (let start = 0; start < expected.length; start += 160) {
    const response = state.largeRead
      ? await request.post('/api/view/window', { data: { ...identity(state.largeView), start, count: 160 } })
      : await request.get(`/api/window?id=${state.documentId}&start=${start}&count=160`);
    expect(response.ok()).toBe(true);
    const window = await response.json(), sources = expected.slice(start, start + 160);
    expect(window.sourceRows).toEqual(sources);
    expect(window.rows).toEqual(sources.map(source => record(source, padding)));
  }
}

for (const format of ['small-csv', 'large-csv', 'utf16-csv', 'xlsx']) {
test(`${format} explicit sort modes preserve full order, composition and replay`, async ({ page, request }, info) => {
  const count = format === 'small-csv' ? 40 : 5000;
  const padding = format === 'small-csv' ? '' : 'p'.repeat(2300);
  const sources = Array.from({ length: count }, (_, index) => index + 1);
  const csv = 'id,value,group,payload\n' + sources.map(source => record(source, padding).join(',')).join('\n');
  let path = await fixture(info, 'modes.csv', format === 'utf16-csv'
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]) : csv);
  if (format === 'xlsx') {
    await mkdir(info.outputDir, { recursive: true });
    const workbook = info.outputPath('modes.xlsx');
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', workbook, '-workbook-ui-csv', path], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    path = workbook;
  }
  const before = hash(await readFile(path));
  await page.goto('/');
  const chinese = format === 'xlsx' || format === 'utf16-csv';
  if (chinese) {
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption('zh-cn');
    await clickControl(page, '#gridTabButton');
  }
  const opened = await openFile(page, path);
  expect(Boolean(opened.largeRead)).toBe(format !== 'small-csv');
  if (format === 'xlsx') {
    expect(opened.document.preview.length).toBeGreaterThanOrEqual(2);
    expect(opened.document.preview.length).toBeLessThan(160);
    expect(Buffer.byteLength(JSON.stringify(opened.document))).toBeLessThanOrEqual(256 << 10);
    expect(opened.document.preview[1]).toEqual(record(1, padding));
  }
  for (const mode of ['auto', 'number', 'date', 'length', 'text']) {
    for (const descending of [false, true]) {
      await command(page, 'view.clear');
      const key = { column: 1, mode, descending };
      await applyMode(page, key);
      await assertRows(page, request, ordered(sources, [key]), padding);
      await openColumn(page, 1);
      await expect(page.locator('#columnSortMode')).toHaveValue(mode);
      await page.keyboard.press('Escape');
    }
  }
  // The toolbar flips direction without replacing an explicit Text key by inference.
  await cell(page, 0, 1);
  await page.locator('#sortButton').click();
  const textKey = { column: 1, mode: 'text', descending: false };
  await assertRows(page, request, ordered(sources, [textKey]), padding);
  await command(page, 'view.saveSort');
  await expect(page.locator('.saved-sort-chip')).toHaveCount(1);
  let saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
  expect(saved[0].keys[0]).toMatchObject(textKey);
  await command(page, 'view.clear');
  await page.locator('.saved-sort-chip button').first().click();
  await assertRows(page, request, ordered(sources, [textKey]), padding);
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('where id >= 20');
  await clickControl(page, '#filterButton');
  const filtered = sources.filter(source => source >= 20);
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(filtered.length);
  const keys = [{ column: 2, mode: 'text', descending: false }, { column: 1, mode: 'number', descending: true },
    { column: 0, mode: 'number', descending: false }];
  for (let index = 0; index < keys.length; index++) await applyMode(page, keys[index], index > 0);
  const expected = ordered(filtered, keys);
  await assertRows(page, request, expected, padding);
  await command(page, 'view.saveCombined');
  await expect(page.locator('.saved-view-chip')).toHaveCount(1);
  saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
  const combined = saved.find(item => item.filter);
  expect(combined.keys.slice(0, 3).map(({ column, mode, descending }) => ({ column, mode, descending }))).toEqual(keys);
  expect(JSON.stringify(combined)).not.toContain('sourceRows');
  await command(page, 'view.clear');
  await page.locator('.saved-view-chip button').first().click();
  await assertRows(page, request, expected, padding);
  if (format === 'small-csv') {
    await openColumn(page, 0);
    await page.locator('#columnHide').click();
    await openColumn(page, 0);
    await expect(page.locator('#columnSortMode')).toHaveValue('number');
    await page.locator('#columnSortMode').selectOption('text');
    const sent = page.waitForRequest(request => new URL(request.url()).pathname === '/api/sort');
    await page.locator('#columnSortAsc').click();
    expect((await sent).postDataJSON().keys[0]).toMatchObject(textKey);
    await assertRows(page, request, ordered(expected, [textKey]), padding);
    await openColumn(page, 0);
    await page.locator('#columnShowAll').click();
    for (let index = 0; index < keys.length; index++) await applyMode(page, keys[index], index > 0);
    await assertRows(page, request, expected, padding);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    await cell(page, 0, 1);
    await openColumn(page, 1);
    await page.locator('#columnSortMode').selectOption('auto');
    await expect(page.locator('#columnSortMode option[value="auto"]')).toHaveText(chinese ? '\u81ea\u52a8\uff1a\u6570\u5b57 > \u65e5\u671f > \u6587\u672c' : 'Auto: Number > Date > Text');
    const geometry = await page.locator('#columnMenu').evaluate(menu => {
      const bounds = menu.getBoundingClientRect(), mode = menu.querySelector('#columnSortMode').getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, modeLeft: mode.left, modeRight: mode.right };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(width);
    expect(geometry.top).toBeGreaterThanOrEqual(0);
    expect(geometry.bottom).toBeLessThanOrEqual(900);
    expect(geometry.modeLeft).toBeGreaterThanOrEqual(geometry.left);
    expect(geometry.modeRight).toBeLessThanOrEqual(geometry.right);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`modes-${width}.png`) });
    await page.keyboard.press('Escape');
    await openColumn(page, 1);
    await expect(page.locator('#columnSortMode')).toHaveValue('number');
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  if (format === 'large-csv') {
    await applyMode(page, { column: 1, mode: 'text', descending: false });
    const other = await fixture(info, 'other.csv', 'id,value\n1,2\n2,10\n');
    await openFile(page, other);
    await openColumn(page, 1);
    await expect(page.locator('#columnSortMode')).toHaveValue('number');
    await page.keyboard.press('Escape');
    await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-button`).click();
    await openColumn(page, 1);
    await expect(page.locator('#columnSortMode')).toHaveValue('text');
    await page.keyboard.press('Escape');
  }
  if (format === 'xlsx') {
    await applyMode(page, { column: 1, mode: 'text', descending: false });
    await page.getByRole('tab', { name: 'Other', exact: true }).click();
    await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBeGreaterThan(1);
    await openColumn(page, 1);
    await expect(page.locator('#columnSortMode')).toHaveValue('number');
    await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', '0');
    await page.keyboard.press('Escape');
  }
  expect(hash(await readFile(path))).toBe(before);
});
}
