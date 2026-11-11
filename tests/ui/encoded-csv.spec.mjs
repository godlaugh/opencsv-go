import { test, expect, fixture, openFile, cell, command, snapshot, populatedPixels, clickControl } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const count = 20000;
const padding = 'x'.repeat(600);
const row = source => [String(source), source % 2 ? 'discard' : 'keep', `needle \u4e2d\u6587 ${source}`, 'line 1\nline "2"', padding];
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function filter(page, category) {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill(`where category = '${category}'`);
  await clickControl(page, '#filterButton');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count / 2);
  await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
}

for (const encoding of ['utf-16le', 'utf-16be']) {
for (const transport of ['path', 'upload']) {
test(`encoded CSV ${encoding} ${transport} completes filter sort search and saved-view workflow`, async ({ page, request }, info) => {
  const csv = 'id,category,label,note,payload\r' + Array.from({ length: count }, (_, index) => {
    const source = index + 1;
    return `${source},${source % 2 ? 'discard' : 'keep'},needle \u4e2d\u6587 ${source},"line 1\r\nline ""2""",${padding}`;
  }).join('\r');
  const body = Buffer.from(csv, 'utf16le');
  // Node's built-in UTF-16 encoder is independent of the Go decoder under test.
  const bytes = encoding === 'utf-16le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body.swap16();
  expect(bytes.length).toBeGreaterThan(10_000_000);
  const path = await fixture(info, `${encoding}.csv`, bytes);
  const before = hash(bytes);
  await page.emulateMedia({ colorScheme: encoding === 'utf-16le' ? 'light' : 'dark' });
  await page.goto('/');
  if (encoding === 'utf-16be') {
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption('zh-cn');
    await clickControl(page, '#gridTabButton');
  }
  let opened;
  if (transport === 'path') opened = await openFile(page, path);
  else {
    await page.keyboard.press('ControlOrMeta+o');
    const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()));
    await page.locator('#fileInput').setInputFiles(path);
    opened = await (await opening).json();
    expect(opened.error).toBeUndefined();
    expect(opened.sourceKind).toBe('upload');
  }
  expect(opened.document.metadata.encoding.name).toBe(encoding);
  expect(opened.largeRead.phase).toBe('decoding');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(1));
  await filter(page, 'keep');
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(count));
  const view = (await snapshot(page)).largeView;
  for (let start = 0; start < count / 2; start += 160) {
    const response = await request.post('/api/view/window', { data: { ...identity(view), start, count: 160 } });
    expect(response.ok()).toBe(true);
    const window = await response.json();
    expect(window.rows).toHaveLength(Math.min(160, count / 2 - start));
    window.rows.forEach((values, index) => {
      const source = count - 2 * (start + index);
      expect(values).toEqual(row(source));
      expect(window.sourceRows[index]).toBe(source);
    });
  }
  await command(page, 'view.saveCombined');
  await expect(page.locator('.saved-view-chip')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('needle');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', String(count / 2));
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(count / 2 - 1);
  await expect.poll(async () => (await snapshot(page, [count / 2 - 1])).records[0].values).toEqual(row(2));
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { write: async () => {}, writeText: async () => {} } }));
  await command(page, 'edit.copyRowCsv');
  await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(`2,keep,needle \u4e2d\u6587 2,"line 1\nline ""2""",${padding}`);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('encoded-sorted-tail.png') });
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
  await page.locator('.saved-view-chip button').first().click();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(count));
  await filter(page, 'discard');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(count - 1));
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(1));
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  if (transport === 'upload') await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
  expect(hash(await readFile(path))).toBe(before);
});
}
}
