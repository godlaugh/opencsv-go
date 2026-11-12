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

for (const transport of ['path', 'upload']) {
test(`encoding override ${transport} preserves source, replaces queries and recovers from a wrong choice`, async ({ page, request }, info) => {
  const csv = 'id,label,payload\n' + Array.from({ length: count }, (_, i) => `${i + 1},\x80,${padding}\n`).join('');
  const bytes = Buffer.from(csv, 'latin1');
  const path = await fixture(info, 'ambiguous.csv', bytes);
  expect(bytes.length).toBeGreaterThan(10_000_000);
  await page.emulateMedia({ colorScheme: transport === 'upload' ? 'dark' : 'light' });
  await page.goto('/');
  if (transport === 'upload') {
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption('zh-cn');
    await clickControl(page, '#gridTabButton');
  }
  let opened;
  if (transport === 'path') opened = await openFile(page, path);
  else {
    await page.keyboard.press('ControlOrMeta+o');
    const opening = page.waitForResponse(r => /\/api\/sources\/[^/]+\/open$/.test(r.url()));
    await page.locator('#fileInput').setInputFiles(path);
    opened = await (await opening).json();
    expect(opened.error).toBeUndefined();
    await expect(page.locator('#openFileDialog')).toBeHidden();
  }
  expect(opened.document.metadata.encoding.confidence).toBeLessThan(0.9);
  await expect(page.locator('#largeReadMessage')).toContainText(transport === 'upload' ? '编码识别不确定' : 'Encoding uncertain');
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  const original = (await snapshot(page, [0])).records[0].values;
  await page.locator('#largeEncodingButton').click();
  await expect(page.locator('#openEncodingSelect')).toBeFocused();
  await page.locator('#openEncodingSelect').selectOption('utf-8');
  await page.locator('#openButton').click();
  await expect(page.locator('#openFileError')).toBeVisible();
  expect((await snapshot(page)).largeRead.generation).toBe(1);
  expect((await snapshot(page, [0])).records[0].values).toEqual(original);
  await page.locator('#openEncodingSelect').selectOption('windows-1252');
  await page.locator('#openButton').click();
  await expect(page.locator('#openFileDialog')).toBeHidden();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  expect((await snapshot(page)).documentId).toBe(opened.documentId);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[1]).toBe('\u20ac');
  await expect(page.locator('#largeReadMessage')).toBeHidden();
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill("where label = '\u20ac'");
  await clickControl(page, '#filterButton');
  await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
  expect((await snapshot(page)).sourceRowCount).toBe(count);
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  const view = (await snapshot(page)).largeView;
  for (let start = 0; start < count; start += 160) {
    const response = await request.post('/api/view/window', { data: { ...identity(view), start, count: 160 } });
    expect(response.ok()).toBe(true);
    const window = await response.json();
    expect(window.rows).toHaveLength(Math.min(160, count - start));
    window.rows.forEach((values, index) => {
      const source = count - start - index;
      expect(values).toEqual([String(source), '\u20ac', padding]);
      expect(window.sourceRows[index]).toBe(source);
    });
  }
  await page.locator('#commandInput').fill(String(count));
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
  await page.locator('#retryIndexButton').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(3);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', '\u20ac', padding]);
  await expect(page.locator('#largeReadMessage')).toBeHidden();
  const stale = await request.post('/api/view/window', { data: { ...identity(view), start: 0, count: 1 } });
  expect(stale.status()).toBe(400);
  await page.locator('#largeEncodingButton').click();
  await page.locator('#openEncodingSelect').selectOption('auto');
  await page.locator('#openButton').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(4);
  await expect(page.locator('#largeReadMessage')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#largeEncodingButton').click();
  await page.screenshot({ path: info.outputPath('encoding-390.png') });
  await page.locator('#closeOpenFileButton').click();
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  if (transport === 'upload') await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
  expect(hash(await readFile(path))).toBe(hash(bytes));
});
}

