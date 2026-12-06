import { test, expect, fixture, openFile, cell, editCell, command, snapshot, apiRows, populatedPixels, clickControl, waitForObservedApp } from './helpers.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { desktopTestPolicy } from './desktop-policy.mjs';

test.beforeEach(async ({}, info) => {
  test.skip(!desktopTestPolicy().desktop && info.tags.includes('@desktop'),
    'System clipboard acceptance awaits an authorized desktop run.');
});

const sample = 'id,name,team,score,date,note\n1,Ada,red,12,2026-05-01,alpha\n2,Bob,blue,8,2026-05-02,beta\n3,Chen,red,20,2026-05-03,alpha\n4,Dana,blue,5,2026-05-04,gamma\n';

for (const kind of ['small-csv', 'large-csv', 'large-xlsx-upload']) {
for (const width of [1440, 390]) {
test(`filter reveals its selected column after seeded search (${kind}, ${width})`, async ({ page }, info) => {
  const count = kind === 'large-csv' ? 20000 : 10;
  const row = index => [String(index + 1), ...Array.from({ length: 22 }, (_, col) => `value_${col + 1}_${index}`), 'x'.repeat(512)];
  const csv = await fixture(info, 'wide.csv', [Array.from({ length: 24 }, (_, col) => `field_${col}`).join(','),
    ...Array.from({ length: count }, (_, index) => row(index).join(','))].join('\n'));
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/');
  await waitForObservedApp(page);
  if (kind === 'large-xlsx-upload') {
    await mkdir(info.outputDir, { recursive: true });
    const path = info.outputPath('wide.xlsx');
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path, '-workbook-ui-csv', csv], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    await page.keyboard.press('ControlOrMeta+o');
    await page.locator('#fileInput').setInputFiles(path);
  } else await openFile(page, csv);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(0));
  expect(Boolean((await snapshot(page)).largeRead)).toBe(kind !== 'small-csv');
  await cell(page, 0, 1);
  await page.keyboard.press('ControlOrMeta+f');
  await expect(page.locator('#commandInput')).toHaveValue('value_1_0');
  await expect.poll(async () => (await snapshot(page)).scrollX).toBeGreaterThan(0);
  await info.attach('seeded-search-position', { body: JSON.stringify(await snapshot(page)), contentType: 'application/json' });
  await page.locator('#commandInput').fill('where CAST(c1 AS number) >= 1');
  await page.locator('#filterButton').click();
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(true);
  if (kind !== 'small-csv') await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(0));
  await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: 0, col: 0 });
  await expect.poll(async () => (await snapshot(page)).scrollX).toBe(0);
  expect((await snapshot(page)).sourceRowCount).toBe(count);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  const assertVisible = async name => {
    const position = await page.evaluate(() => {
      const state = __alphaRead(), grid = document.querySelector('#grid');
      const left = state.rowNumberWidth + state.columns.slice(0, state.selected.col).reduce((sum, col) => sum + col.width, 0) - state.scrollX;
      return { ...state, left, right: left + state.columns[state.selected.col].width,
        viewportRight: grid.clientWidth - 12, nativeX: document.querySelector('#gridHorizontalScroll').scrollLeft };
    });
    await info.attach(name, { body: JSON.stringify(position), contentType: 'application/json' });
    expect(position.left).toBeGreaterThanOrEqual(position.rowNumberWidth);
    expect(position.right).toBeLessThanOrEqual(position.viewportRight);
    expect(position.nativeX).toBeCloseTo(position.scrollX, 0);
  };
  await assertVisible('filtered-position');
  await page.screenshot({ path: info.outputPath('filtered-selection.png') });

  const offset = (await snapshot(page)).columns[0].width;
  await page.locator('#grid').dispatchEvent('wheel', { deltaX: offset, deltaY: 0 });
  await expect.poll(async () => (await snapshot(page)).scrollX).toBe(offset);
  await cell(page, 0, 1);
  await command(page, 'column.filterBySelectedValue');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(1);
  if (kind !== 'small-csv') await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
  expect((await snapshot(page)).selected).toEqual({ row: 0, col: 1 });
  expect((await snapshot(page)).scrollX).toBe(offset);
  await assertVisible('preserved-column-position');

  for (const remaining of [count / 2, 0]) {
    await page.locator('#commandInput').fill(`where CAST(c1 AS number) <= ${remaining}`);
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(remaining);
    if (kind !== 'small-csv') await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
    await expect.poll(async () => (await snapshot(page)).scrollX).toBe(0);
    expect((await snapshot(page)).selected).toEqual({ row: 0, col: 0 });
    const beforeReuse = (await snapshot(page)).largeView;
    const response = page.waitForResponse(reply => new URL(reply.url()).pathname === (kind === 'small-csv' ? '/api/filter' : '/api/filter/start'));
    await page.locator('#filterButton').click();
    expect((await response).ok()).toBe(true);
    if (beforeReuse) {
      expect((await snapshot(page)).largeView.jobId).toBe(beforeReuse.jobId);
      expect((await snapshot(page)).largeView.viewVersion).toBe(beforeReuse.viewVersion);
    }
    await assertVisible(`reused-${remaining}-position`);
    if (remaining) await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(row(0));
    else {
      expect((await snapshot(page)).cacheRows).toBe(0);
      await page.screenshot({ path: info.outputPath('empty-filter.png') });
    }
    await page.locator('#grid').dispatchEvent('wheel', { deltaX: offset, deltaY: 0 });
    await page.setViewportSize({ width: width + 1, height: 900 });
    await expect.poll(() => page.locator('#grid').evaluate(grid => grid.clientWidth)).toBe(width + 1);
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.locator('#grid').evaluate(grid => grid.clientWidth)).toBe(width);
    await expect.poll(async () => (await snapshot(page)).scrollX).toBe(offset);
  }
  await page.locator(`.file-tab-close[data-document-id="${(await snapshot(page)).documentId}"]`).click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
});
}
}

