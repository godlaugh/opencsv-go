import { test as base, expect, fixture, openFile, cell, editCell, command, snapshot, populatedPixels, alphaDir, clickControl } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const executable = join(alphaDir, 'opencsv-filter-browser.test');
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
async function filter(page, query) {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill(query);
  await page.locator('#filterButton').click();
}
async function jump(page, row) {
  await page.locator('#largeReadRowInput').fill(String(row));
  await page.locator('#largeReadRowInput').press('Enter');
}

for (const locale of ['en', 'zh-cn']) {
test(`CSV nested Builder streams, cancels, restores across tabs, searches and copies mapped rows (${locale})`, async ({ page, request }, info) => {
  const path = await fixture(info, 'filter.csv', dataset());
  const smallPath = await fixture(info, 'small.csv', 'id,note\n1,editable\n');
  const gate = await (await request.post('/__test/read-plan', { data: { path, kind: 'index' } })).json();
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption(locale);
  await clickControl(page, '#gridTabButton');
  const opened = await openFile(page, path);
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#filterBuilderButton').click();
  await page.locator('#conditionColumn').selectOption('1');
  await page.locator('#conditionOperator').selectOption('equals');
  await page.locator('#conditionValue').fill('group_1');
  await page.locator('#conditionPrimaryOpenGroup').selectOption('1');
  await page.locator('#addConditionButton').click();
  const second = page.locator('.condition-row-extra').nth(0);
  await second.locator('[data-condition-field="join"]').selectOption('OR');
  await second.locator('[data-condition-field="column"]').selectOption('1');
  await second.locator('[data-condition-field="operator"]').selectOption('equals');
  await second.locator('[data-condition-field="value"]').fill('group_3');
  await second.locator('[data-condition-field="groupEnd"]').selectOption('1');
  await page.locator('#addConditionButton').click();
  const third = page.locator('.condition-row-extra').nth(1);
  await third.locator('[data-condition-field="column"]').selectOption('0');
  await third.locator('[data-condition-field="operator"]').selectOption('gte');
  await third.locator('[data-condition-field="value"]').fill('17');
  await page.locator('#applyConditionButton').click();
  await expect.poll(async () => (await snapshot(page)).largeView?.rows).toBe(72);
  expect((await snapshot(page)).sourceRowCount).toBe(72);
  expect((await snapshot(page)).largeView.totalFinal).toBe(false);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(17));
  await page.locator('#cancelLargeViewButton').click();
  await expect.poll(async () => (await snapshot(page)).largeView.state).toBe('cancelled');
  await expect(page.locator('#largeViewState')).toHaveText(locale === 'en' ? 'Filter cancelled' : '\u8fc7\u6ee4\u5df2\u53d6\u6d88');
  expect((await snapshot(page)).sourceRowCount).toBe(72);
  expect((await snapshot(page)).largeView.totalFinal).toBe(false);

  await command(page, 'view.editFilterBuilder');
  await page.locator('#applyConditionButton').click();
  await expect.poll(async () => (await snapshot(page)).largeView.state).toBe('running');
  const small = await openFile(page, smallPath);
  await editCell(page, 0, 1, 'edited during filter');
  expect((await request.post(`/__test/read-release/${gate.id}`)).ok()).toBe(true);
  await expect.poll(async () => (await (await request.get(`/api/view?id=${opened.documentId}&generation=1`)).json()).state).toBe('ready');
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  await expect(page.locator('#largeViewBar')).toBeHidden();
  await tab(page, opened.documentId).locator('.file-button').click();
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(49992);
  expect((await snapshot(page)).largeView.totalFinal).toBe(true);
  await expect(page.locator('#viewChips')).toContainText('group_1');
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('needle');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '49992');
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(49991);
  const tail = (await snapshot(page, [49991])).records[0];
  expect(tail.values).toEqual(record(99999));
  expect(tail.source).toBe(99999);
  await expect(page.locator('body')).toHaveAttribute('data-find-highlight', /49991:2:0-6/);
  // Formatter and mapped paging only; never access the host clipboard.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true,
    value: { write: async () => {}, writeText: async () => {} } }));
  await command(page, 'edit.copyRowCsv');
  await expect.poll(() => page.evaluate(() => window.__opencsvLastCopiedText)).toBe(record(99999).join(','));
  const version = (await snapshot(page)).largeView.viewVersion;
  await filter(page, 'where (id =');
  await expect(page.locator('#largeViewMessage')).toBeVisible();
  expect((await snapshot(page)).largeView.viewVersion).toBe(version);
  expect((await snapshot(page)).sourceRowCount).toBe(49992);
  if (await page.locator('#closeInspectorButton').isVisible()) await page.locator('#closeInspectorButton').click();
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const overflow = await page.locator('#largeViewBar').evaluate(bar => {
      const bounds = bar.getBoundingClientRect();
      return [...bar.querySelectorAll('button,strong,progress,span')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width && (rect.left < bounds.left || rect.right > bounds.right + 1);
      }).map(element => element.id);
    });
    expect(overflow).toEqual([]);
    expect((await page.locator('#viewChips').boundingBox()).height).toBeLessThan(50);
    expect((await page.locator('#grid').boundingBox()).height).toBeGreaterThan(300);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`filter-${viewport.width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(100000);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(1));
  expect((await snapshot(page)).viewMapped).toBe(false);
  await expect(page.locator('#largeViewBar')).toBeHidden();
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', 'edited during filter']);
});
}

test('late start and mapped window responses cannot replace a newer condition or another tab', async ({ page }, info) => {
  const path = await fixture(info, 'late.csv', dataset());
  const smallPath = await fixture(info, 'small.csv', 'id,note\n1,small\n');
  await page.goto('/');
  const opened = await openFile(page, path);
  const started = deferred(), release = deferred();
  let held = false;
  await page.route('**/api/filter/start', async route => {
    const response = await route.fetch();
    if (!held) { held = true; started.resolve(); await release.promise; }
    await route.fulfill({ response });
  });
  await filter(page, 'group_1');
  await started.promise;
  await filter(page, 'group_2');
  const small = await openFile(page, smallPath);
  release.resolve();
  await expect.poll(async () => {
    const response = await page.request.get(`/api/view?id=${opened.documentId}&generation=1`);
    return (await response.json()).viewVersion;
  }).toBe(3);
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  await tab(page, opened.documentId).locator('.file-button').click();
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(2));
  const oldWindow = deferred(), releaseWindow = deferred();
  let holdWindow = true;
  await page.route('**/api/view/window', async route => {
    const response = await route.fetch();
    if (holdWindow) { holdWindow = false; oldWindow.resolve(); await releaseWindow.promise; }
    await route.fulfill({ response }).catch(() => {});
  });
  await jump(page, 10000);
  await oldWindow.promise;
  await filter(page, 'group_3');
  await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBe(4);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(record(3));
  releaseWindow.resolve();
  await page.unroute('**/api/view/window');
  expect((await snapshot(page)).selected.row).toBe(0);
  expect((await snapshot(page, [9999])).records[0].values).toBeUndefined();
  await filter(page, 'missing-value');
  await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBe(5);
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(0);
  expect((await snapshot(page)).largeView.totalFinal).toBe(true);
  await page.locator('#commandInput').fill('needle');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '0');
  await filter(page, 'needle');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(100000);
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('XLSX filters missing cells, searches its mapped tail, and invalidates the view on sheet switch', async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('filtered.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await filter(page, 'where c9 = \'\'');
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(299);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: info.outputPath('xlsx-filter-dark.png') });
  const previous = identity((await snapshot(page)).largeView);
  await page.locator('#commandInput').fill('value');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '299');
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(298);
  expect((await snapshot(page, [298])).records[0].values).toEqual(['299', 'value']);
  await page.locator('#workbookSheetSelect').selectOption('2');
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['900', 'other-sheet']);
  expect((await snapshot(page)).largeView.active).toBe(false);
  await expect(page.locator('#largeViewBar')).toBeHidden();
  expect((await request.post('/api/view/status', { data: previous })).ok()).toBe(false);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('mapped copy pages missing rows and drops a late copy after filter replacement', async ({ page }, info) => {
  const path = await fixture(info, 'copy.csv', dataset());
  await page.addInitScript(() => {
    globalThis.copyWrites = [];
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { copyWrites.push(text); },
      write: async items => { copyWrites.push(await (await items[0].getType('text/plain')).text()); },
    } });
  });
  await page.goto('/');
  const opened = await openFile(page, path);
  await filter(page, 'group_1');
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  await cell(page, 0, 0);
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaX: 0, deltaY: 1000 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(1000 * rowHeight);
  await cell(page, 1000, 2, { modifiers: ['Shift'] });
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  const windows = [];
  page.on('request', req => { if (req.url().endsWith('/api/view/window')) windows.push(req.postDataJSON()); });
  await clickControl(page, '#copyFormatButton');
  const expected = Array.from({ length: 1001 }, (_, i) => record(i * 4 + 1).join('\t')).join('\n');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe(expected);
  expect(windows.length).toBeGreaterThan(4);
  expect(windows.every(body => body.count <= 160 && body.viewVersion === 2)).toBe(true);
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  const held = deferred(), release = deferred();
  let hold = true;
  await page.route('**/api/view/window', async route => {
    const response = await route.fetch();
    if (hold) { hold = false; held.resolve(); await release.promise; }
    await route.fulfill({ response }).catch(() => {});
  });
  await clickControl(page, '#copyFormatButton');
  await held.promise;
  await filter(page, 'group_2');
  await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBe(3);
  release.resolve();
  await expect.poll(async () => (await snapshot(page)).largeReadCopying).toBe(false);
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});
