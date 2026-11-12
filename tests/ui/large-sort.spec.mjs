import { test as base, expect, fixture, openFile, cell, editCell, command, snapshot, populatedPixels, alphaDir, clickControl } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const executable = join(alphaDir, 'opencsv-sort-browser.test');
    execFileSync('go', ['test', '-c', '-race', '-tags=opencsv_browser_test', '-o', executable, './pkg/appserver'], {
      stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    await use({ executable, args: ['-test.run=^TestLargeReadBrowserHarness$', '-test.timeout=10m'],
      addrFlag: '-browser-addr', webFlag: '-browser-web', env: { OPENCSV_BROWSER_TEST_HARNESS: '1' }, verifyCleanExit: true });
  }, { scope: 'worker', timeout: 120_000 }],
});

const note = 'needle-' + 'x'.repeat(120);
const record = row => [String(row), `group_${row % 4}`, note];
const dataset = () => 'id,category,note\n' + Array.from({ length: 100000 }, (_, i) => record(i + 1).join(',') + '\n').join('');
const tab = (page, id) => page.locator(`.file-tab-row[data-document-id="${id}"]`);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const identity = status => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, status[key]]));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function filter(page, query) {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill(query);
  await page.locator('#filterButton').click();
}
async function sorted(page, first, timeout = 10_000) {
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready', { timeout });
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe(String(first));
}
async function jump(page, row) {
  await page.locator('#largeReadRowInput').fill(String(row));
  await page.locator('#largeReadRowInput').press('Enter');
}