for (const large of [false, true]) {
test(`initial encoding choice reaches ${large ? 'range' : 'multipart'} upload and failed upload can retry the same file`, async ({ page }, info) => {
  const bytes = Buffer.from('id,label,payload\n' + Array.from({ length: large ? count : 2 }, (_, i) => `${i + 1},\x80,${padding}\n`).join(''), 'latin1');
  const path = await fixture(info, 'selected.csv', bytes);
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#openEncodingSelect').selectOption(large ? 'utf-8' : 'windows-1252');
  const opening = page.waitForResponse(r => r.request().method() === 'POST' && (r.url().includes('/api/upload-open') || /\/api\/sources\/[^/]+\/open\?/.test(r.url())));
  await page.locator('#fileInput').setInputFiles(path);
  const first = await opening;
  if (large) {
    expect(first.status()).toBe(400);
    await expect(page.locator('#openFileError')).toBeVisible();
    await expect(page.locator('#openFileError')).not.toContainText('file source is closed');
    await expect(page.locator('#fileInput')).toHaveValue('');
    await page.locator('#openEncodingSelect').selectOption('windows-1252');
    await page.locator('#openButton').click();
  } else expect(first.ok()).toBe(true);
  await expect(page.locator('#openFileDialog')).toBeHidden();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', '\u20ac', padding]);
  const state = await snapshot(page);
  expect(Boolean(state.largeRead)).toBe(large);
  if (large) await expect(page.locator('#largeReadMessage')).toBeHidden();
  await page.locator(`.file-tab-close[data-document-id="${state.documentId}"]`).click();
  await page.keyboard.press('ControlOrMeta+o');
  await expect(page.locator('#openEncodingSelect')).toHaveValue('auto');
});
}

test('explicit Shift-JIS opens Kanji-only CSV from the ordinary path dialog', async ({ page }, info) => {
  const encoded = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
  expect(new TextDecoder('shift_jis').decode(encoded)).toBe('\u65e5\u672c\u8a9e');
  const rawText = encoded.toString('latin1');
  const bytes = Buffer.from('id\tlabel\tpayload\n' + Array.from({ length: count }, (_, i) => `${i + 1}\t${rawText}\t${padding}\n`).join(''), 'latin1');
  const path = await fixture(info, 'kanji.tsv', bytes);
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#openEncodingSelect').selectOption('shift-jis');
  const opened = await openFile(page, path);
  expect(opened.document.metadata.encoding.name).toBe('shift-jis');
  expect(opened.document.metadata.encoding.confidence).toBe(1);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', '\u65e5\u672c\u8a9e', padding]);
  await expect(page.locator('#largeReadMessage')).toBeHidden();
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('\u65e5\u672c\u8a9e');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', String(count));
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  expect(hash(await readFile(path))).toBe(hash(bytes));
});

test('a late encoding response cannot replace another active tab', async ({ page, request }, info) => {
  const path = await fixture(info, 'late-encoding.csv', 'id,payload\n' + Array.from({ length: count }, (_, i) => `${i + 1},${padding}\n`).join(''));
  const small = await fixture(info, 'other.csv', 'id,name\n1,unchanged\n');
  await page.goto('/');
  const opened = await openFile(page, path);
  let heldResolve, releaseResolve, deliveredResolve;
  const held = new Promise(resolve => { heldResolve = resolve; });
  const release = new Promise(resolve => { releaseResolve = resolve; });
  const delivered = new Promise(resolve => { deliveredResolve = resolve; });
  await page.route('**/api/index-encoding', async route => {
    const response = await route.fetch();
    heldResolve();
    await release;
    await route.fulfill({ response });
    deliveredResolve();
  });
  await page.locator('#largeEncodingButton').click();
  await page.locator('#openEncodingSelect').selectOption('windows-1252');
  await page.locator('#openButton').click();
  await held;
  await page.locator('#closeOpenFileButton').click();
  const other = await openFile(page, small);
  await page.keyboard.press('ControlOrMeta+o');
  releaseResolve();
  await delivered;
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(other.documentId);
  expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'unchanged']);
  await expect(page.locator('#openFileDialog')).toBeVisible();
  await expect(page.locator('#openFileError')).toBeHidden();
  await page.locator('#closeOpenFileButton').click();
  await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-button`).click();
  await expect.poll(async () => (await snapshot(page)).largeRead?.generation).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('1');
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  expect((await request.get(`/api/index-status?id=${opened.documentId}`)).status()).toBe(400);
  await page.locator(`.file-tab-close[data-document-id="${other.documentId}"]`).click();
});
