import { test, expect, fixture, openFile, cell, snapshot, populatedPixels, command, clickControl, waitForObservedApp, waitForDesktopPreflightPage } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const people = [
  ['LS-001', 'Lane Daniels', 'Consumer', 'Brisbane', 'Queensland', 'Australia', 'Oceania', '22'],
  ['IZ-002', 'Alvarado Kriz', 'Home Office', 'Berlin', 'Berlin', 'Germany', 'Central', '32'],
  ['WK-003', 'Moon Weien', 'Consumer', 'Porirua', 'Wellington', 'New Zealand', 'Oceania', '21'],
  ['AN-004', 'Sanchez Maegan', 'Corporate', 'Kabul', 'Kabul', 'Afghanistan', 'Central Asia', '22'],
  ['ON-005', 'Row Jackson', 'Corporate', 'Townsville', 'Queensland', 'Australia', 'Oceania', '28'],
];
const csv = 'Customer ID,Customer Name,Segment,City,State,Country,Region,Age\n' + Array.from({ length: 120 }, (_, index) => people[index % people.length].join(',')).join('\n') + '\n';

test('desktop preflight is ready on the initial welcome screen', async ({ page }) => {
  await page.goto('/');
  await waitForDesktopPreflightPage(page);
  expect((await snapshot(page)).documentId).toBeFalsy();
  await expect(page.locator('#grid')).toBeHidden();
  await page.keyboard.press('ControlOrMeta+o');
  await expect(page.locator('#openFileDialog')).toBeVisible();
  await page.locator('#pathInput').press('Escape');
  await expect(page.locator('#openFileDialog')).toBeHidden();
  await waitForDesktopPreflightPage(page);
});

test('observer startup waits for asynchronous modules', async ({ page }, info) => {
  await page.route('**/src/preset-store.js*', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() +
      '\nawait new Promise(resolve => { globalThis.__releaseObserverBootstrap = resolve; });\n' });
  });
  await page.goto('/');
  expect(await page.evaluate(() => typeof globalThis.__alphaRead)).toBe('undefined');
  let probes = 0;
  await waitForObservedApp({ evaluate: async callback => {
    const value = await page.evaluate(callback);
    // Release only after the readiness check has observed the suspended module.
    if (++probes === 1) await page.evaluate(() => globalThis.__releaseObserverBootstrap());
    return value;
  } });
  expect(probes).toBeGreaterThan(1);
  await page.unrouteAll({ behavior: 'wait' });
  const opened = await openFile(page, await fixture(info, 'observer-ready.csv', 'id,note\n1,ready\n'));
  expect((await snapshot(page)).documentId).toBe(opened.documentId);
  await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
});

test('queued close event cannot discard a newer chooser retry', async ({ page }, info) => {
  await page.addInitScript(() => {
    const original = EventTarget.prototype.addEventListener;
    window.__heldOpenCloses = [];
    window.__holdOpenClose = true;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (this.id === 'openFileDialog' && type === 'close') {
        return original.call(this, type, event => {
          const deliver = () => listener.call(this, event);
          if (window.__holdOpenClose) window.__heldOpenCloses.push(deliver);
          else deliver();
        }, options);
      }
      return original.call(this, type, listener, options);
    };
  });
  let uploads = 0;
  await page.route('**/api/upload-open*', async route => {
    if (++uploads === 1) await route.fulfill({ status: 400, contentType: 'application/json',
      body: JSON.stringify({ error: 'test storage failure', code: 'cache-storage' }) });
    else await route.continue();
  });
  const retained = await fixture(info, 'retained-dialog.csv', 'id,value\n1,retained\n');
  const selected = await fixture(info, 'selected-dialog.csv', 'id,value\n2,selected\n');
  await page.goto('/');
  const previous = await openFile(page, retained);
  await expect.poll(() => page.evaluate(() => __heldOpenCloses.length)).toBe(1);
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#fileInput').setInputFiles(selected);
  await expect(page.locator('#openFileError')).toBeVisible();
  expect((await snapshot(page)).documentId).toBe(previous.documentId);
  await page.evaluate(() => {
    __holdOpenClose = false;
    for (const deliver of __heldOpenCloses.splice(0)) deliver();
  });
  await expect(page.locator('#openFileDialog')).toBeVisible();
  const retry = page.waitForResponse(response => /\/api\/(upload-open|open)$/.test(new URL(response.url()).pathname));
  await page.locator('#pathInput').press('Enter');
  const response = await retry;
  expect(new URL(response.url()).pathname).toBe('/api/upload-open');
  expect(response.ok()).toBe(true); expect(uploads).toBe(2);
  await expect(page.locator('#openFileDialog')).toBeHidden();
  await expect.poll(async () => (await snapshot(page, [0])).records[0]?.values).toEqual(['2', 'selected']);
});

