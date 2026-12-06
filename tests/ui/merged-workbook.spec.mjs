import { test, expect, fixture, openFile, command, snapshot, populatedPixels, clickControl, waitForObservedApp } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const records = Array.from({ length: 320 }, (_, i) => [String(i + 10), String(i + 20), 'first', 'payload']);

async function workbook(info, large = false) {
  const csv = await fixture(info, 'source.csv', ['id,value,group,payload', ...records.map(row => row.join(','))].join('\n'));
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('merged.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path,
    '-workbook-ui-csv', csv, `-workbook-ui-padding=${large}`], { env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
  return path;
}

async function ready(page, count) {
  await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
}

async function allRows(page, request) {
  const state = await snapshot(page);
  const rows = [];
  for (let start = 0; start < state.sourceRowCount; start += 160) {
    const response = await request.post('/api/view/window', { data: { ...identity(state.largeView), start, count: 160 } });
    expect(response.ok(), await response.text()).toBe(true);
    rows.push(...(await response.json()).rows);
  }
  return rows;
}

for (const large of [false, true]) for (const chooser of [false, true]) {
  test(`${large ? 'large' : 'small'} ${chooser ? 'chooser' : 'path'} merges full queries and switches sheets`, async ({ page, request }, info) => {
    const path = await workbook(info, large);
    const before = digest(await readFile(path));
    await page.goto('/');
    await waitForObservedApp(page);
    if (chooser) await page.locator('#fileInput').setInputFiles(path);
    else await openFile(page, path);
    await ready(page, 322);
    await expect(page.locator('#workbookViewBar')).toBeVisible();
    await expect(page.locator('#workbookTabs [role="tab"]')).toHaveText(['Data', 'Other', 'merged sheet']);
    await expect(page.getByRole('tab', { name: 'merged sheet', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#workbookSheetSelect')).toBeHidden();
    await expect(page.locator('body')).toHaveAttribute('data-workbook-view', 'merged');
    await expect(page.locator('#workbookMergeMembers')).toContainText('Data / Other');
    expect(await allRows(page, request)).toEqual([...records, ['1', '2', 'other', ''], ['2', '10', 'other', '']]);
    // Search and filter values only present in the second worksheet.
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#findWholeButton').click();
    await page.locator('#commandInput').fill('other');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '2');
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(2);
    expect(await allRows(page, request)).toEqual([['1', '2', 'other', ''], ['2', '10', 'other', '']]);
    await command(page, 'view.clear');
    await ready(page, 322);
    await page.locator('#sortButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
    expect((await allRows(page, request)).map(row => row[0])).toEqual([...records.map(row => row[0]).reverse(), '2', '1']);
    const mergedGeneration = (await snapshot(page)).largeRead.generation;
    await page.getByRole('tab', { name: 'Other', exact: true }).click();
    await ready(page, 2);
    expect((await snapshot(page)).largeRead.state).toBe('ready');
    await expect(page.locator('body')).toHaveAttribute('data-workbook-view', 'single');
    expect((await snapshot(page)).largeRead.generation).toBeGreaterThan(mergedGeneration);
    expect((await snapshot(page)).viewMapped).toBe(false);
    await page.locator('#workbookMergeButton').click();
    await ready(page, 322);
    expect((await allRows(page, request))[0]).toEqual(records[0]);
    await page.getByRole('tab', { name: 'Other', exact: true }).click();
    await ready(page, 2);
    await page.getByRole('tab', { name: 'Data', exact: true }).click();
    await ready(page, 320);
    await page.locator('#workbookMergeButton').click();
    await ready(page, 322);
    const generation = (await snapshot(page)).largeRead.generation;
    await page.locator('#workbookMergeButton').focus();
    await page.keyboard.press('Home');
    await expect(page.getByRole('tab', { name: 'Data', exact: true })).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.getByRole('tab', { name: 'merged sheet', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    expect((await snapshot(page)).largeRead.generation).toBe(generation);
    if (!large && !chooser) {
      await page.keyboard.press('Escape');
      for (const scheme of ['light', 'dark']) for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.setViewportSize(viewport);
        expect(await populatedPixels(page)).toBeGreaterThan(10);
        const geometry = await page.locator('#workbookViewBar').evaluate(bar => {
          const bounds = bar.getBoundingClientRect();
          const controls = [...bar.querySelectorAll('button, #workbookMergeMembers')].map(node => node.getBoundingClientRect().toJSON());
          const grid = document.querySelector('#grid').getBoundingClientRect();
          return { width: bar.clientWidth, scrollWidth: bar.scrollWidth, bottom: bounds.bottom, gridTop: grid.top, controls };
        });
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
        expect(geometry.gridTop).toBeGreaterThanOrEqual(geometry.bottom);
        for (const control of geometry.controls) { expect(control.right).toBeLessThanOrEqual(viewport.width); expect(control.left).toBeGreaterThanOrEqual(0); }
        await page.screenshot({ path: info.outputPath(`merged-${scheme}-${viewport.width}.png`) });
      }
    }
    expect(digest(await readFile(path))).toBe(before);
    await command(page, 'file.close');
    await unlink(path);
  });
}

test('merge preference defaults on, persists off, and permits manual merge', async ({ page }, info) => {
  const path = await workbook(info);
  await page.goto('/');
  await waitForObservedApp(page);
  await clickControl(page, '#settingsTabButton');
  await expect(page.locator('#mergeMatchingSheetsCheckbox')).toBeChecked();
  await page.locator('#localeSelect').selectOption('zh-cn');
  await expect(page.getByLabel('列头相同的 sheet 合并处理')).toBeChecked();
  await page.locator('#mergeMatchingSheetsCheckbox').uncheck();
  await page.reload();
  await waitForObservedApp(page);
  await clickControl(page, '#settingsTabButton');
  await expect(page.locator('#mergeMatchingSheetsCheckbox')).not.toBeChecked();
  await clickControl(page, '#gridTabButton');
  await openFile(page, path);
  await expect(page.locator('body')).toHaveAttribute('data-workbook-view', 'single');
  await expect(page.getByRole('tab', { name: 'merged sheet', exact: true })).toBeVisible();
  expect((await snapshot(page)).largeRead).toBeNull();
  expect((await snapshot(page)).readOnly).toBe(false);
  const id = (await snapshot(page)).documentId;
  await page.locator('#workbookMergeButton').click();
  await ready(page, 322);
  expect((await snapshot(page)).documentId).toBe(id);
  await expect(page.locator('body')).toHaveAttribute('data-workbook-view', 'merged');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#mergeMatchingSheetsCheckbox').check();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('opencsv-merge-matching-sheets'))).toBe('true');
  await unlink(path);
});

test('different headers keep every sheet tab and omit merged sheet', async ({ page }, info) => {
  const csv = await fixture(info, 'different.csv', 'name,city\nAlice,Tokyo\n');
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('different.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path,
    '-workbook-ui-csv', csv, '-workbook-ui-padding=false'], { env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
  await page.goto('/');
  await waitForObservedApp(page);
  await openFile(page, path);
  await expect(page.locator('#workbookTabs [role="tab"]')).toHaveText(['Data', 'Other']);
  await expect(page.getByRole('tab', { name: 'merged sheet', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Data', exact: true })).toHaveAttribute('aria-selected', 'true');
  await command(page, 'file.close');
  await unlink(path);
});

test('manual merge of a small upload retains its source and tab owner', async ({ page, request }, info) => {
  const path = await workbook(info);
  await page.addInitScript(() => localStorage.setItem('opencsv-merge-matching-sheets', 'false'));
  await page.goto('/');
  await waitForObservedApp(page);
  await page.locator('#fileInput').setInputFiles(path);
  await expect.poll(async () => (await snapshot(page)).documentId).toBeTruthy();
  const original = await snapshot(page);
  expect(original.largeRead).toBeNull();
  await page.locator('#workbookMergeButton').click();
  await ready(page, 322);
  expect((await snapshot(page)).documentId).toBe(original.documentId);
  await expect(page.locator('.file-tab-row')).toHaveCount(1);
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  await ready(page, 320);
  await page.locator('#workbookMergeButton').click();
  await ready(page, 322);
  expect((await allRows(page, request)).at(-1)).toEqual(['2', '10', 'other', '']);
  await command(page, 'file.close');
  expect((await request.get(`/api/session?id=${original.documentId}`)).status()).toBe(400);
  await unlink(path);
});