test('large XLSX upload switches sheets without reopening a guessed path', async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('worksheets.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()));
  await page.locator('#fileInput').setInputFiles(path);
  const opened = await (await opening).json();
  expect(opened.error).toBeUndefined();
  expect(opened.sourceKind).toBe('upload');
  await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  await expect.poll(async () => (await snapshot(page)).columns.length).toBe(9);
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('value');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '300');
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(299);
  await expect(page.locator('#findMatchCount')).toHaveText('300/300');
  await page.locator('#findNextButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(0);
  await page.locator('#largeReadRowInput').fill('300');
  await page.locator('#largeReadGoButton').click();
  await expect.poll(async () => (await snapshot(page, [299])).records[0].values?.[8]).toBe('late-column');
  const source = await (await request.get(`/api/sources/${opened.sourceId}`)).json();
  expect(source.sealed).toBe(false);
  expect(source.received).toBeLessThan(source.size);
  const switchReply = page.waitForResponse(response => response.url().endsWith('/api/worksheet'));
  await page.locator('#workbookTabs [data-sheet-index="2"]').click();
  const switched = await (await switchReply).json();
  expect(switched.documentId).toBe(opened.documentId);
  expect(switched.sourceId).toBe(opened.sourceId);
  await expect.poll(async () => (await snapshot(page)).largeRead?.generation).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['900', 'other-sheet']);
  await expect(page.locator('#workbookSheetSelect')).toBeEnabled();
  await expect(page.locator('#largeReadRowInput')).toHaveValue('1');
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('worksheet-switch.png') });
  await page.locator('#workbookTabs [data-sheet-index="1"]').click();
  await expect.poll(async () => (await snapshot(page)).largeRead?.generation).toBe(3);
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values).toEqual(['1', 'value']);
  expect((await snapshot(page)).documentId).toBe(opened.documentId);
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
});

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
  await clickControl(page, '#saveButton');
  await expect(page.locator('#saveAsPath')).toBeVisible();
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('open-upload.png') });
});

