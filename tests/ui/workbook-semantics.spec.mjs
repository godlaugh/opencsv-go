import { test, expect, fixture, openFile, command, snapshot, clickControl, populatedPixels, apiRows, editCell } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const headers = ['id', 'date', 'amount', 'name', 'flag', 'error', 'cached', 'missing', 'merged', 'sparse', 'time', 'custom', 'number', 'iso', 'month', 'elapsed', 'conditional', 'literal', 'regional_date', 'regional_time', 'thai_datetime', 'thai_elapsed', 'ambiguous'];
const sources = Array.from({ length: 320 }, (_, i) => i + 1);
const hash = data => createHash('sha256').update(data).digest('hex');
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));

function record(source) {
  if (source === 2) return Array(headers.length).fill('');
  // Calendar arithmetic is independent of Excel serials and the production decoder.
  const date = new Date(Date.UTC(2011, 6, 5 + (source - 1) % 10)).toISOString().slice(0, 10);
  return [String(source), date, `${source % 7 - 3}.25`, source % 2 ? '\u4e2d\u6587 name' : 'Tokyo city',
    source % 2 ? 'FALSE' : 'TRUE', source % 7 ? 'ok' : '#N/A', String(source + 1), source % 13 ? 'present' : '',
    source === 1 ? 'merged' : '', source > 1 && source % 2 ? 'stored' : '', '12:00:00', `${date} 12:00:00`, '0.125', '2011-07-05T01:02:03Z',
    date, `${source % 7 - 3}.25`, source % 2 ? date : '42', '123.4500', date, '12:00:00', `${date} 12:00:00`, `${source % 7 - 3}.25`, '42.1250'];
}

test('date Builder conditions exclude invalid values and retain SQL handoff parity', async ({ page, request }, info) => {
  const data = 'id,date\n1,\n2,invalid\n3,2011-07-04\n4,2011-07-05\n5,2011-07-06\n6, \n';
  const path = await fixture(info, 'date-predicates.csv', data);
  await page.goto('/');
  await openFile(page, path);
  for (const [operator, ids] of [['dateEquals', ['4']], ['dateBefore', ['3']], ['dateAfter', ['5']],
    ['dateOnOrBefore', ['3', '4']], ['dateOnOrAfter', ['4', '5']]]) {
    await page.locator('#filterBuilderButton').click();
    await page.locator('#conditionColumn').selectOption('1');
    await page.locator('#conditionOperator').selectOption(operator);
    await page.locator('#conditionValue').fill('2011-07-05');
    await changeFilter(page, () => page.locator('#applyConditionButton').click());
    await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(ids);
    await command(page, 'view.openFilterInSQL');
    await expect(page.locator('#sqlInput')).toHaveValue(/date\("date"\)/);
    const sql = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sql');
    await page.locator('#runSqlButton').click();
    expect((await sql).ok()).toBe(true);
    await expect(page.locator('#sqlResult tbody tr')).toHaveCount(ids.length);
    await expect(page.locator('#sqlResult tbody tr td:first-child')).toHaveText(ids);
    await clickControl(page, '#gridTabButton');
  }
  expect(await readFile(path, 'utf8')).toBe(data);
});

function ordered(input, descending = false) {
  return [...input].sort((a, b) => {
    const left = record(a)[1], right = record(b)[1];
    if (!left || !right) return Number(!left) - Number(!right) || a - b;
    const compare = left < right ? -1 : left > right ? 1 : 0;
    return (descending ? -compare : compare) || a - b;
  });
}

async function openColumn(page, column) {
  const before = await snapshot(page);
  const bounds = await page.locator('#grid').boundingBox();
  const right = before.rowNumberWidth + before.columns.slice(0, column + 1).reduce((sum, item) => sum + item.width, 0);
  if (right - before.scrollX > bounds.width || right - before.scrollX < before.rowNumberWidth + 20) {
    await page.locator('#grid').hover();
    await page.mouse.wheel(Math.max(0, right - bounds.width + 24) - before.scrollX, 0);
    await expect.poll(async () => {
      const x = right - (await snapshot(page)).scrollX - 15;
      return x >= before.rowNumberWidth && x < bounds.width;
    }).toBe(true);
  }
  const state = await snapshot(page);
  const x = state.rowNumberWidth + state.columns.slice(0, column + 1).reduce((sum, item) => sum + item.width, 0) - 15 - state.scrollX;
  await page.locator('#grid').click({ position: { x, y: 20 } });
  await expect(page.locator('#columnMenu')).toBeVisible();
}