for (const theme of ['light', 'dark']) {
  test(`reference layout, ${theme} system theme and usable controls`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto('/');
    await expect(page.locator('body')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('body')).toHaveAttribute('data-theme-preference', 'system');
    await expect(page.locator('#welcomeScreen')).toBeVisible();
    await expect(page.locator('#grid')).toBeHidden();
    await expect(page.locator('#welcomeActions .file-action')).toHaveCount(4);
    await page.screenshot({ path: info.outputPath(`welcome-${theme}.png`) });
    const path = await fixture(info, 'E_commerce.csv', csv);
    await openFile(page, path);
    await expect(page.locator('#welcomeScreen')).toBeHidden();
    await expect(page.locator('.inspector')).toBeHidden();
    await expect(page.locator('#findBar')).toBeHidden();
    const bounds = await page.locator('#grid').boundingBox();
    expect(bounds.x).toBe(0);
    expect(bounds.width).toBe(1440);
    expect(bounds.y).toBeLessThan(80);
    expect(bounds.height).toBeGreaterThan(790);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await cell(page, 8, 0);
    await cell(page, 8, 7, { modifiers: ['Shift'] });
    await page.screenshot({ path: info.outputPath(`grid-${theme}.png`) });
    await page.locator('#searchToggleButton').click();
    await expect(page.locator('#commandInput')).toBeFocused();
    await page.locator('#commandInput').fill('Consumer');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('#findMatchCount')).toHaveText('1/48');
    await page.screenshot({ path: info.outputPath(`find-${theme}.png`) });
    await page.locator('#replaceToggleButton').click();
    await expect(page.locator('#replaceInput')).toBeVisible();
    await page.locator('#replaceInput').press('Escape');
    await expect(page.locator('#findBar')).toBeHidden();
    await expect(page.locator('#grid')).toBeFocused();
    await page.locator('#inspectorToggleButton').click();
    await expect(page.locator('#cellValueInput')).toBeVisible();
    await page.locator('#closeInspectorButton').click();
    await expect(page.locator('.inspector')).toBeHidden();
    await page.locator('#fileMenu > summary').click();
    await expect(page.locator('#saveButton')).toBeVisible();
    await page.locator('#fileMenu > summary').press('Escape');
    await expect(page.locator('#saveButton')).toBeHidden();
    const iconFailures = await page.evaluate(async () => {
      const names = [...document.querySelectorAll('[style*="--icon"]')].map(el => el.style.getPropertyValue('--icon').match(/url\("(.*?)"\)/)?.[1]).filter(Boolean);
      const results = await Promise.all([...new Set(names)].map(async url => [url, (await fetch(url)).ok]));
      return results.filter(([, ok]) => !ok);
    });
    expect(iconFailures).toEqual([]);
  });
}

test('system theme follows changes, explicit preferences persist', async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await openFile(page, await fixture(info, 'theme.csv', csv));
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#settingsQuickButton').click();
  await page.locator('#themePreferenceSelect').selectOption('light');
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'light');
  await page.locator('#settingsQuickButton').click();
  await page.locator('#themePreferenceSelect').selectOption('system');
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('body')).toHaveAttribute('data-theme', 'light');
});