test('AL-02 cell edits, Chinese multiline text and undo/redo', { tag: '@desktop' }, async ({ page, request }, info) => {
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

test('AL-01 late window responses cannot stall a newly opened document', async ({ page }, info) => {
  const data = 'id,name\n' + Array.from({ length: 1000 }, (_, i) => `${i + 1},first_${i}\n`).join('');
  const first = await fixture(info, 'first.csv', data);
  const second = await fixture(info, 'second.csv', data.replaceAll('first_', 'second_'));
  await page.goto('/');
  await openFile(page, first);
  const oldId = (await snapshot(page)).documentId;
  let release;
  let started;
  const held = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  await page.route('**/api/window?*', async route => {
    if (new URL(route.request().url()).searchParams.get('id') !== oldId) return route.continue();
    const response = await route.fetch();
    started();
    await held;
    try { await route.fulfill({ response }); } catch { /* A document switch may abort the old request. */ }
  });
  try {
    const height = (await snapshot(page)).rowHeight;
    await page.locator('#grid').dispatchEvent('wheel', { deltaY: height * 400 });
    await requested;
    await openFile(page, second);
    await page.locator('#grid').dispatchEvent('wheel', { deltaY: height * 300 });
    release();
    await expect.poll(async () => (await snapshot(page, [300])).records[0].values?.[1]).toBe('second_300');
  } finally { release(); }
});

test('AL-03 save, reopen, backup restore and Save As through UI', async ({ page, request }, info) => {
  const original = '\ufeffid,name\r\n1,Ada\r\n2,Bob\r\n';
  const path = await fixture(info, 'fidelity.csv', original);
  await page.goto('/');
  await openFile(page, path);
  await editCell(page, 0, 1, '\u4e2d\u6587\nline');
  const savedResponse = page.waitForResponse(r => r.url().endsWith('/api/save'));
  await clickControl(page, '#saveButton');
  const saved = await (await savedResponse).json();
  expect(await readFile(saved.backupPath, 'utf8')).toBe(original);
  await expect.poll(async () => (await snapshot(page)).dirty).toBe(false);
  await openFile(page, path);
  expect((await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nline');
  await clickControl(page, '#restoreBackupButton');
  await page.locator('.restore-backup-item').first().click();
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('Ada');
  expect((await snapshot(page)).dirty).toBe(true);
  await command(page, 'edit.undo');
  await expect.poll(async () => (await apiRows(page, request))[1][1]).toBe('\u4e2d\u6587\nline');
  const before = await readFile(path);
  await clickControl(page, '#saveAsButton');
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
    if (!(await page.locator('#findBar').isVisible())) await page.locator('#searchToggleButton').click();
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
  await page.locator('#replaceToggleButton').click();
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
  await clickControl(page, '#sqlTabButton');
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
  await clickControl(page, '#sqlTabButton');
  await expect(page.locator('#sqlHistoryList')).toContainText(query);
});

test('small-file exact sorting keeps precision, categories and saved-key semantics', async ({ page, request }, info) => {
  const data = 'id,amount\n1,9007199254740993\n2,9007199254740992\n3,001\n4,1.0\n5,1.0000000000000000002\n6,1.0000000000000000001\n7,\n8,NaN\n';
  const path = await fixture(info, 'precise-sort.csv', data);
  await page.goto('/');
  await openFile(page, path);
  expect((await snapshot(page)).largeRead).toBeNull();
  await cell(page, 0, 1);
  await command(page, 'column.sortAscending');
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(['3', '4', '6', '5', '2', '1', '8', '7']);
  await command(page, 'column.sortDescending');
  const descending = ['1', '2', '5', '6', '3', '4', '8', '7'];
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(descending);
  await expect.poll(async () => (await snapshot(page, [0, 1, 2, 3, 4, 5, 6, 7])).records.map(row => row.source)).toEqual(descending.map(Number));
  await command(page, 'view.saveSort');
  await command(page, 'view.clear');
  await page.locator('.saved-sort-chip button').first().click();
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(descending);
  const values = (await apiRows(page, request)).map(row => row[1]);
  expect(values).toEqual(['9007199254740993', '9007199254740992', '1.0000000000000000002', '1.0000000000000000001', '001', '1.0', 'NaN', '']);
  expect((await snapshot(page)).dirty).toBe(false);
  expect(await readFile(path, 'utf8')).toBe(data);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('small-exact-sort.png') });
});

test('AL-05 checklist, nested Builder, two-key sort, saved view and SQL handoff', async ({ page, request }, info) => {
  const path = await fixture(info, 'views.csv', sample);
  await page.goto('/');
  await openFile(page, path);
  const state = await snapshot(page);
  const menuX = state.rowNumberWidth + state.columns.slice(0, 3).reduce((n, c) => n + c.width, 0) - 15;
  await page.locator('#grid').click({ position: { x: menuX, y: 20 } });
  await page.locator('#columnMenuValues input[value="red"]').check();
  await page.locator('#columnApplyValues').click();
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(['1', '3']);
  await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(r => r.source)).toEqual([1, 3]);
  await command(page, 'view.clear');
  await page.locator('#filterBuilderButton').click();
  await page.locator('#conditionColumn').selectOption('2');
  await page.locator('#conditionOperator').selectOption('equals');
  await page.locator('#conditionValue').fill('red');
  await page.locator('#conditionPrimaryOpenGroup').selectOption('2');
  await page.locator('#addConditionButton').click();
  const second = page.locator('.condition-row-extra').nth(0);
  await second.locator('[data-condition-field="join"]').selectOption('OR');
  await second.locator('[data-condition-field="column"]').selectOption('2');
  await second.locator('[data-condition-field="operator"]').selectOption('equals');
  await second.locator('[data-condition-field="value"]').fill('blue');
  await second.locator('[data-condition-field="groupEnd"]').selectOption('2');
  await page.locator('#addConditionButton').click();
  const third = page.locator('.condition-row-extra').nth(1);
  await third.locator('[data-condition-field="column"]').selectOption('3');
  await third.locator('[data-condition-field="operator"]').selectOption('gte');
  await third.locator('[data-condition-field="value"]').fill('8');
  await page.locator('#applyConditionButton').click();
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(['1', '2', '3']);
  await cell(page, 0, 2);
  await command(page, 'column.sortAscending');
  await cell(page, 0, 3);
  await command(page, 'column.addSortDescending');
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(['2', '3', '1']);
  await expect.poll(async () => (await snapshot(page, [0, 1, 2])).records.map(r => r.source)).toEqual([2, 3, 1]);
  await command(page, 'view.saveFilter');
  await page.locator('.active-sort-chip button').first().click();
  await command(page, 'view.clear');
  await page.locator('.saved-filter-chip button').first().click();
  await page.locator('.saved-sort-chip button').first().click();
  await expect.poll(async () => (await apiRows(page, request)).map(row => row[0])).toEqual(['2', '3', '1']);
  await command(page, 'view.editFilterBuilder');
  await expect(page.locator('.condition-row-extra')).toHaveCount(2);
  await expect(page.locator('#conditionPrimaryOpenGroup')).toHaveValue('2');
  await page.locator('#closeConditionButton').click();
  await command(page, 'view.openFilterInSQL');
  await expect(page.locator('#sqlInput')).toHaveValue(/SELECT.*WHERE.*OR.*AND/s);
  await expect(page.locator('#sqlInput')).toHaveValue(/CAST\("score" AS REAL\)/);
  await page.locator('#runSqlButton').click();
  await expect(page.locator('#sqlResult tbody tr')).toHaveCount(3);
  await clickControl(page, '#gridTabButton');
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(4);
  expect((await snapshot(page)).dirty).toBe(false);
  expect(await readFile(path, 'utf8')).toBe(sample);
});

test('AL-07 profile rules, issue locations, deterministic fix and undo', async ({ page, request }, info) => {
  const path = await fixture(info, 'profile.csv', 'id,name,score\n1,Ada,150\n2,,bad\n3,Chen,10\n');
  await page.goto('/');
  await openFile(page, path);
  await clickControl(page, '#profileTabButton');
  await expect(page.locator('#profileColumns tbody tr')).toHaveCount(3);
  await page.locator('#toggleProfileSchemaButton').click();
  await page.locator('#profileSchemaInput').fill(JSON.stringify({ columns: [
    { name: 'name', required: true, default: 'Unknown' },
    { name: 'score', type: 'number', min: 0, max: 100 },
  ] }));
  await page.locator('#runProfileButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-profile-schema-issue-count', '4');
  const required = page.locator('#profileIssues tbody tr').filter({ hasText: 'schema-required' });
  await expect(required).toContainText('name');
  await expect(required.locator('td').nth(2)).toHaveText('3');
  await expect(required.locator('td').nth(3)).toHaveText('2');
  await expect(page.locator('#profileIssues tbody tr').filter({ hasText: 'schema-range' })).toHaveCount(2);
  const range = page.locator('#profileIssues tbody tr').filter({ hasText: 'schema-range' }).filter({ hasText: 'maximum' });
  await expect(range.locator('td').nth(2)).toHaveText('2');
  await expect(range.locator('td').nth(3)).toHaveText('3');
  await expect(page.locator('#profileIssues tbody tr').filter({ hasText: 'schema-type' })).toHaveCount(1);
  await range.locator('button').click();
  await expect.poll(async () => (await apiRows(page, request))[1][2]).toBe('100');
  await command(page, 'edit.undo');
  await expect.poll(async () => (await apiRows(page, request))[1][2]).toBe('150');
});

test('AL-08 keyed diff, navigation and merges in both directions', async ({ page }, info) => {
  const left = await fixture(info, 'left.csv', 'id,name\n1,Ada\n2,Bob\n3,Chen\n');
  const right = await fixture(info, 'right.csv', 'id,name\n3,Chen\n1,Grace\n2,Robert\n');
  await page.goto('/');
  await clickControl(page, '#diffButton');
  await page.locator('#leftDiffPath').fill(left);
  await page.locator('#rightDiffPath').fill(right);
  await page.locator('#diffKeyColumn').fill('id');
  await page.locator('#runDiffButton').click();
  await expect(page.locator('#diffResult tr.changed')).toHaveCount(2);
  const first = await page.locator('.active-diff').getAttribute('data-result-index');
  await page.locator('#diffNextButton').click();
  expect(await page.locator('.active-diff').getAttribute('data-result-index')).not.toBe(first);
  await page.locator('#diffPrevButton').click();
  expect(await page.locator('.active-diff').getAttribute('data-result-index')).toBe(first);
  const ada = page.locator('#diffResult tr.changed').filter({ hasText: 'Ada' });
  await ada.locator('button[title="Apply right row to left file"]').click();
  await expect.poll(() => readFile(left, 'utf8')).toContain('1,Grace\n');
  const bob = page.locator('#diffResult tr.changed').filter({ hasText: 'Bob' });
  await bob.locator('button[title="Apply left row to right file"]').click();
  await expect.poll(() => readFile(right, 'utf8')).toContain('2,Bob\n');
  await expect(page.locator('#diffResult tr.changed')).toHaveCount(0);
  expect(await readFile(left, 'utf8')).toBe('id,name\n1,Grace\n2,Bob\n3,Chen\n');
  expect(await readFile(right, 'utf8')).toBe('id,name\n3,Chen\n1,Grace\n2,Bob\n');
});

test('AL-09 read-only, dirty close, overwrite guard and server restart recovery', async ({ page, request, server }, info) => {
  const path = await fixture(info, 'safety.csv', sample);
  await page.goto('/');
  await openFile(page, path);
  await clickControl(page, '#readOnlyButton');
  await expect(page.locator('#saveButton')).toBeDisabled();
  await expect(page.locator('#cellValueInput')).toBeDisabled();
  const id = (await snapshot(page)).documentId;
  for (const [route, body] of [['/api/edit', { row: 1, col: 1, value: 'bad' }], ['/api/save', {}]]) {
    const response = await request.post(route, { data: { documentId: id, ...body } });
    expect(response.status()).toBe(400);
    expect(await response.text()).toContain('read-only');
  }
  expect(await readFile(path, 'utf8')).toBe(sample);
  await clickControl(page, '#readOnlyButton');
  await editCell(page, 0, 1, 'Recover me');
  await page.getByRole('button', { name: 'Close safety.csv', exact: true }).click();
  await expect(page.locator('#dirtyClosePanel')).toBeVisible();
  await page.locator('#cancelDirtyCloseButton').click();
  const external = sample.replace('Ada', 'External edit');
  await writeFile(path, external);
  await clickControl(page, '#saveButton');
  await expect(page.locator('#externalChangePanel')).toBeVisible();
  expect(await readFile(path, 'utf8')).toBe(external);
  await page.locator('#keepExternalChangeButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-dirty-draft', /safety\.csv/);
  await page.goto('about:blank');
  await server.restart();
  await page.goto('/');
  await page.locator('.recovery-draft-row .file-button').filter({ hasText: 'safety.csv' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-recovery-draft-restored', /safety\.csv/);
  expect((await apiRows(page, request))[1][1]).toBe('Recover me');
  expect((await snapshot(page)).dirty).toBe(true);
  expect(await readFile(path, 'utf8')).toBe(external);
  const clean = await fixture(info, 'unchanged.csv', 'id,name\n1,Unchanged\n');
  await openFile(page, clean);
  await page.goto('about:blank');
  await server.restart();
  await page.goto('/');
  await openFile(page, clean);
  expect((await apiRows(page, request))[1][1]).toBe('Unchanged');
  expect((await snapshot(page)).dirty).toBe(false);
});

test('AL-09 a delayed recovery export remains attached to its original tab', async ({ page, request, server }, info) => {
  const first = await fixture(info, 'draft-first.csv', 'id,name\n1,First\n');
  const second = await fixture(info, 'draft-second.csv', 'id,name\n2,Second\n');
  await page.goto('/');
  await openFile(page, first);
  let release;
  let started;
  const held = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  let holdNext = true;
  await page.route('**/api/export-view', async route => {
    if (!holdNext) return route.continue();
    holdNext = false;
    const response = await route.fetch();
    started();
    await held;
    await route.fulfill({ response });
  });
  try {
    await editCell(page, 0, 1, 'First recovery');
    await requested;
    await openFile(page, second);
    release();
    await expect(page.locator('body')).toHaveAttribute('data-dirty-draft', /draft-first\.csv/);
    await page.goto('about:blank');
    await server.restart();
    await page.goto('/');
    await page.locator('.recovery-draft-row .file-button').filter({ hasText: 'draft-first.csv' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-recovery-draft-restored', /draft-first\.csv/);
    await expect.poll(async () => (await apiRows(page, request))[1]?.[1]).toBe('First recovery');
    expect(await readFile(second, 'utf8')).toBe('id,name\n2,Second\n');
  } finally { release(); }
});

test('AL-09 a near-10 MB draft survives restart without localStorage limits', async ({ page, request, server }, info) => {
  const value = 'x'.repeat(180);
  const csv = 'id,name\n' + Array.from({ length: 50000 }, (_, i) => `${i + 1},${value}\n`).join('');
  expect(Buffer.byteLength(csv)).toBeGreaterThan(9_000_000);
  expect(Buffer.byteLength(csv)).toBeLessThan(10_000_000);
  const path = await fixture(info, 'large-recovery.csv', csv);
  await page.goto('/');
  await openFile(page, path);
  await editCell(page, 0, 1, 'Recovered large draft');
  await expect(page.locator('body')).toHaveAttribute('data-dirty-draft', /large-recovery\.csv/);
  expect(await page.evaluate(() => localStorage.getItem('opencsv-dirty-drafts'))).toBeNull();
  await page.goto('about:blank');
  await server.restart();
  await page.goto('/');
  await page.locator('.recovery-draft-row .file-button').filter({ hasText: 'large-recovery.csv' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-recovery-draft-restored', /large-recovery\.csv/);
  expect((await apiRows(page, request))[1]).toEqual(['1', 'Recovered large draft']);
  expect((await apiRows(page, request, 50000, 1))[0]).toEqual(['50000', value]);
  expect((await snapshot(page)).dirty).toBe(true);
  expect(await readFile(path, 'utf8')).toBe(csv);
});

test('AL-09 legacy recovery drafts migrate before localStorage is cleared', async ({ page, request }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('alpha-legacy-seeded')) return;
    sessionStorage.setItem('alpha-legacy-seeded', 'true');
    localStorage.setItem('opencsv-dirty-drafts', JSON.stringify([{
      id: '/legacy.csv', name: 'legacy.csv', detail: '/legacy.csv',
      csv: 'id,name\n1,Legacy recovery\n', rowCount: 1, columnCount: 2, updatedAt: 1,
    }]));
  });
  await page.goto('/');
  await expect(page.locator('.recovery-draft-row .file-button')).toContainText('legacy.csv');
  expect(await page.evaluate(() => localStorage.getItem('opencsv-dirty-drafts'))).toBeNull();
  await page.reload();
  await page.locator('.recovery-draft-row .file-button').filter({ hasText: 'legacy.csv' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-recovery-draft-restored', /legacy\.csv/);
  expect((await apiRows(page, request))[1][1]).toBe('Legacy recovery');
});

test('AL-01 toolbar and populated canvas fit desktop and narrow viewports', async ({ page }, info) => {
  const path = await fixture(info, 'viewport.csv', sample);
  await page.goto('/');
  await openFile(page, path);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect.poll(() => page.locator('.toolbar').evaluate((toolbar) => {
      const bounds = toolbar.getBoundingClientRect();
      return [...toolbar.querySelectorAll('button, input, select')].filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width && rect.height && (rect.left < bounds.left || rect.right > bounds.right + 1);
      }).map((element) => element.id || element.textContent.trim());
    })).toEqual([]);
    expect((await page.locator('#grid').boundingBox()).height).toBeGreaterThan(120);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`viewport-${viewport.width}.png`) });
  }
});

test.describe('AL-10 focused system clipboard and both locales', () => {
  for (const locale of ['en', 'zh-cn']) {
    test(`clipboard, palette and shortcuts (${locale})`, { tag: '@desktop' }, async ({ page, request }, info) => {
      const path = await fixture(info, 'clipboard.csv', sample);
      await page.goto('/');
      await clickControl(page, '#settingsTabButton');
      await page.locator('#localeSelect').selectOption(locale);
      await clickControl(page, '#gridTabButton');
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
      await expect.poll(async () => (await snapshot(page)).readOnly).toBe(true);
      await expect(page.locator('#grid')).toBeFocused();
      await page.screenshot({ path: info.outputPath(`locale-${locale}.png`) });
    });
  }
});