async function assertRows(page, request, expected, csvPadding, regionValue) {
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(expected.length);
  const state = await snapshot(page);
  if (state.largeRead) {
    if (state.viewMapped) await expect(page.locator('body')).toHaveAttribute('data-large-view-final', 'true');
    else expect(state.largeRead.totalRowsFinal).toBe(true);
  }
  for (let start = 0; start < Math.max(1, expected.length); start += 32) {
    const response = state.largeRead
      ? await request.post('/api/view/window', { data: { ...identity(state.largeView), start, count: 32 } })
      : await request.get(`/api/window?id=${state.documentId}&start=${start + (state.viewMapped ? 0 : 1)}&count=32`);
    expect(response.ok(), await response.text()).toBe(true);
    const window = await response.json(), ids = expected.slice(start, start + 32);
    expect(window.sourceRows || []).toEqual(ids);
    const width = headers.length + Number(csvPadding !== undefined);
    for (const row of window.rows) expect(row?.length || 0).toBeLessThanOrEqual(width);
    expect(window.rows.map(row => Array.from({ length: width }, (_, column) => row?.[column] ?? '')))
      .toEqual(ids.map(id => {
        const values = csvPadding === undefined ? record(id) : [...record(id), csvPadding];
        if (regionValue !== undefined && id !== 2) values[22] = regionValue;
        return values;
      }));
  }
}

async function changeFilter(page, action) {
  const before = await snapshot(page);
  const retainedSorts = Number(await page.locator('body').getAttribute('data-sort-key-count'));
  const sorted = !before.largeRead && retainedSorts
    ? page.waitForResponse(response => new URL(response.url()).pathname === '/api/sort') : null;
  const paths = before.largeRead ? ['/api/filter/start', '/api/sort/start'] : ['/api/filter', '/api/filter-values'];
  const response = page.waitForResponse(response => paths.includes(new URL(response.url()).pathname));
  await action();
  const reply = await response;
  expect(reply.ok(), await reply.text()).toBe(true);
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(true);
  if (before.largeRead) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(before.largeView.viewVersion);
    await expect(page.locator('body')).toHaveAttribute('data-large-view-state', 'ready');
  } else if (sorted) {
    const reply = await sorted;
    expect(reply.ok(), await reply.text()).toBe(true);
    await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', String(retainedSorts));
  }
}