test('horizontal tabs, recent files and keyboard menu navigation', async ({ page }, info) => {
  await page.goto('/');
  for (let index = 0; index < 8; index++) await openFile(page, await fixture(info, `customer-orders-${index}.csv`, csv));
  await expect(page.locator('body')).toHaveAttribute('data-open-tab-overflow', 'true');
  await expect(page.locator('body')).toHaveAttribute('data-active-open-tab-visible', 'true');
  await page.locator('#fileList .file-tab-row').first().locator('.file-button').click();
  await expect(page.locator('body')).toHaveAttribute('data-active-open-tab-visible', 'true');
  await page.locator('#editMenu > summary').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#undoButton')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#editMenu > summary')).toBeFocused();
  await clickControl(page, '#aboutMenuButton');
  await expect(page.locator('#aboutSupportPanel')).toBeVisible();
  await page.locator('#closeAboutSupportButton').click();
  await page.reload();
  await expect(page.locator('#recentFiles .file-button')).toHaveCount(8);
  await page.locator('#recentFiles .file-button').first().click();
  await expect.poll(async () => (await snapshot(page)).documentId).not.toBe('');
});

test('narrow screen remains usable without horizontal page overflow', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.screenshot({ path: info.outputPath('welcome-narrow.png') });
  await openFile(page, await fixture(info, 'customers.csv', csv));
  await page.locator('#searchToggleButton').click();
  await page.locator('#commandInput').fill('Berlin');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('#findMatchCount')).toHaveText('1/48');
  await page.screenshot({ path: info.outputPath('grid-narrow.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.locator('#closeFindButton').click();
  await page.locator('#inspectorToggleButton').click();
  const bounds = await page.locator('.inspector').boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await page.locator('#closeInspectorButton').click();
  await command(page, 'settings.open');
  await expect(page.locator('#settingsPanel')).toBeVisible();
});

test('scrollbars navigate real data and open failures stay visible in the dialog', async ({ page }, info) => {
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#pathInput').fill('/nonexistent/opencsv-ui-missing.csv');
  await page.locator('#pathInput').press('Enter');
  await expect(page.locator('#openFileError')).toBeVisible();
  await expect(page.locator('#openFileDialog')).toBeVisible();
  await page.locator('#closeOpenFileButton').click();
  await openFile(page, await fixture(info, 'scroll.csv', csv));
  const vertical = page.locator('#gridVerticalScroll');
  await expect(vertical).toBeVisible();
  await vertical.focus();
  await expect(vertical).toBeFocused();
  await vertical.press('End');
  await expect.poll(async () => (await snapshot(page)).scrollY).toBeGreaterThan(1000);
  await page.setViewportSize({ width: 600, height: 700 });
  const horizontal = page.locator('#gridHorizontalScroll');
  await expect(horizontal).toBeVisible();
  await horizontal.focus();
  await expect(horizontal).toBeFocused();
  await horizontal.press('ArrowRight');
  await expect.poll(async () => (await snapshot(page)).scrollX).toBeGreaterThan(0);
  await page.locator('#editMenu > summary').click();
  await page.locator('#findMenuButton').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#findBar')).toBeVisible();
  expect((await snapshot(page)).dirty).toBe(false);
});

test('split editor, Chinese labels and return from tool views stay usable', async ({ page }, info) => {
  await page.goto('/');
  await page.locator('#settingsQuickButton').click();
  await page.locator('#localeSelect').selectOption('zh-cn');
  await expect(page.locator('#fileMenu > summary')).toHaveText('文件');
  await expect(page.locator('#themePreferenceSelect option[value="light"]')).toHaveText('亮白');
  await page.locator('#homeButton').click();
  const first = await openFile(page, await fixture(info, 'first.csv', csv));
  await openFile(page, await fixture(info, 'second.csv', csv));
  await command(page, 'workbench.splitEditor');
  await expect(page.locator('#secondaryEditorGroup')).toBeVisible();
  await command(page, 'workbench.moveTabToOtherGroup');
  await expect(page.locator('#grid')).toBeVisible();
  await page.locator(`#fileList .file-tab-row[data-document-id="${first.documentId}"] .file-button`).click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(first.documentId);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('split-zh.png') });
  await command(page, 'workbench.closeSplitEditor');
  await expect(page.locator('#secondaryEditorGroup')).toBeHidden();
  await page.locator('#sqlTabButton').click();
  await expect(page.locator('#sqlInput')).toBeVisible();
  await page.locator('#homeButton').click();
  await expect(page.locator('#grid')).toBeFocused();
});

