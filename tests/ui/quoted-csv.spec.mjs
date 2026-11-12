import { test, expect, fixture, openFile, cell, command, snapshot, populatedPixels, clickControl } from './helpers.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const count = 20000;
const padding = 'x'.repeat(600);
const row = source => [String(source), source % 2 ? 'discard' : 'keep', `needle \u4e2d\u6587 O'Brien ${source}`, 'line 1\nline "2"\rC:\\path', padding];
const identity = view => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const csvRow = values => values.map(value => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value).join(',');

for (const dialect of [
  { name: 'single-double', quote: "'", escape: 'double', delimiter: ',', ending: '\r\n', encoding: 'utf-8' },
  { name: 'single-backslash', quote: "'", escape: 'backslash', delimiter: '\t', ending: '\r', encoding: 'utf-16le' },
  { name: 'double-backslash', quote: '"', escape: 'backslash', delimiter: ',', ending: '\n', encoding: 'utf-8' },
]) {
for (const transport of ['path', 'chooser']) {
test(`quoted CSV ${dialect.name} ${transport} completes full query composition`, async ({ page, request }, info) => {
  const encode = values => values.map(value => {
    const escaped = dialect.escape === 'backslash'
      ? value.replaceAll('\\', '\\\\').replaceAll(dialect.quote, `\\${dialect.quote}`)
      : value.replaceAll(dialect.quote, dialect.quote + dialect.quote);
    return dialect.quote + escaped + dialect.quote;
  }).join(dialect.delimiter);
  const text = [encode(['id', 'category', 'label', 'note', 'payload']),
    ...Array.from({ length: count }, (_, index) => encode(row(index + 1).map(value => value.replaceAll('\n', '\r\n'))))].join(dialect.ending);
  const bytes = dialect.encoding === 'utf-16le'
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : Buffer.from(text);
  expect(bytes.length).toBeGreaterThan(10_000_000);
  const path = await fixture(info, `${dialect.name}.csv`, bytes);
  const before = hash(bytes);
  await page.addInitScript(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.size > 4 * 1024 * 1024) throw new Error('whole-file array buffer is forbidden');
      return original.call(this);
    };
  });
  await page.emulateMedia({ colorScheme: transport === 'path' ? 'light' : 'dark' });
  await page.goto('/');
  if (transport === 'chooser') {
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption('zh-cn');
    await clickControl(page, '#gridTabButton');
  }
  let opened;
  if (transport === 'path') opened = await openFile(page, path);
  else {
    const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()));
    await page.keyboard.press('ControlOrMeta+o');
    await page.locator('#fileInput').setInputFiles(path);
    const response = await opening;
    expect(response.ok()).toBe(true);
    opened = await response.json();
    expect(opened.sourceKind).toBe('upload');
  }
  expect(opened.document.metadata.encoding.name).toBe(dialect.encoding);
  expect(opened.document.metadata.dialect.quoteChar).toBe(dialect.quote);
  expect(opened.document.metadata.dialect.quoteEscape).toBe(dialect.escape);
  expect(opened.document.metadata.dialect.delimiter).toBe(dialect.delimiter.charCodeAt(0));
  expect(opened.largeRead.phase).toBe('decoding');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(1));
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill("where category = 'keep'");
  await clickControl(page, '#filterButton');
  await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
  expect((await snapshot(page)).sourceRowCount).toBe(count / 2);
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
  await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(csvRow(row(2)));
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('quoted-sorted-tail.png') });
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(1));
  await page.locator('.saved-view-chip button').first().click();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(count));
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  if (transport === 'chooser') await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
  expect(hash(await readFile(path))).toBe(before);
});
}
}
