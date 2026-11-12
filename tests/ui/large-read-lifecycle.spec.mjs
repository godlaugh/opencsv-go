import { test as base, expect, fixture, openFile, cell, editCell, command, snapshot, populatedPixels, alphaDir, clickControl } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { mkdir, open, readFile, rename, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { compositionRow, workbookID } from '../large-workflows/composition-oracle.mjs';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const executable = join(alphaDir, 'opencsv-browser.test');
    execFileSync('go', ['test', '-c', '-race', '-tags=opencsv_browser_test', '-o', executable, './pkg/appserver'], {
      stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    await use({ executable, args: ['-test.run=^TestLargeReadBrowserHarness$', '-test.timeout=10m'],
      addrFlag: '-browser-addr', webFlag: '-browser-web', env: { OPENCSV_BROWSER_TEST_HARNESS: '1' }, verifyCleanExit: true });
  }, { scope: 'worker', timeout: 120_000 }],
});

const count = 100000;
const oracle = i => [String(i + 1), `\u4e2d\u6587,\t"quoted"\nline-${i + 1}-${'x'.repeat(100)}`, ...(i % 97 === 96 ? [] : [`tag-${i % 7}`])];
function dataset({ delimiter = ',', crlf = false, header = true, bom = false, trailing = true } = {}) {
  const rows = [...(header ? [['id', 'note', 'tag']] : []), ...Array.from({ length: count }, (_, i) => oracle(i))];
  const escape = value => /[",\t\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  let text = rows.map(row => row.map(escape).join(delimiter)).join('\n') + (trailing ? '\n' : '');
  if (crlf) text = text.replaceAll('\n', '\r\n');
  return (bom ? '\ufeff' : '') + text;
}
const tabs = (page, id) => page.locator(`.file-tab-row[data-document-id="${id}"]`);
async function plan(request, path, kind = 'index', options = {}) {
  const response = await request.post('/__test/read-plan', { data: { path, kind, ...options } });
  expect(response.ok()).toBe(true);
  return (await response.json()).id;
}
const probes = async request => (await request.get('/__test/reads')).json();
const probe = async (request, id) => (await probes(request)).find(item => item.id === id);
const offsetProbes = async request => (await request.get('/__test/offsets')).json();
const offsetProbe = async (request, id) => (await offsetProbes(request)).find(item => item.id === id);
async function storagePlan(request, path, kind, afterBytes, failure) {
  const response = await request.post('/__test/offset-plan', { data: { path, kind, afterBytes, failure } });
  expect(response.ok()).toBe(true);
  return (await response.json()).id;
}
async function release(request, id) {
  expect((await request.post(`/__test/read-release/${id}`)).ok()).toBe(true);
}
async function windowRows(request, id, generation, start, size) {
  const response = await request.get(`/api/window?id=${id}&generation=${generation}&start=${start}&count=${size}`);
  expect(response.ok()).toBe(true);
  return response.json();
}
async function jump(page, row) {
  await page.locator('#largeReadRowInput').fill(String(row));
  await page.locator('#largeReadRowInput').press('Enter');
}
async function locale(page, value) {
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption(value);
  await clickControl(page, '#gridTabButton');
}

for (const shape of [
  { locale: 'en', delimiter: ',', header: true, trailing: true },
  { locale: 'zh-cn', delimiter: '\t', header: false, crlf: true, bom: true, trailing: false },
]) {
  test(`LF-01/02 held index paints preview, partial windows and EOF oracle (${shape.locale})`, async ({ page, request }, info) => {
    const statusReads = [];
    page.on('response', response => {
      if (response.url().includes('/api/index-status?') && response.ok()) statusReads.push(response.json().catch(() => null));
    });
    const path = await fixture(info, 'oracle.csv', dataset(shape));
    const gate = await plan(request, path);
    await locale(page, shape.locale);
    const openedResponse = page.waitForResponse(response => response.url().endsWith('/api/open'));
    await page.goto('/?' + new URLSearchParams({ open: path, header: String(shape.header), delimiter: shape.delimiter }));
    const opened = await (await openedResponse).json();
    expect(opened.error).toBeUndefined();
    await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
    await expect.poll(async () => (await probe(request, gate)).blocked).toBe(true);
    await expect(page.locator('#grid')).toBeFocused();
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await cell(page, 0, 1);
    expect((await snapshot(page, [0])).records[0].values).toEqual(oracle(0));
    expect((await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
    const header = Number(shape.header);
    const prefix = opened.largeRead.availableRows - header;
    expect((await snapshot(page, [prefix - 1])).records[0].values).toEqual(oracle(prefix - 1));
    expect(opened.largeRead.totalRowsFinal).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(opened))).toBeLessThanOrEqual(1 << 20);
    expect(JSON.stringify(opened)).not.toMatch(/"(?:offsets|blocks)"/i);
    const reads = (await probes(request)).filter(item => item.path === path);
    const preview = reads.filter(item => item.kind === 'preview');
    expect(preview).toHaveLength(1);
    expect(preview[0].closed).toBe(true);
    expect(preview[0].bytes).toBeLessThanOrEqual(2 * (128 << 10));
    expect(preview[0].maxEnd).toBeLessThanOrEqual(128 << 10);
    expect((await probe(request, gate)).bytes).toBe(0);
    await expect(tabs(page, opened.documentId).locator('.file-meta')).toContainText(shape.locale === 'en' ? 'index incomplete' : '\u7d22\u5f15\u672a\u5b8c\u6210');
    await jump(page, 90000);
    expect((await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
    await expect(page.locator('#largeReadMessage')).toContainText(shape.locale === 'en' ? 'not indexed yet' : '\u5c1a\u672a\u7d22\u5f15');
    await page.screenshot({ path: info.outputPath(`held-preview-${shape.locale}.png`) });
    await info.attach('held-preview-read-probes', { body: JSON.stringify(reads, null, 2), contentType: 'application/json' });

    await page.locator('#cancelIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('cancelled');
    await expect(page.locator('#largeReadState')).toHaveText(shape.locale === 'en' ? 'Index cancelled' : '\u7d22\u5f15\u5df2\u53d6\u6d88');
    expect((await probe(request, gate)).closed).toBe(true);
    expect((await probe(request, gate)).bytes).toBe(0);
    const partialGate = await plan(request, path, 'index', { afterBytes: 1 << 20, chunkBytes: 257 });
    await page.locator('#retryIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
    await expect.poll(async () => (await probe(request, partialGate)).blocked).toBe(true);
    await expect.poll(async () => (await snapshot(page)).largeRead.processedBytes).toBeGreaterThan(256 << 10);
    const partial = (await snapshot(page)).largeRead;
    expect(partial.state).toBe('indexing');
    expect(partial.totalRowsFinal).toBe(false);
    expect(partial.availableRows).toBeGreaterThan(1000);
    expect(partial.availableRows).toBeLessThan(count);
    expect((await probe(request, partialGate)).bytes).toBe(1 << 20);
    for (const start of [header, Math.floor(partial.availableRows / 2), partial.availableRows - 2]) {
      const window = await windowRows(request, opened.documentId, 2, start, 4);
      const length = Math.min(4, partial.availableRows - start);
      expect(window.rows).toEqual(Array.from({ length }, (_, i) => oracle(start + i - header)));
      expect(window.sourceRows).toEqual(Array.from({ length }, (_, i) => start + i));
      expect(window.pending).toBe(length < 4);
      expect(window.totalRowsFinal).toBe(false);
    }
    const priorReads = (await probes(request)).filter(item => item.path === path && item.kind === 'window').reduce((sum, item) => sum + item.bytes, 0);
    const pending = await windowRows(request, opened.documentId, 2, partial.availableRows + 10, 160);
    expect(pending.rows).toEqual([]);
    expect(pending.pending).toBe(true);
    expect(pending.totalRowsFinal).toBe(false);
    expect((await probes(request)).filter(item => item.path === path && item.kind === 'window').reduce((sum, item) => sum + item.bytes, 0)).toBe(priorReads);
    const middle = Math.floor((partial.availableRows - header) / 2);
    await jump(page, middle + 1);
    await expect.poll(async () => (await snapshot(page, [middle])).records[0].values).toEqual(oracle(middle));
    expect((await snapshot(page, [middle])).records[0].source).toBe(middle + header);
    expect((await probe(request, partialGate)).blocked).toBe(true);
    await jump(page, 90000);
    await expect(page.locator('#largeReadMessage')).toContainText(shape.locale === 'en' ? 'not indexed yet' : '\u5c1a\u672a\u7d22\u5f15');
    await release(request, partialGate);
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    await expect(page.locator('#largeReadMessage')).toBeHidden();
    expect((await snapshot(page)).sourceRowCount).toBe(count);
    expect((await snapshot(page)).largeRead.totalRowsFinal).toBe(true);
    expect((await probe(request, partialGate)).closed).toBe(true);
    await jump(page, count + 1);
    await expect(page.locator('#largeReadMessage')).toContainText(shape.locale === 'en' ? 'outside' : '\u8d85\u51fa\u4e86');
    await jump(page, count);
    await expect(page.locator('#largeReadMessage')).toBeHidden();
    await expect.poll(async () => (await snapshot(page, [count - 1])).records[0].values).toEqual(oracle(count - 1));
    const last = await windowRows(request, opened.documentId, 2, count + header - 1, 2);
    expect(last.rows).toEqual([oracle(count - 1)]);
    expect(last.totalRows).toBe(count + header);
    expect(last.pending).toBe(false);
    expect(last.totalRowsFinal).toBe(true);
    const history = (await Promise.all(statusReads)).filter(Boolean);
    const previous = new Map();
    for (const state of history) {
      const before = previous.get(state.generation);
      if (before) {
        expect(state.processedBytes).toBeGreaterThanOrEqual(before.processedBytes);
        expect(state.indexedRows).toBeGreaterThanOrEqual(before.indexedRows);
      }
      previous.set(state.generation, state);
    }
    expect([...previous.keys()]).toEqual([1, 2]);
    await info.attach('progress-history', { body: JSON.stringify(history, null, 2), contentType: 'application/json' });
    await tabs(page, opened.documentId).locator('.file-tab-close').click();
  });
}

test('LF-03/04 queued tabs, small edits and blocked-window cancellation own their readers', async ({ page, request }, info) => {
  const path = await fixture(info, 'lifecycle.csv', dataset());
  const smallPath = await fixture(info, 'small.csv', 'id,note\n1,small\n');
  const firstGate = await plan(request, path);
  const secondGate = await plan(request, path, 'index', { afterBytes: 1 << 20 });
  await page.goto('/');
  const first = await openFile(page, path);
  await expect.poll(async () => (await probe(request, firstGate)).blocked).toBe(true);
  const second = await openFile(page, path);
  expect(second.documentId).not.toBe(first.documentId);
  await expect(page.locator('#largeReadState')).toHaveText('Queued');
  expect((await probe(request, secondGate)).started).toBe(false);
  const small = await openFile(page, smallPath);
  await editCell(page, 0, 1, 'editable while indexing');
  await tabs(page, first.documentId).locator('.file-tab-close').click();
  expect((await probe(request, firstGate)).closed).toBe(true);
  await expect.poll(async () => (await probe(request, secondGate)).blocked).toBe(true);
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  await tabs(page, second.documentId).locator('.file-button').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(second.documentId);
  await expect.poll(async () => (await snapshot(page)).largeRead.processedBytes).toBeGreaterThan(256 << 10);
  const windowGate = await plan(request, path, 'window');
  await jump(page, 2000);
  await expect.poll(async () => (await probe(request, windowGate)).blocked).toBe(true);
  let entered, releaseCancel, holding = false;
  const enteredCancel = new Promise(resolve => { entered = resolve; });
  const heldCancel = new Promise(resolve => { releaseCancel = resolve; });
  const prematureWindows = [];
  const recordWindow = request => { if (holding && request.url().includes('/api/window?')) prematureWindows.push(request.url()); };
  page.on('request', recordWindow);
  await page.route('**/api/index-cancel', async route => {
    holding = true;
    entered();
    await heldCancel;
    holding = false;
    await route.continue();
  });
  try {
    await page.locator('#cancelIndexButton').click();
    await enteredCancel;
    await expect.poll(async () => (await snapshot(page)).largeReadBusy).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(prematureWindows).toEqual([]);
  } finally { releaseCancel(); }
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('cancelled');
  await page.unroute('**/api/index-cancel');
  page.off('request', recordWindow);
  expect((await probe(request, secondGate)).closed).toBe(true);
  expect((await probe(request, windowGate)).closed).toBe(true);
  expect((await probe(request, windowGate)).bytes).toBe(0);
  await jump(page, 2000);
  await expect.poll(async () => (await snapshot(page, [1999])).records[0].values).toEqual(oracle(1999));
  const switchedWindow = await plan(request, path, 'window', { afterRead: true });
  await jump(page, 4000);
  await expect.poll(async () => (await probe(request, switchedWindow)).blocked).toBe(true);
  await tabs(page, small.documentId).locator('.file-button').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
  await expect.poll(async () => (await probe(request, switchedWindow)).closed).toBe(true);
  expect((await probe(request, switchedWindow)).released).toBe(false);
  expect((await snapshot(page)).largeRead).toBeNull();
  expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'editable while indexing']);
  await tabs(page, second.documentId).locator('.file-button').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(second.documentId);
  const retryGate = await plan(request, path);
  await page.locator('#retryIndexButton').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await expect.poll(async () => (await probe(request, retryGate)).blocked).toBe(true);
  expect((await request.post('/api/index-cancel', { data: { documentId: second.documentId, generation: 1 } })).status()).toBe(400);
  expect((await probe(request, retryGate)).closed).toBe(false);
  await tabs(page, second.documentId).locator('.file-tab-close').click();
  expect((await probe(request, retryGate)).closed).toBe(true);
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
  expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'editable while indexing']);
  await info.attach('lifecycle-read-probes', { body: JSON.stringify(await probes(request), null, 2), contentType: 'application/json' });
});

test('LF-03 valid long record has no legacy resource cap', async ({ page }, info) => {
  const path = await fixture(info, 'long-record.csv', dataset() + `100001,${'z'.repeat((1 << 20) + 1)}long-record-tail\n`);
  const before = createHash('sha256').update(await readFile(path)).digest('hex');
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(count + 1);
  expect((await snapshot(page)).largeRead.totalRowsFinal).toBe(true);
  await jump(page, count + 1);
  await expect.poll(async () => (await snapshot(page, [count])).records[0].values?.[0]).toBe('100001');
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('long-record-tail');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
  await expect(page.locator('#findSourceValue mark')).toHaveText('long-record-tail');
  expect(createHash('sha256').update(await readFile(path)).digest('hex')).toBe(before);
  await tabs(page, opened.documentId).locator('.file-tab-close').click();
});

for (const language of ['en', 'zh-cn']) {
  test(`LF-03/06 failed states, guarded writes and normalized delimiter (${language})`, async ({ page, request }, info) => {
    await locale(page, language);
    const valid = dataset();
    const hash = buffer => createHash('sha256').update(buffer).digest('hex');
    for (const [name, suffix, code] of [
      ['disk-full', '', 'index_storage'],
      ['permission', '', 'index_storage'],
      ['malformed', '100001,"unfinished', 'index_failed'],
    ]) {
      const path = await fixture(info, `${name}.csv`, valid + suffix);
      const before = hash(await readFile(path));
      let fault;
      if (code === 'index_storage') {
        const response = await request.post('/__test/offset-plan', { data: { path, afterBytes: (64 << 10) + 5, failure: name } });
        expect(response.ok()).toBe(true);
        fault = (await response.json()).id;
      }
      const opened = await openFile(page, path);
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('failed');
      expect((await snapshot(page)).largeRead.errorCode).toBe(code);
      expect((await snapshot(page)).largeRead.totalRowsFinal).toBe(false);
      await expect(page.locator('#largeReadState')).toHaveText(language === 'en' ? 'Index failed' : '\u7d22\u5f15\u5931\u8d25');
      await expect(page.locator('#largeReadMessage')).toContainText(language === 'en'
        ? fault ? 'free space and permissions' : 'source format'
        : fault ? '\u53ef\u7528\u7a7a\u95f4\u548c\u5199\u5165\u6743\u9650' : '\u6e90\u6587\u4ef6\u683c\u5f0f');
      if (fault) {
        expect(await offsetProbe(request, fault)).toMatchObject({ started: true, failed: true, closed: true, removed: false, bytes: (64 << 10) + 5 });
        expect((await snapshot(page)).largeRead.availableRows).toBeLessThanOrEqual(8192);
        await page.screenshot({ path: info.outputPath(`${name}-${language}.png`) });
      }
      await expect(page.locator('#cancelIndexButton')).toBeDisabled();
      await expect(page.locator('#retryIndexButton')).toBeEnabled();
      await jump(page, 2000);
      await expect.poll(async () => (await snapshot(page, [1999])).records[0].values).toEqual(oracle(1999));
      const mutations = [];
      const onRequest = req => { if (req.method() === 'POST') mutations.push(req.url()); };
      page.on('request', onRequest);
      await expect(page.locator('#cellValueInput')).toBeDisabled();
      await page.locator('#grid').press('x');
      for (const id of ['applyCellValueButton', 'readOnlyButton', 'saveButton', 'saveAsButton', 'sortButton', 'exportButton', 'diffButton']) {
        await expect(page.locator(`#${id}`)).toBeDisabled();
        await page.locator(`#${id}`).dispatchEvent('click');
      }
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      page.off('request', onRequest);
      expect(mutations).toEqual([]);
      expect(hash(await readFile(path))).toBe(before);
      expect((await snapshot(page)).readOnly).toBe(true);
      if (suffix) await writeFile(path, valid);
      await page.locator('#retryIndexButton').click();
      await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
      expect((await snapshot(page)).sourceRowCount).toBe(count);
      if (fault) expect((await offsetProbe(request, fault)).removed).toBe(true);
      // Query actions are enabled after recovery; only mutation stays blocked.
      await expect(page.locator('#sortButton')).toBeEnabled();
      await page.keyboard.press('ControlOrMeta+f');
      await page.locator('#commandInput').fill('where id >= 99998');
      await page.locator('#filterButton').click();
      await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(3);
      await cell(page, 0, 0);
      await command(page, 'column.sortDescending');
      await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
      await expect.poll(async () => (await snapshot(page, [0, 1, 2])).records.map(row => row.values)).toEqual([99999, 99998, 99997].map(oracle));
      await page.locator('#commandInput').fill('line-100000-');
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
      await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
      await command(page, 'view.clear');
      await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
      expect(hash(await readFile(path))).toBe(hash(Buffer.from(valid)));
      await tabs(page, opened.documentId).locator('.file-tab-close').click();
    }
    const normalized = await fixture(info, 'semicolon.csv', dataset({ delimiter: ';' }));
    const before = hash(await readFile(normalized));
    const opened = await openFile(page, normalized);
    expect(opened.document.metadata.dialect.delimiter).toBe(';'.charCodeAt(0));
    expect(opened.largeRead.phase).toBe('decoding');
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    await jump(page, count);
    await expect.poll(async () => (await snapshot(page, [count - 1])).records[0].values).toEqual(oracle(count - 1));
    expect((await snapshot(page)).readOnly).toBe(true);
    expect((await probes(request)).filter(item => item.path === normalized && item.kind === 'index').length).toBeGreaterThan(0);
    await tabs(page, opened.documentId).locator('.file-tab-close').click();
    expect(hash(await readFile(normalized))).toBe(before);
    await info.attach('offset-write-probes', { body: JSON.stringify(await offsetProbes(request), null, 2), contentType: 'application/json' });
  });
}

for (const format of ['utf16', 'xlsx']) {
for (const kind of ['row-data', 'row-offsets']) {
test(`${format} ${kind} storage faults retain the prefix and recover complete queries`, async ({ page, request }, info) => {
  const total = 12000;
  const record = source => [String(source), `group-${source % 3}`, `\u4e2d\u6587,"quoted"\n${'x'.repeat(1000)}-needle-${source}`];
  const encode = values => values.map(value => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value).join(',');
  const csv = [encode(['id', 'category', 'note']), ...Array.from({ length: total }, (_, i) => encode(record(i + 1)))].join('\n');
  let path = await fixture(info, `${kind}.csv`, format === 'utf16'
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]) : csv);
  if (format === 'xlsx') {
    await mkdir(info.outputDir, { recursive: true });
    const workbook = info.outputPath(`${kind}.xlsx`);
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', workbook, '-workbook-ui-csv', path], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    path = workbook;
  }
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const before = hash(await readFile(path));
  await page.addInitScript(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.size > 4 * 1024 * 1024) throw new Error('whole-file array buffer is forbidden');
      return original.call(this);
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: async () => {}, writeText: async () => {} } });
  });
  for (const failure of ['disk-full', 'permission']) {
    const chooser = failure === 'permission';
    const name = chooser ? basename(path) : path;
    const limit = kind === 'row-data' ? (512 << 10) + 3 : (32 << 10) + 3;
    const fault = await storagePlan(request, name, kind, limit, failure);
    await page.emulateMedia({ colorScheme: chooser ? 'dark' : 'light' });
    await locale(page, chooser ? 'zh-cn' : 'en');
    let opened;
    if (!chooser) opened = await openFile(page, path);
    else {
      const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()));
      await page.keyboard.press('ControlOrMeta+o');
      await page.locator('#fileInput').setInputFiles(path);
      const response = await opening;
      expect(response.ok()).toBe(true);
      opened = await response.json();
      expect(opened.sourceKind).toBe('upload');
    }
    expect(opened.largeRead.phase).toBe(format === 'xlsx' ? 'worksheet' : 'decoding');
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('failed');
    const failed = (await snapshot(page)).largeRead;
    expect(failed.errorCode).toBe('index_storage');
    expect(failed.totalRowsFinal).toBe(false);
    expect(failed.availableRows).toBeGreaterThan(160);
    expect(failed.availableRows).toBeLessThan(total);
    expect(await offsetProbe(request, fault)).toMatchObject({ started: true, failed: true, closed: true, removed: false, bytes: limit });
    const prefix = await windowRows(request, opened.documentId, 1, failed.availableRows - 2, 3);
    expect(prefix.rows).toEqual([record(failed.availableRows - 2), record(failed.availableRows - 1)]);
    expect(prefix.pending).toBe(true);
    expect(prefix.totalRowsFinal).toBe(false);
    await expect(page.locator('#largeReadMessage')).toContainText(chooser ? '\u53ef\u7528\u7a7a\u95f4\u548c\u5199\u5165\u6743\u9650' : 'free space and permissions');
    await expect(page.locator('#sortButton')).toBeDisabled();
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      expect(await page.locator('#largeReadMessage').evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath(`${failure}-${viewport.width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#findScopeSelect').selectOption('source');
    await page.locator('#commandInput').fill(`needle-${total}`);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'failed');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'false');
    await page.locator('#commandInput').fill(`where id >= ${total - 2}`);
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('failed');
    expect((await snapshot(page)).largeView.totalFinal).toBe(false);
    await command(page, 'view.clear');

    // A second fault during preview must not replace the old generation/store.
    const failedRetry = await storagePlan(request, name, kind, 5, failure);
    const retryResponse = page.waitForResponse(response => response.url().endsWith('/api/index-retry'));
    await page.locator('#retryIndexButton').click();
    expect((await retryResponse).status()).toBe(400);
    await expect.poll(async () => (await snapshot(page)).largeReadBusy).toBe(false);
    expect((await snapshot(page)).largeRead.generation).toBe(1);
    expect(await offsetProbe(request, failedRetry)).toMatchObject({ failed: true, closed: true, removed: true, bytes: 5 });
    expect((await offsetProbe(request, fault)).removed).toBe(false);
    expect((await windowRows(request, opened.documentId, 1, failed.availableRows - 1, 1)).rows).toEqual([record(failed.availableRows - 1)]);
    await page.locator('#retryIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    expect((await snapshot(page)).sourceRowCount).toBe(total);
    expect((await snapshot(page)).largeRead.totalRowsFinal).toBe(true);
    expect((await offsetProbe(request, fault)).removed).toBe(true);
    await page.locator('#commandInput').fill(`where id >= ${total - 2}`);
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
    expect((await snapshot(page)).sourceRowCount).toBe(3);
    await cell(page, 0, 0);
    await command(page, 'column.sortDescending');
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
    await expect.poll(async () => (await snapshot(page, [0, 1, 2])).records.map(row => row.values)).toEqual([total, total - 1, total - 2].map(record));
    await page.locator('#findScopeSelect').selectOption('view');
    await page.locator('#commandInput').fill(`needle-${total - 2}`);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'true');
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: 2, col: 2 });
    await command(page, 'edit.copyRowCsv');
    await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(encode(record(total - 2)));
    if (format === 'xlsx') {
      const oldView = (await snapshot(page)).largeView;
      const oldIdentity = Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, oldView[key]]));
      const switchFault = await storagePlan(request, name, kind, 5, failure);
      const switching = page.waitForResponse(response => response.url().endsWith('/api/worksheet'));
      await page.locator('#workbookSheetSelect').selectOption('2');
      expect((await switching).status()).toBe(400);
      await expect.poll(async () => (await snapshot(page)).largeReadBusy).toBe(false);
      await expect(page.locator('#workbookSheetSelect')).toHaveValue('1');
      expect((await snapshot(page)).largeRead.generation).toBe(2);
      expect((await snapshot(page)).largeView.jobId).toBe(oldView.jobId);
      expect((await snapshot(page, [0, 1, 2])).records.map(row => row.values)).toEqual([total, total - 1, total - 2].map(record));
      const retainedResponse = await request.post('/api/view/window', { data: { ...oldIdentity, start: 0, count: 3 } });
      expect(retainedResponse.ok()).toBe(true);
      const retained = await retainedResponse.json();
      expect(retained.rows).toEqual([total, total - 1, total - 2].map(record));
      expect(retained.sourceRows).toEqual([total, total - 1, total - 2]);
      expect(retained.totalRowsFinal).toBe(true);
      expect(await offsetProbe(request, switchFault)).toMatchObject({ failed: true, closed: true, removed: true });
      await page.locator('#workbookSheetSelect').selectOption('2');
      await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(3);
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', '2', 'other', '']);
      expect((await snapshot(page)).largeView.active).toBe(false);
      expect((await request.post('/api/view/status', { data: oldIdentity })).ok()).toBe(false);
    } else {
      await command(page, 'view.clear');
      await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(total);
      await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(1));
    }
    expect(hash(await readFile(path))).toBe(before);
    await tabs(page, opened.documentId).locator('.file-tab-close').click();
    if (chooser) await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
  }
  await info.attach('row-storage-probes', { body: JSON.stringify(await offsetProbes(request), null, 2), contentType: 'application/json' });
});
}
}

for (const kind of ['shared-data', 'shared-offsets']) {
test(`xlsx ${kind} faults preserve open documents and recover complete queries`, async ({ page, request }, info) => {
  const spec = { format: 'xlsx', rows: 20000, columns: 12 };
  const faultIds = new Set();
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath(`${kind}.xlsx`);
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path, '-workbook-ui-shared'], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const hash = async () => createHash('sha256').update(await readFile(path)).digest('hex');
  const before = await hash();
  await page.addInitScript(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.size > 4 * 1024 * 1024) throw new Error('whole-file array buffer is forbidden');
      return original.call(this);
    };
  });
  const small = await fixture(info, 'retained.csv', 'id,value\n1,retained\n');
  for (const failure of ['disk-full', 'permission']) {
    const chooser = failure === 'permission';
    const name = chooser ? basename(path) : path;
    await page.emulateMedia({ colorScheme: chooser ? 'dark' : 'light' });
    await locale(page, chooser ? 'zh-cn' : 'en');
    const previous = await openFile(page, small);
    const fault = await storagePlan(request, name, kind, (256 << 10) + 3, failure);
    faultIds.add(fault);
    const isOpen = response => chooser ? /\/api\/sources\/[^/]+\/open$/.test(response.url()) : response.url().endsWith('/api/open');
    const opening = page.waitForResponse(isOpen);
    await page.keyboard.press('ControlOrMeta+o');
    if (chooser) await page.locator('#fileInput').setInputFiles(path);
    else {
      await page.locator('#pathInput').fill(path);
      await page.locator('#pathInput').press('Enter');
    }
    const rejected = await opening;
    expect(rejected.status()).toBe(400);
    expect((await rejected.json()).code).toBe('cache-storage');
    await expect(page.locator('#openFileError')).toContainText(chooser ? '\u53ef\u7528\u7a7a\u95f4\u548c\u5199\u5165\u6743\u9650' : 'free space and permissions');
    expect((await snapshot(page, [0])).documentId).toBe(previous.documentId);
    expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'retained']);
    const retainedSmall = await request.get(`/api/window?id=${previous.documentId}&start=1&count=1`);
    expect(retainedSmall.ok()).toBe(true);
    expect((await retainedSmall.json()).rows).toEqual([['1', 'retained']]);
    expect(await offsetProbe(request, fault)).toMatchObject({ failed: true, closed: true, removed: true, bytes: (256 << 10) + 3 });
    if (chooser) await expect.poll(async () => (await request.get(new URL(rejected.url()).pathname.replace(/\/open$/, ''))).status()).toBe(404);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await page.locator('#openFileError').evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath(`${failure}-${viewport.width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // Retry the same dialog/file after its partial cache has been removed.
    const retrying = page.waitForResponse(isOpen);
    await page.locator('#pathInput').press('Enter');
    const response = await retrying;
    expect(response.ok()).toBe(true);
    const opened = await response.json();
    await expect(page.locator('#openFileDialog')).toBeHidden();
    await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
    expect((await snapshot(page)).sourceRowCount).toBe(spec.rows);
    expect((await windowRows(request, opened.documentId, 1, spec.rows, 1)).rows).toEqual([compositionRow(spec, spec.rows)]);
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#findScopeSelect').selectOption('source');
    await page.locator('#commandInput').fill(compositionRow(spec, spec.rows)[4]);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'true');
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: spec.rows - 1, col: 4 });
    await page.locator('#commandInput').fill("where segment = 'group_99'");
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
    await cell(page, 0, 0);
    await command(page, 'column.sortDescending');
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
    const sources = Array.from({ length: 200 }, (_, i) => (i + 1) * 100).sort((a, b) => workbookID(b, spec.rows) - workbookID(a, spec.rows));
    const expected = sources.map(source => compositionRow(spec, source));
    const view = (await snapshot(page)).largeView;
    const identity = Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, view[key]]));
    const verifyView = async () => {
      const result = await request.post('/api/view/window', { data: { ...identity, start: 0, count: 200 } });
      expect(result.ok()).toBe(true);
      const window = await result.json();
      expect(window.rows).toEqual(expected);
      expect(window.sourceRows).toEqual(sources);
      expect(window.totalRowsFinal).toBe(true);
    };
    await verifyView();
    // Exercise retry's pre-admission failure separately from worksheet controls.
    const retryFault = await storagePlan(request, name, kind, 5, failure);
    faultIds.add(retryFault);
    const rejectedRetry = await request.post('/api/index-retry', { data: { documentId: opened.documentId, generation: 1 } });
    expect(rejectedRetry.status()).toBe(400);
    expect((await rejectedRetry.json()).code).toBe('cache-storage');
    expect(await offsetProbe(request, retryFault)).toMatchObject({ failed: true, closed: true, removed: true, bytes: 5 });
    await verifyView();
    const switchFault = await storagePlan(request, name, kind, 5, failure);
    faultIds.add(switchFault);
    const switching = page.waitForResponse(response => response.url().endsWith('/api/worksheet'));
    await page.locator('#workbookSheetSelect').selectOption('2');
    expect((await switching).status()).toBe(400);
    await expect.poll(async () => (await snapshot(page)).largeReadBusy).toBe(false);
    await expect(page.locator('#workbookSheetSelect')).toHaveValue('1');
    await expect(page.locator('#largeReadMessage')).toContainText(chooser ? '\u53ef\u7528\u7a7a\u95f4\u548c\u5199\u5165\u6743\u9650' : 'free space and permissions');
    expect((await snapshot(page)).largeRead.generation).toBe(1);
    expect((await snapshot(page)).largeView.jobId).toBe(view.jobId);
    expect(await offsetProbe(request, switchFault)).toMatchObject({ failed: true, closed: true, removed: true, bytes: 5 });
    await verifyView();
    await page.locator('#findScopeSelect').selectOption('view');
    await page.locator('#commandInput').fill(compositionRow(spec, spec.rows)[4]);
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: sources.indexOf(spec.rows), col: 4 });
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.locator('#workbookSheetSelect').selectOption('2');
    await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    expect((await snapshot(page)).sourceRowCount).toBe(spec.rows);
    expect((await snapshot(page)).largeView.active).toBe(false);
    expect((await windowRows(request, opened.documentId, 2, spec.rows, 1)).rows).toEqual([compositionRow(spec, spec.rows, 1)]);
    expect((await request.post('/api/view/status', { data: identity })).ok()).toBe(false);
    expect(await hash()).toBe(before);
    await tabs(page, opened.documentId).locator('.file-tab-close').click();
    if (chooser) await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
    await tabs(page, previous.documentId).locator('.file-tab-close').click();
  }
  const results = (await offsetProbes(request)).filter(item => faultIds.has(item.id));
  expect(results).toHaveLength(6);
  expect(results.every(item => item.failed && item.closed && item.removed)).toBe(true);
  const reads = (await probes(request)).filter(item => item.path === path);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(item => item.closed)).toBe(true);
  await info.attach('shared-storage-probes', { body: JSON.stringify(results, null, 2), contentType: 'application/json' });
  await info.attach('shared-storage-source-probes', { body: JSON.stringify(reads, null, 2), contentType: 'application/json' });
});
}