for (const locale of ['en', 'zh-cn']) for (const format of ['small CSV', 'large CSV', 'large XLSX']) {
  test(`empty grid keeps the open document distinct (${format}, ${locale})`, async ({ page }, info) => {
    await page.addInitScript(() => {
      const prototype = CanvasRenderingContext2D.prototype;
      for (const method of ['clearRect', 'fillText', 'strokeRect', 'stroke']) {
        const original = prototype[method];
        prototype[method] = function(...args) {
          if (this.canvas.id === 'grid') {
            if (method === 'clearRect') globalThis.__emptyGridPaint = { text: [], selection: [], lines: 0 };
            else if (method === 'fillText') globalThis.__emptyGridPaint?.text.push(String(args[0]));
            else if (method === 'stroke') { if (globalThis.__emptyGridPaint) globalThis.__emptyGridPaint.lines++; }
            else globalThis.__emptyGridPaint?.selection.push(args);
          }
          return original.apply(this, args);
        };
      }
    });
    await page.goto('/');
    await page.locator('#settingsQuickButton').click();
    await page.locator('#localeSelect').selectOption(locale);
    await page.locator('#homeButton').click();
    const message = locale === 'en' ? 'No rows to display' : '\u6ca1\u6709\u53ef\u663e\u793a\u7684\u884c';
    let path;
    if (format === 'large XLSX') {
      await mkdir(info.outputDir, { recursive: true });
      path = info.outputPath('empty-filter.xlsx');
      execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
        env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
      });
    } else {
      const contents = format === 'small CSV' ? 'id,note\n1,alpha\n2,beta\n'
        : 'id,note\n' + ('1,' + 'x'.repeat(120) + '\n').repeat(100000);
      path = await fixture(info, 'empty-filter.csv', contents);
    }
    const opened = await openFile(page, path);
    if (format !== 'small CSV') {
      expect(opened.largeRead).toBeTruthy();
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    }
    const before = await snapshot(page, [0]);
    expect(before.sourceRowCount).toBeGreaterThan(0);
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('where 1 = 0');
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(0);
    if (format !== 'small CSV') await expect.poll(async () => (await snapshot(page)).largeView.state).toBe('ready');
    expect((await snapshot(page)).documentId).toBe(opened.documentId);
    await expect(page.locator('#welcomeScreen')).toBeHidden();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => page.evaluate(() => __emptyGridPaint.text)).toContain(message);
      expect(await page.evaluate(() => __emptyGridPaint.selection)).toEqual([]);
      expect(await page.evaluate(() => __emptyGridPaint.lines)).toBe(0);
      await page.screenshot({ path: info.outputPath(`empty-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await command(page, 'view.clear');
    await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(before.sourceRowCount);
    await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(before.records[0].values);
    await expect.poll(() => page.evaluate(() => __emptyGridPaint.text.includes('No rows to display') ||
      __emptyGridPaint.text.includes('\u6ca1\u6709\u53ef\u663e\u793a\u7684\u884c'))).toBe(false);
    expect((await page.evaluate(() => __emptyGridPaint.selection)).length).toBeGreaterThan(0);
    await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
    await expect(page.locator('#welcomeScreen')).toBeVisible();
  });
}