const variants = ['small-csv', 'large-csv', ...['small', 'large'].flatMap(size => ['1900', '1904'].flatMap(epoch => ['path', 'chooser'].map(method => `${size}-${epoch}-${method}`)))];
for (const variant of variants.filter(value => !value.endsWith('csv'))) {
test(`${variant} applies a file-level format region across reopen and worksheet queries`, async ({ page, request }, info) => {
  const large = variant.startsWith('large'), chooser = variant.endsWith('chooser'), epoch1904 = variant.includes('1904');
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('region.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path,
    '-workbook-ui-semantics', `${large ? 'large' : 'small'}-${epoch1904 ? '1904' : '1900'}`], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const original = hash(await readFile(path));
  const date = epoch1904 ? '1904-02-12' : '1900-02-11';
  const region = chooser ? 'ko-kr' : 'zh-cn';
  const initialValue = chooser ? date : '03:00:00';
  await page.emulateMedia({ colorScheme: chooser ? 'dark' : 'light' });
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#openWorkbookRegionSelect').selectOption(region);
  if (chooser) {
    await page.locator('#fileInput').setInputFiles(path);
    await expect.poll(async () => (await snapshot(page)).documentId).toBeTruthy();
  } else await openFile(page, path);
  const waitReady = async () => {
    if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  };
  await waitReady();
  await assertRows(page, request, sources, undefined, initialValue);
  await expect(page.locator('#workbookNotice')).not.toContainText('319');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption('zh-cn');
  await clickControl(page, '#gridTabButton');
  await assertRows(page, request, sources, undefined, initialValue);

  const reopen = async (value, fail = false) => {
    const before = await snapshot(page);
    await clickControl(page, '#workbookRegionButton');
    await page.locator('#openWorkbookRegionSelect').selectOption(value);
    const response = page.waitForResponse(r => r.url().endsWith('/api/index-workbook-region'));
    await page.locator('#openButton').click();
    const reply = await response;
    if (fail) {
      expect(reply.status()).toBe(400);
      await expect(page.locator('#openFileError')).toContainText('injected region failure');
      await page.locator('#closeOpenFileButton').click();
      return;
    }
    expect(reply.ok(), await reply.text()).toBe(true);
    await expect(page.locator('#openFileDialog')).toBeHidden();
    await waitReady();
    expect((await snapshot(page)).documentId).toBe(before.documentId);
    if (large) expect((await snapshot(page)).largeRead.generation).toBe(before.largeRead.generation + 1);
    expect((await snapshot(page)).viewMapped).toBe(false);
  };
  await reopen('raw');
  await assertRows(page, request, sources, undefined, '42.1250');
  await expect(page.locator('#workbookNotice')).toContainText('319');
  await reopen('ja-jp');
  await assertRows(page, request, sources, undefined, date);
  await expect(page.locator('#workbookNotice')).not.toContainText('319');

  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findWholeButton').click();
  await page.locator('#commandInput').fill(date);
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('#findMatchCount')).toHaveText('1/319');
  await openColumn(page, 22);
  await page.locator('#columnSortMode').selectOption('date');
  await page.locator('#columnSortDesc').click();
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(true);
  if (large) await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await assertRows(page, request, [...sources.filter(id => id !== 2), 2], undefined, date);
  await changeFilter(page, async () => {
    await page.locator('#commandInput').fill(`where ambiguous = '${date}'`);
    await clickControl(page, '#filterButton');
  });
  const filtered = sources.filter(id => id !== 2);
  await assertRows(page, request, filtered, undefined, date);
  const state = await snapshot(page);
  const invalid = await request.post('/api/index-workbook-region', { data: {
    documentId: state.documentId, generation: state.largeRead?.generation || 0, numberFormatRegion: 'unknown',
  } });
  expect(invalid.status()).toBe(400);
  await assertRows(page, request, filtered, undefined, date);
  await page.route('**/api/index-workbook-region', route => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'injected region failure' }) }));
  await reopen('zh-tw', true);
  await page.unroute('**/api/index-workbook-region');
  await assertRows(page, request, filtered, undefined, date);
  await reopen('zh-tw');
  await assertRows(page, request, sources, undefined, '03:00:00');

  if (!chooser && !epoch1904) {
    for (const action of large ? ['dismiss', 'switch'] : ['dismiss', 'edit', 'switch']) {
    const originalId = (await snapshot(page)).documentId;
    let reached, release;
    const prepared = new Promise(done => { reached = done; });
    const held = new Promise(done => { release = done; });
    await page.route('**/api/index-workbook-region', async route => {
      const response = await route.fetch();
      reached();
      await held;
      await route.fulfill({ response });
    });
    try {
      await clickControl(page, '#workbookRegionButton');
      await page.locator('#openWorkbookRegionSelect').selectOption('ja-jp');
      const response = page.waitForResponse(r => r.url().endsWith('/api/index-workbook-region'));
      await page.locator('#openButton').click();
      await prepared;
      await page.locator('#closeOpenFileButton').click();
      let other;
      if (action === 'switch') {
        other = await openFile(page, await fixture(info, 'other-region.csv', 'id,name\n99,unrelated\n'));
      } else if (action === 'edit') {
        await page.locator('#grid').hover();
        await page.mouse.wheel(-(await snapshot(page)).scrollX, 0);
        await expect.poll(async () => (await snapshot(page)).scrollX).toBe(0);
        await editCell(page, 0, 0, 'edited');
        expect((await snapshot(page)).dirty).toBe(true);
        await page.locator('#inspectorToggleButton').click();
      }
      release();
      expect((await response).ok()).toBe(true);
      if (action === 'switch') {
        expect((await snapshot(page)).documentId).toBe(other.documentId);
        expect((await snapshot(page, [0])).records[0].values).toEqual(['99', 'unrelated']);
        await page.locator(`.file-button[data-document-id="${originalId}"]`).click();
        await expect.poll(async () => (await snapshot(page)).documentId).toBe(originalId);
      }
      await waitReady();
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[22]).toBe(date);
      if (action === 'edit') {
        expect((await snapshot(page)).dirty).toBe(true);
        expect((await snapshot(page, [0])).records[0].values?.[0]).toBe('edited');
        await command(page, 'edit.undo');
        await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('1');
        await expect.poll(async () => (await snapshot(page)).dirty).toBe(false);
        await assertRows(page, request, sources, undefined, date);
      }
    } finally {
      release();
      await page.unroute('**/api/index-workbook-region');
    }
    await reopen('zh-tw');
    }
  }

  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('900');
  const otherSheet = await snapshot(page);
  await page.locator('#workbookTabs [data-sheet-index="1"]').click();
  await expect.poll(async () => {
    const state = await snapshot(page, [0]);
    return { first: state.records[0].values?.[0], ...(large ? {
      worksheet: state.largeView?.worksheet, generation: state.largeRead?.generation,
    } : {}) };
  }).toEqual({ first: '1', ...(large ? {
    worksheet: 'xl/worksheets/sheet1.xml', generation: otherSheet.largeRead.generation + 1,
  } : {}) });
  await waitReady();
  await assertRows(page, request, sources, undefined, '03:00:00');
  await clickControl(page, '#workbookRegionButton');
  await expect(page.locator('#openWorkbookRegionSelect')).toHaveValue('zh-tw');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.locator('#openFileDialog').evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight && node.scrollWidth <= node.clientWidth;
    })).toBe(true);
    await page.screenshot({ path: info.outputPath(`region-dialog-${width}.png`) });
  }
  await page.locator('#closeOpenFileButton').click();
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  expect(hash(await readFile(path))).toBe(original);
  while (await page.locator('.file-tab-close').count()) {
    const count = await page.locator('.file-tab-close').count();
    await page.locator('.file-tab-close').first().click();
    await expect(page.locator('.file-tab-close')).toHaveCount(count - 1);
  }
});
}
for (const variant of variants) {
test(`${variant} preserves worksheet values through nested predicates and stable date sorting`, async ({ page, request }, info) => {
  const large = variant.startsWith('large'), workbook = !variant.endsWith('csv');
  const chooser = variant.endsWith('chooser'), epoch1904 = variant.includes('1904');
  const csvPadding = workbook ? undefined : large ? 'p'.repeat(40000) : 'payload';
  let path;
  if (workbook) {
    await mkdir(info.outputDir, { recursive: true });
    path = info.outputPath('semantics.xlsx');
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path,
      '-workbook-ui-semantics', `${large ? 'large' : 'small'}-${epoch1904 ? '1904' : '1900'}`], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
  } else {
    path = await fixture(info, 'semantics.csv', [...headers, 'payload'].join(',') + '\n' + sources.map(id => [...record(id), csvPadding].join(',')).join('\n'));
  }
  const beforeHash = hash(await readFile(path));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async value => { globalThis.copied = value; },
    write: async items => { globalThis.copied = await (await items[0].getType('text/plain')).text(); },
  } }));
  await page.emulateMedia({ colorScheme: chooser ? 'dark' : 'light' });
  await page.goto('/');
  if (chooser) {
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption('zh-cn');
    await clickControl(page, '#gridTabButton');
  }
  let releaseIndex;
  const indexGate = new Promise(done => { releaseIndex = done; });
  if (workbook && large) await page.route('**/api/index-status?*', async route => { await indexGate; await route.continue(); });
  try {
    if (chooser) {
      await page.keyboard.press('ControlOrMeta+o');
      await page.locator('#fileInput').setInputFiles(path);
      await expect.poll(async () => (await snapshot(page)).documentId).toBeTruthy();
    } else await openFile(page, path);
    if (workbook && large) {
      expect((await snapshot(page)).largeRead.ambiguousNumberFormats).toBe(158);
      await expect(page.locator('#workbookNotice')).toContainText(chooser ? '\u81f3\u5c11\u6709 158 \u4e2a\u5355\u5143\u683c' : 'at least 158 cells');
    }
  } finally { releaseIndex(); }
  expect(Boolean((await snapshot(page)).largeRead)).toBe(large);
  if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await assertRows(page, request, sources, csvPadding);
  if (workbook) {
    await expect(page.locator('#workbookNotice')).toContainText(chooser ? '24 \u4e2a' : '24 formula');
    await expect(page.locator('#workbookNotice')).toContainText(chooser ? '319 \u4e2a\u5355\u5143\u683c' : '319 cells');
    await expect(page.locator('#workbookNotice')).not.toContainText(chooser ? '\u81f3\u5c11' : 'at least');
    if (large) {
      await page.locator('#retryIndexButton').click();
      await expect.poll(async () => (await snapshot(page)).largeRead?.generation).toBe(2);
      await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
      expect((await snapshot(page)).largeRead.ambiguousNumberFormats).toBe(319);
    }
  }
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findWholeButton').click();
  for (const [query, count] of [['2011-07-05', 128], ['2011-07-05 12:00:00', 64], ['12:00:00', 638], ['Tokyo city', 159], ['#N/A', 45], ['annotation-only', 0]]) {
    await page.locator('#commandInput').fill(query);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('#findMatchCount')).toHaveText(count ? `1/${count}` : '0/0');
  }
  await page.locator('#filterBuilderButton').click();
  await page.locator('#conditionColumn').selectOption('1');
  await page.locator('#conditionOperator').selectOption('dateOnOrAfter');
  await page.locator('#conditionValue').fill('2011-07-10');
  await page.locator('#conditionPrimaryOpenGroup').selectOption('1');
  for (const [column, operator, value, join, start, end] of [
    ['1', 'dateOnOrBefore', '2011-07-12', 'AND', '0', '1'],
    ['2', 'gt', '1', 'OR', '1', '0'], ['4', 'booleanTrue', '', 'AND', '0', '1'],
  ]) {
    await page.locator('#addConditionButton').click();
    const row = page.locator('.condition-row-extra').last();
    for (const [field, option] of Object.entries({ column, operator, join, groupStart: start, groupEnd: end }))
      await row.locator(`[data-condition-field="${field}"]`).selectOption(option);
    if (value) await row.locator('[data-condition-field="value"]').fill(value);
  }
  await changeFilter(page, () => page.locator('#applyConditionButton').click());
  const filtered = sources.filter(id => {
    const row = record(id);
    return (row[1] >= '2011-07-10' && row[1] <= '2011-07-12') || (Number(row[2]) > 1 && row[4] === 'TRUE');
  });
  await assertRows(page, request, filtered, csvPadding);
  for (const descending of [true, false]) {
    const before = await snapshot(page);
    await openColumn(page, 1);
    await page.locator('#columnSortMode').selectOption('date');
    const response = page.waitForResponse(r => new URL(r.url()).pathname === (large ? '/api/sort/start' : '/api/sort'));
    await page.locator(descending ? '#columnSortDesc' : '#columnSortAsc').click();
    expect((await response).ok()).toBe(true);
    if (large) {
      await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(before.largeView.viewVersion);
      await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
    }
    await assertRows(page, request, ordered(filtered, descending), csvPadding);
  }
  const sorted = ordered(filtered), matches = sorted.filter(id => record(id)[3] === '\u4e2d\u6587 name');
  await page.locator('#commandInput').fill('\u4e2d\u6587 name');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('#findMatchCount')).toHaveText(`1/${matches.length}`);
  await page.locator('#findPrevButton').click();
  const tail = matches.at(-1), ordinal = sorted.indexOf(tail);
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(ordinal);
  await expect.poll(async () => (await snapshot(page, [ordinal])).records[0].source).toBe(tail);
  await expect(page.locator('body')).toHaveAttribute('data-find-highlight', `${ordinal}:3:0-7`);
  await command(page, 'edit.copyRowCsv');
  const copied = csvPadding === undefined ? record(tail) : [...record(tail), csvPadding];
  await expect.poll(() => page.evaluate(() => globalThis.copied)).toBe(copied.join(',') + (large ? '' : '\n'));
  if (workbook && epoch1904) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const notice = await page.locator('#workbookNotice').evaluate(node => {
        const box = node.getBoundingClientRect(), grid = document.querySelector('#grid').getBoundingClientRect();
        return { right: box.right, bottom: box.bottom, gridTop: grid.top, width: node.clientWidth, scroll: node.scrollWidth };
      });
      expect(notice.right).toBeLessThanOrEqual(width);
      expect(notice.bottom).toBeLessThanOrEqual(notice.gridTop);
      expect(notice.scroll).toBeLessThanOrEqual(notice.width);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath(`semantics-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  for (const [query, expected] of [['where 0 = 1', []], ['where 1 = 1', ordered(sources)]]) {
    await changeFilter(page, async () => {
      await page.locator('#commandInput').fill(query);
      await clickControl(page, '#filterButton');
    });
    await assertRows(page, request, expected, csvPadding);
  }
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(false);
  await assertRows(page, request, sources, csvPadding);
  const elapsedOrder = [...sources].sort((a, b) => Number(!record(a)[15]) - Number(!record(b)[15])
    || Number(record(a)[15]) - Number(record(b)[15]) || a - b);
  const beforeElapsed = await snapshot(page);
  await openColumn(page, 15);
  await page.locator('#columnSortMode').selectOption('number');
  const sortedElapsed = page.waitForResponse(response => new URL(response.url()).pathname === (large ? '/api/sort/start' : '/api/sort'));
  await page.locator('#columnSortAsc').click();
  expect((await sortedElapsed).ok()).toBe(true);
  if (large) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(beforeElapsed.largeView.viewVersion);
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  } else await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', '1');
  await assertRows(page, request, elapsedOrder, csvPadding);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[15]).toBe(record(elapsedOrder[0])[15]);
  await page.screenshot({ path: info.outputPath('elapsed-columns.png') });
  await changeFilter(page, async () => {
    await page.locator('#commandInput').fill('where elapsed >= 1');
    await clickControl(page, '#filterButton');
  });
  await assertRows(page, request, elapsedOrder.filter(id => Number(record(id)[15]) >= 1), csvPadding);
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(false);
  await assertRows(page, request, sources, csvPadding);
  const beforeRegional = await snapshot(page);
  await openColumn(page, 18);
  await page.locator('#columnSortMode').selectOption('date');
  const sortedRegional = page.waitForResponse(response => new URL(response.url()).pathname === (large ? '/api/sort/start' : '/api/sort'));
  await page.locator('#columnSortDesc').click();
  expect((await sortedRegional).ok()).toBe(true);
  if (large) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(beforeRegional.largeView.viewVersion);
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  }
  await assertRows(page, request, ordered(sources, true), csvPadding);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[18]).toBe('2011-07-14');
  await page.screenshot({ path: info.outputPath('regional-columns.png') });
  await changeFilter(page, async () => {
    await page.locator('#commandInput').fill("where regional_date >= '2011-07-10'");
    await clickControl(page, '#filterButton');
  });
  await assertRows(page, request, ordered(sources, true).filter(id => record(id)[18] >= '2011-07-10'), csvPadding);
  if (workbook) await expect(page.locator('#workbookNotice')).toContainText(chooser ? '319 \u4e2a\u5355\u5143\u683c' : '319 cells');
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(false);
  await assertRows(page, request, sources, csvPadding);
  let retained = sources;
  if (large) {
    await openColumn(page, 0);
    await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-column-values-distinct', '320');
    await expect(page.locator('#columnMenuValues input')).toHaveCount(100);
    await page.locator('#columnMenuValues input[value="1"]').check();
    await page.locator('#largeValuesNext').click();
    await page.locator('#columnMenuValues input[value="150"]').check();
    await page.locator('#largeValuesQuery').fill('319');
    await expect(page.locator('#columnMenuValues input')).toHaveCount(1);
    await page.locator('#columnMenuValues input[value="319"]').check();
    await changeFilter(page, () => page.locator('#columnApplyValues').click());
    retained = [1, 150, 319];
    await assertRows(page, request, retained, csvPadding);
  }
  if (workbook) {
    const failed = page.waitForResponse(r => new URL(r.url()).pathname === (large ? '/api/worksheet' : '/api/open'));
    await page.locator('#workbookTabs [data-sheet-index="3"]').click();
    expect((await failed).ok()).toBe(false);
    await expect(page.locator('body')).toHaveAttribute('data-workbook-sheet', 'Data');
    await assertRows(page, request, retained, csvPadding);
    await page.locator('#workbookTabs [data-sheet-index="2"]').click();
    await expect(page.locator('body')).toHaveAttribute('data-workbook-sheet', 'Other');
    await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.slice(0, 4))
      .toEqual(['900', epoch1904 ? '1904-01-01' : '1900-01-01', '', 'Other']);
    await expect(page.locator('#workbookNotice')).toBeHidden();
    await page.locator('#workbookTabs [data-sheet-index="1"]').click();
    await expect(page.locator('body')).toHaveAttribute('data-workbook-sheet', 'Data');
    if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
    await assertRows(page, request, sources, csvPadding);
  }
  expect(hash(await readFile(path))).toBe(beforeHash);
  while (await page.locator('.file-tab-close').count()) {
    const count = await page.locator('.file-tab-close').count();
    await page.locator('.file-tab-close').first().click();
    await expect(page.locator('.file-tab-close')).toHaveCount(count - 1);
  }
});
}