for (const locale of ['en', 'zh-cn']) {
test(`CSV global sort cancels, composes with filters and search, and restores saved keys (${locale})`, async ({ page, request }, info) => {
  const path = await fixture(info, 'sort.csv', dataset());
  const before = hash(await readFile(path));
  const smallPath = await fixture(info, 'small.csv', 'id,note\n1,editable\n');
  const gate = await (await request.post('/__test/read-plan', { data: { path, kind: 'index' } })).json();
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption(locale);
  await clickControl(page, '#gridTabButton');
  const opened = await openFile(page, path);
  await page.locator('#sortButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-phase', 'scanning');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(1));
  expect((await snapshot(page)).largeView.active).toBe(false);
  await expect(page.locator('#largeViewState')).toHaveText(locale === 'en' ? 'Preparing sort keys' : '\u6b63\u5728\u51c6\u5907\u6392\u5e8f\u952e');
  await page.locator('#cancelLargeViewButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', '');
  expect((await snapshot(page)).largeView.active).toBe(false);
  await page.locator('#sortButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-phase', 'scanning');
  const small = await openFile(page, smallPath);
  await editCell(page, 0, 1, 'edited while sorting');
  expect((await request.post(`/__test/read-release/${gate.id}`)).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get(`/api/view?id=${opened.documentId}&generation=1`)).json()).sortKeys?.length).toBe(1);
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  await expect(page.locator('#largeViewBar')).toBeHidden();
  await tab(page, opened.documentId).locator('.file-button').click();
  await sorted(page, 100000);
  await expect(page.locator('#viewChips')).toContainText('id');
  await command(page, 'view.saveSort');
  await expect(page.locator('.saved-sort-chip')).toHaveCount(1);
  await jump(page, 100000);
  await expect.poll(async () => (await snapshot(page, [99999])).records[0].values).toEqual(record(1));
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findWholeButton').click();
  await page.locator('#commandInput').fill('1');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(99999);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { write: async () => {}, writeText: async () => {} } }));
  await command(page, 'edit.copyRowCsv');
  await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(record(1).join(','));
  await page.locator('#commandInput').fill('100000');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-phase', 'complete');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-source-rows', '100001');
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(0);
  await expect(page.locator('#status')).not.toContainText(locale === 'en' ? 'Ordering matches' : '\u6b63\u5728\u6309\u5f53\u524d\u89c6\u56fe\u6392\u5217');
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).largeView.active).toBe(false);
  await page.locator('.saved-sort-chip button').first().click();
  await sorted(page, 100000);
  await filter(page, 'group_1');
  await sorted(page, 99997);
  expect((await snapshot(page)).sourceRowCount).toBe(25000);
  const view = (await snapshot(page)).largeView;
  expect(view.sortKeys).toHaveLength(1);
  if (locale === 'en') {
    for (let start = 0; start < 25000; start += 160) {
      const response = await request.post('/api/view/window', { data: { ...identity(view), start, count: 160 } });
      expect(response.ok()).toBe(true);
      const window = await response.json();
      expect(window.rows).toHaveLength(Math.min(160, 25000 - start));
      window.rows.forEach((cells, index) => {
        const source = 99997 - 4 * (start + index);
        expect(cells).toEqual(record(source));
        expect(window.sourceRows[index]).toBe(source);
      });
    }
  }
  await filter(page, 'group_2');
  await sorted(page, 99998);
  await command(page, 'view.saveFilter');
  await expect(page.locator('.saved-filter-chip')).toHaveCount(1);
  await cell(page, 0, 0);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  if (await page.locator('#closeInspectorButton').isVisible()) await page.locator('#closeInspectorButton').click();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: viewport.width === 390 ? 'dark' : 'light' });
    const overflow = await page.locator('#largeViewBar').evaluate(bar => {
      const bounds = bar.getBoundingClientRect();
      return [...bar.querySelectorAll('button,strong,progress,span')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width && (rect.left < bounds.left || rect.right > bounds.right + 1);
      }).map(element => element.id);
    });
    expect(overflow).toEqual([]);
    await page.screenshot({ path: info.outputPath(`sort-${locale}-${viewport.width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await filter(page, 'where CAST(id AS number) < 0');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(0);
  expect((await snapshot(page)).largeView.totalFinal).toBe(true);
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(1));
  expect((await snapshot(page)).sourceRowCount).toBe(100000);
  expect(hash(await readFile(path))).toBe(before);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});
}

test('multi-key UI preserves stable input ties and replays saved keys without row arrays', async ({ page }, info) => {
  const path = await fixture(info, 'ties.csv', dataset());
  await page.goto('/');
  const opened = await openFile(page, path);
  await page.locator('#sortButton').click();
  await sorted(page, 100000);
  await cell(page, 0, 1);
  await command(page, 'column.sortAscending');
  await sorted(page, 100000);
  await expect.poll(async () => (await snapshot(page)).largeView.sortKeys?.[0].column).toBe(1);
  await expect.poll(async () => (await snapshot(page, [1])).records[0].values).toEqual(record(99996));
  await cell(page, 0, 0);
  await command(page, 'column.addSortAscending');
  await sorted(page, 4);
  expect((await snapshot(page)).largeView.sortKeys).toHaveLength(2);
  await command(page, 'view.saveSort');
  await command(page, 'view.clear');
  await page.locator('.saved-sort-chip button').first().click();
  await sorted(page, 4);
  await jump(page, 25001);
  await expect.poll(async () => (await snapshot(page, [25000])).records[0].values).toEqual(record(1));
  await command(page, 'view.removeLastSortKey');
  await expect.poll(async () => (await snapshot(page)).largeView.sortKeys?.length).toBe(1);
  await sorted(page, 4);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-sorts')));
  expect(saved[0].keys).toHaveLength(2);
  expect(JSON.stringify(saved)).not.toContain('sourceRows');
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('late published sort cannot override clear; a late start after close is retired', async ({ page }, info) => {
  const path = await fixture(info, 'late.csv', dataset());
  await page.goto('/');
  const opened = await openFile(page, path);
  const held = deferred(), release = deferred();
  await page.route('**/api/sort/status', async route => {
    const response = await route.fetch();
    const value = await response.json();
    if (value.result) { held.resolve(); await release.promise; }
    await route.fulfill({ response }).catch(() => {});
  });
  await page.locator('#sortButton').click();
  await held.promise;
  expect((await snapshot(page, [0])).records[0].values).toEqual(record(1));
  await command(page, 'view.clear');
  release.resolve();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', '');
  await expect.poll(async () => (await snapshot(page)).largeView.viewVersion).toBe(3);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(1));
  const started = deferred(), returnStart = deferred();
  await page.route('**/api/sort/start', async route => {
    const response = await route.fetch();
    started.resolve();
    await returnStart.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.locator('#sortButton').click();
  await started.promise;
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  returnStart.resolve();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
  await expect(page.locator('#largeViewBar')).toBeHidden();
});

test('XLSX filtered sort uses source coordinates and sheet switching clears its keys', async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('sorted.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const before = hash(await readFile(path));
  await page.goto('/');
  const opened = await openFile(page, path);
  await filter(page, 'where CAST(c1 AS number) < 300');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(299);
  await cell(page, 0, 0);
  await page.locator('#sortButton').click();
  await sorted(page, 299);
  await jump(page, 299);
  await expect.poll(async () => (await snapshot(page, [298])).records[0].values).toEqual(['1', 'value']);
  expect((await snapshot(page, [298])).records[0].source).toBe(1);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.locator('#grid').hover();
  await page.mouse.wheel(300, 0);
  await expect.poll(async () => (await snapshot(page)).scrollX).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(path => JSON.parse(localStorage.getItem('opencsv-scroll-positions') || '[]')
    .find(entry => entry.path === path)?.scrollX ?? 0, path)).toBeGreaterThan(0);
  const old = identity((await snapshot(page)).largeView);
  await page.locator('#workbookSheetSelect').selectOption('2');
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  expect((await snapshot(page)).scrollX).toBe(0);
  expect((await snapshot(page)).scrollY).toBe(0);
  expect((await snapshot(page)).selected).toEqual({ row: 0, col: 0 });
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['900', 'other-sheet']);
  await expect(page.locator('body')).toHaveAttribute('data-sort-key-count', '0');
  await expect(page.locator('#largeViewBar')).toBeHidden();
  expect((await request.post('/api/view/status', { data: old })).ok()).toBe(false);
  expect(hash(await readFile(path))).toBe(before);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('source invalidation stops a pending sort and never publishes its prefix', async ({ page, request }, info) => {
  const data = dataset();
  const path = await fixture(info, 'stale-sort.csv', data);
  await request.post('/__test/read-plan', { data: { path, kind: 'index' } });
  await page.goto('/');
  const opened = await openFile(page, path);
  await page.locator('#sortButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-phase', 'scanning');
  await writeFile(path, data.replace('1,group_1', '0,group_1'));
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', '');
  expect((await snapshot(page)).sourceRowCount).toBe(0);
  expect((await snapshot(page)).largeView.active).toBe(false);
  await expect(page.locator('#sortButton')).toBeDisabled();
  await page.locator('#retryIndexButton').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await page.locator('#sortButton').click();
  await sorted(page, 100000);
  await writeFile(path, data.replace('2,group_2', '0,group_2'));
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'stale');
  await expect(page.locator('#largeViewState')).toHaveText('Source changed');
  expect((await snapshot(page)).sourceRowCount).toBe(0);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

for (const format of ['csv', 'xlsx']) {
test(`${format} native spill and partial row-map failures keep the previous sorted view`, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath(`native-storage.${format}`);
  execFileSync('go', ['run', './tests/large-workflows', '-generate-native-storage-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  const digest = async () => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
  };
  const before = await digest();
  const total = 20000;
  const row = source => [String(source), `group_${source % 3}`, 'x'.repeat(8192) + `key-${String(source).padStart(6, '0')}`];
  const zh = format === 'xlsx';
  await page.addInitScript(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.size > 4 * 1024 * 1024) throw new Error('whole-file array buffer is forbidden');
      return original.call(this);
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: async () => {}, writeText: async () => {} } });
  });
  await page.emulateMedia({ colorScheme: zh ? 'dark' : 'light' });
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption(zh ? 'zh-cn' : 'en');
  await clickControl(page, '#gridTabButton');
  let opened;
  if (!zh) opened = await openFile(page, path);
  else {
    const opening = page.waitForResponse(response => response.url().endsWith('/api/upload-open'));
    await page.keyboard.press('ControlOrMeta+o');
    await page.locator('#fileInput').setInputFiles(path);
    const response = await opening;
    expect(response.ok()).toBe(true);
    opened = await response.json();
    expect(opened.sourceKind).toBe('upload');
  }
  await expect.poll(async () => (await snapshot(page)).largeRead?.state, { timeout: 60_000 }).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(total);
  await filter(page, 'where id > 0');
  await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  await sorted(page, total);
  const prior = (await snapshot(page)).largeView;
  const verifyPrior = async () => {
    expect((await snapshot(page)).largeView.jobId).toBe(prior.jobId);
    for (const start of [0, total - 3]) {
      const response = await request.post('/api/view/window', { data: { ...identity(prior), start, count: 3 } });
      expect(response.ok()).toBe(true);
      const result = await response.json();
      const sources = [total - start, total - start - 1, total - start - 2];
      expect(result.rows).toEqual(sources.map(row));
      expect(result.sourceRows).toEqual(sources);
      expect(result.totalRowsFinal).toBe(true);
      await response.dispose();
    }
  };
  const faultIds = new Set();
  const failures = [];
  for (const [kind, failure, afterBytes] of [
    ['sort-spill', 'permission', 0], ['sort-spill', 'quota', 0],
    ['sort-rows', 'disk-full', 515], ['sort-rows', 'permission', 515],
  ]) {
    const planned = await request.post('/__test/offset-plan', { data: { path: opened.documentId, kind, failure, afterBytes } });
    expect(planned.ok()).toBe(true);
    const faultId = (await planned.json()).id;
    faultIds.add(faultId);
    const failing = page.waitForResponse(async response => response.url().endsWith('/api/sort/status') && response.ok() && (await response.json()).state === 'failed');
    await cell(page, 0, 2);
    await command(page, 'column.sortAscending');
    const failed = await (await failing).json();
    expect(failed.result).toBeUndefined();
    expect(failed.error).not.toContain('cannot rollback');
    expect(failed.error).toContain(failure === 'quota' ? 'max_temp_directory_size' : failure === 'disk-full' ? 'no space' : 'ermission');
    failures.push(failed);
    await expect(page.locator('#largeViewMessage')).toContainText(zh ? '\u539f\u89c6\u56fe\u4fdd\u6301\u4e0d\u53d8' : 'previous view is unchanged');
    await verifyPrior();
    const probes = await (await request.get('/__test/offsets')).json();
    const fault = probes.find(item => item.id === faultId);
    expect(fault).toMatchObject({ started: true, closed: true, removed: true, nativeClosed: true });
    if (failure === 'quota') expect(fault.scratchBytes).toBeGreaterThan(0);
    if (kind === 'sort-rows') expect(fault).toMatchObject({ failed: true, bytes: afterBytes });
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await page.locator('#largeViewMessage').evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath(`${kind}-${failure}-${viewport.width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await cell(page, 0, 2);
  const recoveryStatus = page.waitForResponse(async response => response.url().endsWith('/api/sort/status') && response.ok() && (await response.json()).state === 'ready', { timeout: 60_000 });
  await command(page, 'column.sortAscending');
  await sorted(page, 1, 60_000);
  expect((await (await recoveryStatus).json()).recoveryEngine).toBe('sqlite');
  await expect(page.locator('#largeViewMessage')).toBeHidden();
  const recovered = (await snapshot(page)).largeView;
  const cachedStatus = page.waitForResponse(response => response.url().endsWith('/api/sort/start'));
  await command(page, 'column.sortAscending');
  const cached = await (await cachedStatus).json();
  expect(cached).toMatchObject({ state: 'ready', phase: 'cached', recoveryEngine: 'sqlite' });
  expect(cached.result.jobId).toBe(recovered.jobId);
  await sorted(page, 1);
  for (let start = 0; start < total; start += 160) {
    const response = await request.post('/api/view/window', { data: { ...identity(recovered), start, count: 160 } });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    const sources = Array.from({ length: Math.min(160, total - start) }, (_, i) => start + i + 1);
    expect(result.rows).toEqual(sources.map(row));
    expect(result.sourceRows).toEqual(sources);
    expect(result.totalRowsFinal).toBe(true);
    await response.dispose();
  }
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findScopeSelect').selectOption('view');
  await page.locator('#commandInput').fill('key-020000');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: total - 1, col: 2 });
  await command(page, 'edit.copyRowCsv');
  await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(row(total).join(','));
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).largeView.active).toBe(false);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('1');
  expect(await digest()).toBe(before);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  const probes = (await (await request.get('/__test/offsets')).json()).filter(item => faultIds.has(item.id));
  expect(probes).toHaveLength(4);
  expect(probes.every(item => item.closed && item.removed && item.nativeClosed)).toBe(true);
  await info.attach('native-storage-probes', { body: JSON.stringify(probes, null, 2), contentType: 'application/json' });
  await info.attach('native-storage-errors', { body: JSON.stringify(failures, null, 2), contentType: 'application/json' });
});
}