const changes = {
  replace: async path => { await writeFile(path + '.replacement', dataset()); await rename(path + '.replacement', path); },
  truncate: path => truncate(path, 1024),
  delete: path => unlink(path),
  sameSize: async path => {
    const file = await open(path, 'r+');
    try { await file.write(Buffer.from('ID'), 0, 2, 0); } finally { await file.close(); }
    const changed = new Date(Date.now() + 1000);
    await utimes(path, changed, changed);
  },
};
for (const phase of ['indexing', 'window']) {
  for (const [change, mutate] of Object.entries(changes)) {
    test(`LF-05 ${change} during ${phase} invalidates source data and closes readers`, async ({ page, request }, info) => {
      const path = await fixture(info, `${change}.csv`, dataset());
      const indexGate = await plan(request, path, 'index', { afterBytes: 1 << 20 });
      await page.goto('/');
      const opened = await openFile(page, path);
      await expect.poll(async () => (await probe(request, indexGate)).blocked).toBe(true);
      await expect.poll(async () => (await snapshot(page)).largeRead.processedBytes).toBeGreaterThan(256 << 10);
      let windowGate;
      if (phase === 'window') {
        windowGate = await plan(request, path, 'window', { afterRead: true });
        await jump(page, 2000);
        await expect.poll(async () => (await probe(request, windowGate)).blocked).toBe(true);
        expect((await probe(request, windowGate)).bytes).toBeGreaterThan(0);
      }
      await mutate(path);
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
      const state = await snapshot(page, [0, 1999]);
      expect(state.cacheRows).toBe(0);
      expect(state.mappingRows).toBe(0);
      expect(state.sourceRowCount).toBe(0);
      expect(state.largeRead.totalRowsFinal).toBe(false);
      expect(state.records.every(row => row.values === undefined)).toBe(true);
      await expect.poll(async () => (await probe(request, indexGate)).closed).toBe(true);
      if (windowGate) {
        await expect.poll(async () => (await probe(request, windowGate)).closed).toBe(true);
        expect((await probe(request, windowGate)).released).toBe(false);
      }
      await expect(page.locator('#largeReadGoButton')).toBeDisabled();
      await info.attach('stale-read-probes', { body: JSON.stringify((await probes(request)).filter(item => item.path === path), null, 2), contentType: 'application/json' });
      await tabs(page, opened.documentId).locator('.file-tab-close').click();
      expect((await request.get(`/api/index-status?id=${opened.documentId}`)).status()).toBe(400);
    });
  }
}
