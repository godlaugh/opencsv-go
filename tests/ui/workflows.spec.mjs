import { test, expect, fixture, openFile, cell, editCell, command, snapshot, apiRows, populatedPixels } from './helpers.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const sample = 'id,name,team,score,date,note\n1,Ada,red,12,2026-05-01,alpha\n2,Bob,blue,8,2026-05-02,beta\n3,Chen,red,20,2026-05-03,alpha\n4,Dana,blue,5,2026-05-04,gamma\n';

test('AL-01 open CSV, TSV, upload and restore tab selection', async ({ page }, info) => {
  const csv = await fixture(info, 'people.csv', sample);
  const tsv = await fixture(info, 'other.tsv', 'id\tname\n7\tSeven\n8\tEight\n');
  await page.goto('/');
  await openFile(page, csv);
  await cell(page, 2, 1);
  const selection = (await snapshot(page)).selection;
  await openFile(page, tsv);
  expect((await snapshot(page, [0])).records[0].values).toEqual(['7', 'Seven']);
  await page.locator('#fileList .file-name').filter({ hasText: 'people.csv' }).first().click();
  await expect.poll(async () => (await snapshot(page)).selection).toBe(selection);
  expect((await snapshot(page, [2])).records[0].values[1]).toBe('Chen');
  await page.locator('#fileInput').setInputFiles(tsv);
  await expect(page.locator('body')).toHaveAttribute('data-open-source-kind', 'upload');
  await expect(page.locator('#saveButton')).toBeEnabled();
  await page.locator('#saveButton').click();
  await expect(page.locator('#saveAsPath')).toBeVisible();
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('open-upload.png') });
});

