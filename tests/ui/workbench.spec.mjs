import { test, expect, fixture, openFile, cell, snapshot, populatedPixels, command, clickControl } from './helpers.mjs';

const people = [
  ['LS-001', 'Lane Daniels', 'Consumer', 'Brisbane', 'Queensland', 'Australia', 'Oceania', '22'],
  ['IZ-002', 'Alvarado Kriz', 'Home Office', 'Berlin', 'Berlin', 'Germany', 'Central', '32'],
  ['WK-003', 'Moon Weien', 'Consumer', 'Porirua', 'Wellington', 'New Zealand', 'Oceania', '21'],
  ['AN-004', 'Sanchez Maegan', 'Corporate', 'Kabul', 'Kabul', 'Afghanistan', 'Central Asia', '22'],
  ['ON-005', 'Row Jackson', 'Corporate', 'Townsville', 'Queensland', 'Australia', 'Oceania', '28'],
];
const csv = 'Customer ID,Customer Name,Segment,City,State,Country,Region,Age\n' + Array.from({ length: 120 }, (_, index) => people[index % people.length].join(',')).join('\n') + '\n';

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
