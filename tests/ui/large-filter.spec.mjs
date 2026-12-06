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
async function openColumn(page, column) {
  const state = await snapshot(page);
  const x = state.rowNumberWidth + state.columns.slice(0, column + 1).reduce((sum, item) => sum + item.width, 0) - 15 - state.scrollX;
  await page.locator('#grid').click({ position: { x, y: 20 } });
  await expect(page.locator('#columnMenu')).toBeVisible();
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

for (const delayedWindow of [false, true]) {
test(`partial filter window refills after publication grows (delayed window: ${delayedWindow})`, async ({ page, request }, info) => {
  const path = await fixture(info, 'partial-window.csv', dataset());
  const gate = await (await request.post('/__test/read-plan', { data: { path, kind: 'index' } })).json();
  const held = deferred(), release = deferred();
  let first = true;
  await page.route('**/api/view/window', async route => {
    const response = await route.fetch();
    if (first) {
      first = false;
      const payload = await response.json();
      expect(payload.rows).toHaveLength(40);
      expect(payload.pending).toBe(true);
      held.resolve();
      if (delayedWindow) await release.promise;
    }
    await route.fulfill({ response });
  });
  await page.goto('/');
  const opened = await openFile(page, path);
  try {
    await filter(page, 'where category = \'group_1\'');
    await held.promise;
    if (!delayedWindow) await expect.poll(async () => (await snapshot(page)).windowEnd).toBe(40);
    expect((await request.post(`/__test/read-release/${gate.id}`)).ok()).toBe(true);
    await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
    release.resolve();
    await expect.poll(async () => (await snapshot(page)).windowEnd).toBe(160);
    const current = await snapshot(page, Array.from({ length: 160 }, (_, index) => index));
    expect(current.sourceRowCount).toBe(25000);
    expect(current.selected.row).toBe(0);
    expect(current.records.map(item => item.source)).toEqual(Array.from({ length: 160 }, (_, index) => index * 4 + 1));
    expect(current.records.map(item => item.values)).toEqual(Array.from({ length: 160 }, (_, index) => record(index * 4 + 1)));
  } finally {
    release.resolve();
    await request.post(`/__test/read-release/${gate.id}`);
    await tab(page, opened.documentId).locator('.file-tab-close').click();
  }
});
}

test('display-budget-limited filter windows do not reload on unchanged publication', async ({ page }, info) => {
  const wide = row => [String(row), ...Array.from({ length: 64 }, () => '\u0001'.repeat(256))].join(',');
  const path = await fixture(info, 'budget-window.csv', ['id,' + Array.from({ length: 64 }, (_, index) => `field_${index}`).join(','),
    ...Array.from({ length: 700 }, (_, index) => wide(index + 1))].join('\n'));
  await page.goto('/');
  const opened = await openFile(page, path);
  expect(opened.largeRead).toBeTruthy();
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  let requests = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/view/window') requests++; });
  await filter(page, 'where CAST(c1 AS number) >= 1');
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  await expect.poll(async () => (await snapshot(page)).windowEnd).toBeGreaterThan(0);
  await expect.poll(async () => (await snapshot(page)).loadingWindow).toBe(false);
  const initial = await snapshot(page, [0]);
  expect(initial.sourceRowCount).toBe(700);
  expect(initial.windowEnd).toBeLessThan(160);
  expect(initial.records[0].source).toBe(1);
  const settledRequests = requests;
  for (const width of [1200, 1000, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  expect(requests).toBe(settledRequests);
  expect((await snapshot(page)).windowEnd).toBe(initial.windowEnd);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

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
  await openColumn(page, 8);
  await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-column-values-distinct', '2');
  await page.locator('#columnMenuValues input[value=""]').check();
  await page.locator('#columnApplyValues').click();
  await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(299);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: info.outputPath('xlsx-filter-dark.png') });
  const previous = identity((await snapshot(page)).largeView);
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('value');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '299');
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(298);
  expect((await snapshot(page, [298])).records[0].values).toEqual(['299', 'value']);
  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['900', 'other-sheet']);
  expect((await snapshot(page)).largeView.active).toBe(false);
  await expect(page.locator('#largeViewBar')).toBeHidden();
  expect((await request.post('/api/view/status', { data: previous })).ok()).toBe(false);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('high-cardinality checklist pages, searches and retains selections; All excludes values without enumerating the column', async ({ page }, info) => {
  const path = await fixture(info, 'values.csv', dataset());
  await page.goto('/');
  const opened = await openFile(page, path);
  await openColumn(page, 0);
  // The pure-Go SQLite distinct index is race-instrumented here, not a performance run.
  await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'ready', { timeout: 90_000 });
  await expect(page.locator('body')).toHaveAttribute('data-column-values-distinct', '100000');
  expect(await page.locator('#columnMenuValues input').count()).toBe(100);
  await page.locator('#columnMenuValues input[value="1"]').check();
  await page.locator('#largeValuesNext').click();
  await expect(page.locator('#columnMenuValues input').first()).toHaveValue('101');
  await page.locator('#columnMenuValues input[value="150"]').check();
  await page.locator('#largeValuesPrevious').click();
  await expect(page.locator('#columnMenuValues input').first()).toHaveValue('1');
  await expect(page.locator('#columnMenuValues input[value="1"]')).toBeChecked();
  await expect(page.locator('#largeValuesPrevious')).toBeDisabled();
  await page.locator('#largeValuesQuery').fill('99999');
  await expect(page.locator('#columnMenuValues input')).toHaveCount(1);
  await page.locator('#columnMenuValues input[value="99999"]').check();
  await page.locator('#largeValuesQuery').fill('');
  await expect(page.locator('#columnMenuValues input[value="1"]')).toBeChecked();
  await page.locator('#columnApplyValues').click();
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(3);
  await expect.poll(async () => (await snapshot(page, [0, 1, 2])).records.map(item => item.source)).toEqual([1, 150, 99999]);
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(100000);
  await openColumn(page, 1);
  await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'ready');
  await page.locator('#largeValuesAll').check();
  await page.locator('#columnMenuValues input[value="group_1"]').uncheck();
  await expect(page.locator('#largeValuesAll')).toBeChecked({ indeterminate: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.locator('#largeValuesQuery').scrollIntoViewIfNeeded();
    const bounds = await page.locator('#columnMenu').boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
    await page.screenshot({ path: info.outputPath(`values-${viewport.width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: info.outputPath('values-dark.png') });
  const applying = page.waitForRequest(req => req.url().endsWith('/api/filter/start'));
  await page.locator('#columnApplyValues').click();
  const body = (await applying).postDataJSON();
  expect(body.options).toMatchObject({ mode: 'values', values: ['group_1'], excludeValues: true });
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(75000);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].source).toBe(2);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('partial column values cancel honestly and abandoned starts are closed after a tab switch', async ({ page, request }, info) => {
  const path = await fixture(info, 'partial-values.csv', dataset());
  const smallPath = await fixture(info, 'small-values.csv', 'id,note\n1,small\n');
  const gate = await (await request.post('/__test/read-plan', { data: { path, kind: 'index' } })).json();
  await page.goto('/');
  const opened = await openFile(page, path);
  await openColumn(page, 1);
  await expect(page.locator('body')).toHaveAttribute('data-column-values-rows', '159');
  await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'running');
  await page.locator('#largeValuesCancel').click();
  await expect(page.locator('body')).toHaveAttribute('data-column-values-state', 'cancelled');
  await expect(page.locator('#largeValuesStatus')).toContainText('4+ values');
  await page.locator('#columnMenuValues input[value="group_1"]').check();
  await page.locator('#columnApplyValues').click();
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(40);
  expect((await request.post(`/__test/read-release/${gate.id}`)).ok()).toBe(true);
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(25000);
  const held = deferred(), release = deferred();
  let valuesIdentity;
  await page.route('**/api/values/start', async route => {
    const response = await route.fetch();
    valuesIdentity = identity(await response.json());
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await openColumn(page, 0);
  await held.promise;
  const small = await openFile(page, smallPath);
  release.resolve();
  await expect.poll(async () => (await request.post('/api/values/status', { data: valuesIdentity })).ok()).toBe(false);
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  await expect(page.locator('#columnMenu')).toBeHidden();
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
  page.on('request', req => { if (req.url().endsWith('/api/copy/window')) windows.push(req.postDataJSON()); });
  await clickControl(page, '#copyFormatButton');
  const expected = Array.from({ length: 1001 }, (_, i) => record(i * 4 + 1).join('\t')).join('\n');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe(expected);
  expect(windows.length).toBeGreaterThan(4);
  expect(windows.every(body => body.count <= 160 && body.viewVersion === 2)).toBe(true);
  expect(windows.every(body => JSON.stringify(body.columns) === '[0,1,2]' && body.maxBytes <= (1 << 20))).toBe(true);
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  const held = deferred(), release = deferred();
  let hold = true;
  await page.route('**/api/copy/window', async route => {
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
