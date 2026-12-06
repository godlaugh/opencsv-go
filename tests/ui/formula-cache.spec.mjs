import { test, expect, fixture, openFile, command, snapshot, clickControl, cell, populatedPixels } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, utimes } from 'node:fs/promises';
import { resolve } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = state => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, state.largeView?.[key]]));
async function rows(page, request, count, start = 0) {
  const state = await snapshot(page);
  const response = state.largeRead
    ? await request.post('/api/view/window', { data: { ...identity(state), start, count, display: true } })
    : await request.get(`/api/window?id=${state.documentId}&start=${start + (state.viewMapped ? 0 : 1)}&count=${count}`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).rows;
}

for (const size of ['small', 'large']) for (const method of ['path', 'chooser']) {
test(`${size} XLSX ${method} reports unavailable formulas without inventing zero or false`, async ({ page, request }, info) => {
  const large = size === 'large', chinese = method === 'chooser';
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('formulas.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path, '-workbook-ui-formulas', size], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const before = hash(await readFile(path));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async value => { globalThis.copied = value; },
    write: async items => { globalThis.copied = await (await items[0].getType('text/plain')).text(); },
  } }));
  await page.emulateMedia({ colorScheme: chinese ? 'dark' : 'light' });
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption(chinese ? 'zh-cn' : 'en');
  await clickControl(page, '#gridTabButton');
  let release;
  const hold = new Promise(done => { release = done; });
  if (large) await page.route('**/api/index-status?*', async route => { await hold; await route.continue(); });
  let opened;
  try {
    if (method === 'path') opened = await openFile(page, path);
    else {
      await page.keyboard.press('ControlOrMeta+o');
      const reply = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()) || response.url().endsWith('/api/upload-open'));
      await page.locator('#fileInput').setInputFiles(path);
      opened = await (await reply).json();
      expect(opened.error).toBeUndefined();
      await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
    }
    expect(Boolean(opened.largeRead)).toBe(large);
    expect(opened.document.preview.slice(1, 6)).toEqual([['1', '0'], ['2', ''], ['3', 'FALSE'], ['4', ''], ['5', '']]);
    if (large) {
      expect(opened.largeRead.missingFormulaCaches).toBe(2);
      await expect(page.locator('#workbookNotice')).toContainText(chinese ? '\u81f3\u5c11\u6709 2' : 'at least 2');
    }
  } finally { release(); }
  if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await expect(page.locator('#workbookNotice')).toContainText(chinese ? '3 \u4e2a\u516c\u5f0f\u7ed3\u679c\u4e0d\u53ef\u7528' : '3 formula results unavailable');
  await expect(page.locator('#workbookNotice')).not.toContainText(chinese ? '\u81f3\u5c11' : 'at least');
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findWholeButton').click();
  for (const [query, row, col] of [['0', 0, 1], ['FALSE', 2, 1]]) {
    await page.locator('#commandInput').fill(query);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('#findMatchCount')).toHaveText('1/1');
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row, col });
  }
  await page.locator('#commandInput').fill('1+1');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('#findMatchCount')).toHaveText('0/0');
  await cell(page, 0, 1);
  await command(page, 'column.filterBlanks');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(4);
  await expect.poll(() => rows(page, request, 4)).toEqual([['2', ''], ['4', ''], ['5', ''], ['300', '']]);
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  if (large) await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await expect.poll(() => rows(page, request, 4)).toEqual([['300', ''], ['5', ''], ['4', ''], ['2', '']]);
  await command(page, 'edit.copyRowCsv');
  await expect.poll(() => page.evaluate(() => globalThis.copied)).toBe(large ? '300,' : '300,\n');
  await expect(page.locator('#workbookNotice')).toContainText('Data');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await page.locator('#workbookNotice').evaluate(node => {
      const box = node.getBoundingClientRect(), grid = document.querySelector('#grid').getBoundingClientRect();
      return { left: box.left, right: box.right, bottom: box.bottom, gridTop: grid.top, scroll: node.scrollWidth, width: node.clientWidth };
    });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.scroll).toBeLessThanOrEqual(bounds.width);
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.gridTop);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`formula-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(300);
  if (large) {
    await page.locator('#retryIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead?.generation).toBe(2);
    await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
    expect((await snapshot(page)).largeRead.missingFormulaCaches).toBe(3);
  }
  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-workbook-sheet', 'Other');
  await expect(page.locator('#workbookNotice')).toBeHidden();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['900', '0']);
  await expect.poll(() => rows(page, request, 1)).toEqual([['900', '0']]);
  await page.locator('#workbookTabs [data-sheet-index="1"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-workbook-sheet', 'Data');
  if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await expect(page.locator('#workbookNotice')).toContainText(chinese ? '3 \u4e2a' : '3 formula');
  if (large && method === 'path') {
    const file = await stat(path);
    await utimes(path, file.atime, new Date(file.mtimeMs + 2000));
    await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('stale');
    await expect(page.locator('#workbookNotice')).toBeHidden();
    await expect(page.locator('#largeReadMessage')).toBeVisible();
  }
  const csvPath = await fixture(info, 'clean.csv', 'id,name\n1,other\n');
  await openFile(page, csvPath);
  await expect(page.locator('#workbookNotice')).toBeHidden();
  expect(hash(await readFile(path))).toBe(before);
});
}

for (const large of [false, true]) {
test(`${large ? 'large' : 'small'} CSV blank filters exclude numeric zero and whitespace`, async ({ page, request }, info) => {
  const blank = new Set([2, 4, 5, 300]);
  const expected = Array.from({ length: 300 }, (_, i) => {
    const id = i + 1;
    return [String(id), blank.has(id) ? '' : id === 1 ? '0' : id === 3 ? ' ' : '10'];
  });
  const payload = large ? 'x'.repeat(40000) : 'keep';
  const path = await fixture(info, 'blank.csv', 'id,result,payload\n' + expected.map(row => [...row, payload].join(',')).join('\n'));
  const before = hash(await readFile(path));
  await page.goto('/');
  const opened = await openFile(page, path);
  expect(Boolean(opened.largeRead)).toBe(large);
  if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await expect(page.locator('#workbookNotice')).toBeHidden();
  await cell(page, 0, 1);
  await command(page, 'column.filterBlanks');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(4);
  await expect.poll(async () => (await rows(page, request, 4)).map(row => row.slice(0, 2))).toEqual(expected.filter(row => blank.has(Number(row[0]))));
  await command(page, 'column.filterNonBlanks');
  const nonblank = expected.filter(row => !blank.has(Number(row[0])));
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(nonblank.length);
  for (let start = 0; start < nonblank.length; start += 160) {
    expect((await rows(page, request, 160, start)).map(row => row.slice(0, 2))).toEqual(nonblank.slice(start, start + 160));
  }
  expect(hash(await readFile(path))).toBe(before);
});
}