test('AL-02 cell edits, Chinese multiline text and undo/redo', async ({ page, request }, info) => {
  const path = await fixture(info, 'edit.csv', sample);
  await page.goto('/');
  await openFile(page, path);
  await editCell(page, 0, 1, '\u4e2d\u6587\nsecond line');
  expect((await snapshot(page)).dirty).toBe(true);
  expect((await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nsecond line');
  await command(page, 'edit.undo');
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('Ada');
  await command(page, 'edit.redo');
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nsecond line');
  await cell(page, 1, 1);
  await page.evaluate(() => navigator.clipboard.writeText('Paste A\tgreen\nPaste B\tyellow'));
  await page.keyboard.press('Meta+v');
  await expect.poll(async () => (await apiRows(page, request))[2].slice(1, 3)).toEqual(['Paste A', 'green']);
  expect((await apiRows(page, request))[3].slice(1, 3)).toEqual(['Paste B', 'yellow']);
  await editCell(page, 2, 2, '');
  await editCell(page, 3, 2, '');
  await cell(page, 1, 2);
  await cell(page, 3, 2, { modifiers: ['Shift'] });
  await command(page, 'cell.fillDown');
  await expect.poll(async () => (await apiRows(page, request)).slice(2).map(row => row[2])).toEqual(['green', 'green', 'green']);
  for (const [action, expectedRows, expectedCols] of [
    ['row.insert', 6, 6], ['row.delete', 5, 6], ['column.insert', 5, 7], ['column.delete', 5, 6],
  ]) {
    await cell(page, 1, 1);
    const before = await apiRows(page, request);
    await command(page, action);
    await expect.poll(async () => (await apiRows(page, request)).length).toBe(expectedRows);
    await expect.poll(async () => (await apiRows(page, request))[0].length).toBe(expectedCols);
    const changed = await apiRows(page, request);
    expect(changed).not.toEqual(before);
    await command(page, 'edit.undo');
    await expect.poll(() => apiRows(page, request)).toEqual(before);
    await command(page, 'edit.redo');
    await expect.poll(() => apiRows(page, request)).toEqual(changed);
  }
});

test('AL-03 save, reopen, backup restore and Save As through UI', async ({ page, request }, info) => {
  const original = '\ufeffid,name\r\n1,Ada\r\n2,Bob\r\n';
  const path = await fixture(info, 'fidelity.csv', original);
  await page.goto('/');
  await openFile(page, path);
  await editCell(page, 0, 1, '\u4e2d\u6587\nline');
  const savedResponse = page.waitForResponse(r => r.url().endsWith('/api/save'));
  await page.locator('#saveButton').click();
  const saved = await (await savedResponse).json();
  expect(await readFile(saved.backupPath, 'utf8')).toBe(original);
  await expect.poll(async () => (await snapshot(page)).dirty).toBe(false);
  await openFile(page, path);
  expect((await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nline');
  await page.locator('#restoreBackupButton').click();
  await page.locator('.restore-backup-item').first().click();
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('Ada');
  expect((await snapshot(page)).dirty).toBe(true);
  await command(page, 'edit.undo');
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nline');
  const before = await readFile(path);
  await page.locator('#saveAsButton').click();
  await page.locator('#saveAsPath').fill(path + '.copy.csv');
  await page.locator('#confirmSaveAsButton').click();
  await expect(page.locator('#saveAsPanel')).toBeHidden();
  expect(await readFile(path + '.copy.csv')).toEqual(before);
  expect(await readFile(path)).toEqual(before);
});

test('AL-04 find modes, navigation, scoped preview and replacement', async ({ page, request }, info) => {
  const path = await fixture(info, 'find.csv', 'id,name,note\n1,Ada,alpha\n2,ada,alpha\n3,Adam,alphabet\n4,Bob,beta\n');
  await page.goto('/');
  await openFile(page, path);
  const find = async (query, count) => {
    await page.locator('#commandInput').fill(query);
    await page.locator('#findButton').click();
    await expect(page.locator('#findMatchCount')).toHaveText(`1/${count}`);
  };
  await find('ada', 3);
  const first = (await snapshot(page)).selection;
  await page.locator('#findNextButton').click();
  await expect(page.locator('#findMatchCount')).toHaveText('2/3');
  expect((await snapshot(page)).selection).not.toBe(first);
  await page.locator('#findPrevButton').click();
  expect((await snapshot(page)).selection).toBe(first);
  await page.locator('#findCaseButton').click();
  await find('Ada', 2);
  await page.locator('#findWholeButton').click();
  await find('Ada', 1);
  await page.locator('#findWholeButton').click();
  await page.locator('#findRegexButton').click();
  await find('^Ad.*$', 2);
  await page.locator('#findRegexButton').click();
  await cell(page, 0, 2);
  await cell(page, 1, 2, { modifiers: ['Shift'] });
  await page.locator('#findSelectionButton').click();
  await page.locator('#commandInput').fill('alpha');
  await page.locator('#replaceInput').fill('changed');
  const before = await apiRows(page, request);
  const rangeBeforePreview = (await snapshot(page)).selection;
  await page.locator('#replacePreviewButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-replace-preview-count', '2');
  expect((await snapshot(page)).selection).toBe(rangeBeforePreview);
  expect(await apiRows(page, request)).toEqual(before);
  await page.locator('#replaceAllButton').click();
  await expect.poll(async () => (await apiRows(page, request)).slice(1).map(row => row[2])).toEqual(['changed', 'changed', 'alphabet', 'beta']);
  await command(page, 'edit.undo');
  await expect.poll(() => apiRows(page, request)).toEqual(before);
});

test('AL-06 SQL unsaved edits, join, CAST/date, history, export and errors', async ({ page }, info) => {
  const path = await fixture(info, 'sql.csv', sample);
  const teams = await fixture(info, 'teams.csv', 'team,label\nred,Red Team\nblue,Blue Team\n');
  await page.goto('/');
  await openFile(page, path);
  await editCell(page, 0, 3, '30');
  await page.locator('#sqlTabButton').click();
  const query = `SELECT c.id, t.label, CAST(c.score AS INTEGER) AS score, date(c.date, '+1 day') AS tomorrow FROM current c JOIN '${teams}' t ON c.team = t.team WHERE CAST(c.score AS INTEGER) >= 20 ORDER BY CAST(c.score AS INTEGER) DESC`;
  const run = async (sql) => {
    await page.locator('#sqlInput').fill(sql);
    await page.locator('#runSqlButton').click();
    await expect(page.locator('#runSqlButton')).toBeEnabled();
  };
  await run(query);
  await expect(page.locator('#sqlResult tbody tr')).toHaveCount(2);
  await expect(page.locator('#sqlResult tbody tr').first()).toContainText('30');
  await expect(page.locator('#sqlResult tbody tr').first()).toContainText('2026-05-02');
  await page.locator('#sqlResult tbody td').nth(1).click();
  await expect(page.locator('body')).toHaveAttribute('data-sql-result-selection', /.+/);
  const download = page.waitForEvent('download');
  await page.locator('#exportSqlResultButton').click();
  const exported = await download;
  const contents = await readFile(await exported.path(), 'utf8');
  expect(contents).toContain('Red Team');
  await run('SELECT invalid_column FROM current');
  await expect(page.locator('#sqlResult')).toContainText(/error|failed|column/i);
  await run(query);
  await expect(page.locator('#sqlResult tbody tr')).toHaveCount(2);
  await page.reload();
  await openFile(page, path);
  await page.locator('#sqlTabButton').click();
  await expect(page.locator('#sqlHistoryList')).toContainText(query);
});

test.describe('AL-10 focused system clipboard and both locales', () => {
  for (const locale of ['en', 'zh-cn']) {
    test(`clipboard, palette and shortcuts (${locale})`, async ({ page, request }, info) => {
      const path = await fixture(info, 'clipboard.csv', sample);
      await page.goto('/');
      await page.locator('#settingsTabButton').click();
      await page.locator('#localeSelect').selectOption(locale);
      await page.locator('#gridTabButton').click();
      await openFile(page, path);
      await page.bringToFront();
      await cell(page, 0, 1);
      await page.keyboard.press('Meta+c');
      await expect.poll(() => execFileSync('pbpaste', [], { encoding: 'utf8' })).toBe('Ada');
      await cell(page, 3, 1);
      await page.keyboard.press('Meta+v');
      await expect.poll(async () => (await apiRows(page, request))[4][1]).toBe('Ada');
      await page.keyboard.press('Meta+z');
      await expect.poll(async () => (await apiRows(page, request))[4][1]).toBe('Dana');
      await command(page, 'file.toggleReadOnly');
      expect((await snapshot(page)).readOnly).toBe(true);
      await expect(page.locator('#grid')).toBeFocused();
      await page.screenshot({ path: info.outputPath(`locale-${locale}.png`) });
    });
  }
});
