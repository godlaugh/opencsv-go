import { test, expect, fixture, openFile, command, snapshot, cell, populatedPixels } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const csv = rows => rows.map(row => row.map(value => `"${value.replaceAll('"', '""')}"`).join(',')).join('\n');

for (const format of ['utf8', 'utf16', 'xlsx']) {
  test(`${format} first long record displays and completes full-value queries`, async ({ page }, info) => {
    const wide = format === 'xlsx';
    const prefix = wide ? 'x'.repeat(32740) : 'x'.repeat(5 << 20) + '\u4e2d\ud83d\ude80\n"quoted",';
    const header = ['id', 'value', ...Array.from({ length: wide ? 254 : 1 }, (_, col) => `field${col}`)];
    const records = ['tail-c', 'tail-a', 'tail-b'].map((tail, index) => [String(index + 1), prefix + tail,
      ...Array.from({ length: wide ? 254 : 1 }, () => wide ? 'z'.repeat(32767) : 'keep')]);
    const data = csv([header, ...records]);
    let path = await fixture(info, 'first-long.csv', format === 'utf16'
      ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(data, 'utf16le')]) : data);
    if (wide) {
      await mkdir(info.outputDir, { recursive: true });
      const workbook = info.outputPath('first-wide.xlsx');
      execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', workbook, '-workbook-ui-csv', path], {
        env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
      });
      path = workbook;
    }
    const before = hash(await readFile(path));
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      write: async items => { globalThis.copied = await (await items[0].getType('text/plain')).text(); },
    } }));
    await page.goto('/');
    const opened = await openFile(page, path);
    expect(opened.largeRead).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(opened.document))).toBeLessThan(256 << 10);
    expect(opened.document.previewTruncated.length).toBeGreaterThan(0);
    expect(opened.document.preview[1][1]).toMatch(/\.\.\.$/);
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    expect((await snapshot(page, [0])).records[0].values[0]).toBe('1');
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('tail-c');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '1');
    await expect(page.locator('#findSourceValue mark')).toHaveText('tail-c');
    await expect(page.locator('#findRevealButton')).toBeHidden();
    await page.locator('#commandInput').fill('where id >= 2');
    await page.locator('#filterButton').click();
    await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(2);
    await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('2');
    await cell(page, 0, 1);
    const state = await snapshot(page);
    await page.locator('#grid').click({ position: { x: state.rowNumberWidth + state.columns[0].width + state.columns[1].width - 15 - state.scrollX, y: 20 } });
    await page.locator('#columnSortMode').selectOption('text');
    await page.locator('#columnSortDesc').click();
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
    await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(row => row.source)).toEqual([3, 2]);
    await page.locator('#commandInput').fill('tail-b');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('#findSourceValue mark')).toHaveText('tail-b');
    await page.locator('#grid').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row: 0, col: 0 });
    await command(page, 'edit.copyWithHeaders');
    await expect.poll(() => page.evaluate(() => globalThis.copied)).toBe('id\n3');
    await command(page, 'view.clear');
    await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('1');
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath(`${format}-${viewport.width}.png`) });
    }
    expect(hash(await readFile(path))).toBe(before);
    await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-tab-close`).click();
  });
}

test('long header copy and selected-value filter never use display prefixes', async ({ page }, info) => {
  const header = 'header'.repeat(2000), value = 'prefix-' + 'x'.repeat(12000) + '-tail';
  const path = await fixture(info, 'header.csv', csv([[header, 'value'], ...Array.from({ length: 1000 }, (_, i) => [String(i + 1), value + (i % 2 ? 'B' : 'A')])]));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    write: async items => { globalThis.copied = await (await items[0].getType('text/plain')).text(); },
  } }));
  await page.goto('/');
  await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 0);
  await command(page, 'edit.copyWithHeaders');
  await expect.poll(() => page.evaluate(() => globalThis.copied)).toBe(header + '\n1');
  await command(page, 'view.filterBuilder');
  await page.locator('#conditionColumn').selectOption('0');
  await page.locator('#conditionOperator').selectOption('equals');
  await page.locator('#conditionValue').fill('1');
  const sent = page.waitForRequest(request => new URL(request.url()).pathname === '/api/filter/start');
  await page.locator('#applyConditionButton').click();
  expect((await sent).postDataJSON().options.expression).toBe("c1 = '1'");
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(1);
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(1000);
  await cell(page, 0, 1);
  let failLiteral = true;
  await page.route('**/api/filter/literal', async route => {
    if (failLiteral) { failLiteral = false; await route.fulfill({ status: 400, json: { error: 'test literal read failed' } }); }
    else await route.continue();
  });
  await command(page, 'column.filterBySelectedValue');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(500);
  expect((await snapshot(page, [0, 1])).records.map(row => row.source)).toEqual([1, 3]);
  await expect(page.locator('#largeViewMessage')).toContainText('Retry Save');
  await command(page, 'view.saveFilter');
  await expect(page.locator('body')).toHaveAttribute('data-saved-filter-count', '1');
  await expect(page.locator('#largeViewMessage')).toBeHidden();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('opencsv-saved-filters'))[0].body.query)).toBe(value + 'A');
});

test('saved-view storage migrates legacy data and serializes concurrent updates across connections', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('opencsv-saved-filters', JSON.stringify([{ id: 'legacy', expression: 'id = 1' }]));
    localStorage.setItem('opencsv-recent-filters', '{"invalid":"collection"}');
  });
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const { openPresetStore } = await import('/src/preset-store.js');
    const left = await openPresetStore(), right = await openPresetStore();
    const key = 'opencsv-saved-filters';
    const before = left.read(key);
    await Promise.all([left.write(key, current => [...current, { id: 'left' }]), right.write(key, current => [...current, { id: 'right' }])]);
    const invalidLegacy = left.read('opencsv-recent-filters');
    await left.write('opencsv-recent-filters', current => [...current, { id: 'recovered' }]);
    await left.write('opencsv-saved-sorts', { invalid: 'collection' });
    const fresh = await openPresetStore();
    const invalidDatabase = fresh.read('opencsv-saved-sorts');
    await fresh.write('opencsv-saved-sorts', current => [...current, { id: 'recovered' }]);
    return { before, after: fresh.read(key), invalidLegacy, invalidDatabase,
      recent: fresh.read('opencsv-recent-filters'), sorts: fresh.read('opencsv-saved-sorts') };
  });
  expect(result.before.map(item => item.id)).toEqual(['legacy']);
  expect(result.after.map(item => item.id).sort()).toEqual(['left', 'legacy', 'right']);
  expect(result.invalidLegacy).toEqual([]);
  expect(result.invalidDatabase).toEqual([]);
  expect(result.recent).toEqual([{ id: 'recovered' }]);
  expect(result.sorts).toEqual([{ id: 'recovered' }]);
});

for (const encoding of ['utf8', 'utf16', 'xlsx']) {
test(`${encoding} oversized selected filter persists its complete literal and replays after reload`, async ({ page, request, server }, info) => {
  const wide = encoding === 'xlsx';
  const value = 'x'.repeat(wide ? 32740 : 5 << 20) + '\u4e2d\ud83d\ude80\n"%_tail';
  const records = [['id', 'value'], ['1', value], ['2', `before${value}after`], ['3', value.slice(0, -1) + 'X']];
  if (wide) for (let row = 0; row < records.length; row++) records[row].push(...Array.from({ length: 254 }, (_, col) => row ? 'z'.repeat(32767) : `field${col}`));
  const text = csv(records);
  let path = await fixture(info, 'literal.csv', encoding === 'utf16'
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : text);
  if (wide) {
    const workbook = info.outputPath('literal.xlsx');
    await mkdir(info.outputDir, { recursive: true });
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', workbook, '-workbook-ui-csv', path], {
      env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
    });
    path = workbook;
  }
  const before = hash(await readFile(path));
  const starts = [], blocks = [], literals = [];
  page.on('request', req => {
    if (/\/api\/(filter|sort)\/start$/.test(req.url())) starts.push(req.postDataJSON());
    if (/\/api\/sources\/[^/]+\/blocks\/\d+$/.test(req.url())) blocks.push(req.postDataBuffer().byteLength);
  });
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/api/filter/literal') literals.push(response.body().then(bytes => bytes.byteLength));
  });
  await page.goto('/');
  await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await expect.poll(async () => (await snapshot(page, [2])).records[0].values?.[0]).toBe('1');
  await cell(page, 2, 1);
  await command(page, 'column.filterBySelectedValue');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(row => row.values?.[0])).toEqual(['2', '1']);
  expect(starts.at(-1).options.queryCell.row).toBe(2);
  expect(JSON.stringify(starts.at(-1)).length).toBeLessThan(1024);
  if (encoding === 'utf8') {
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        if (key === 'opencsv-saved-filters') {
          IDBObjectStore.prototype.put = put;
          throw new DOMException('test quota exhausted', 'QuotaExceededError');
        }
        return put.call(this, value, key);
      };
    });
    await command(page, 'view.saveFilter');
    await expect(page.locator('#status')).toContainText('Saved view was not stored');
    await expect(page.locator('body')).toHaveAttribute('data-saved-filter-count', '0');
  }
  await command(page, 'view.saveFilter');
  await expect(page.locator('body')).toHaveAttribute('data-saved-filter-count', '1');
  await command(page, 'view.saveCombined');
  await expect(page.locator('body')).toHaveAttribute('data-saved-sort-count', '1');
  const readPresets = () => page.evaluate(async () => {
    const { openPresetStore } = await import('/src/preset-store.js');
    const store = await openPresetStore();
    return { filters: store.read('opencsv-saved-filters'), sorts: store.read('opencsv-saved-sorts') };
  });
  let saved = await readPresets();
  expect(saved.filters[0].body).toEqual({ mode: 'contains', query: value, column: 1, caseSensitive: false });
  expect(saved.sorts[0].filter.body).toEqual(saved.filters[0].body);
  expect(saved.filters[0].expression).toBe('');
  expect(saved.filters[0].body).not.toHaveProperty('queryCell');
  if (!wide) expect(await page.evaluate(() => localStorage.getItem('opencsv-saved-filters'))).toBeNull();
  await command(page, 'view.exportSavedSets');
  const exported = await page.evaluate(() => window.__opencsvLastSavedViewExportText);
  expect(JSON.parse(exported).filters[0].body.query).toBe(value);
  if (encoding === 'utf8') {
    await command(page, 'view.importSavedSets');
    await page.locator('#resetSavedViewsButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-saved-filter-count', '0');
    await command(page, 'view.importSavedSets');
    await page.locator('#savedViewImportText').fill(exported);
    await page.locator('#applySavedViewImportButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-saved-view-import', '1:1');
  }
  await server.restart();
  await page.reload();
  await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await page.locator('.saved-view-chip button').first().click();
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(row => row.values?.[0])).toEqual(['2', '1']);
  if (!wide) {
    expect(starts.at(-1).optionsSource).toBeTruthy();
    expect(starts.at(-1)).not.toHaveProperty('options');
  } else expect(starts.at(-1).options.filter.query).toBe(value);
  await command(page, 'view.clear');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(3);
  await page.locator('.saved-filter-chip button').first().click();
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(2);
  await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(row => row.values?.[0])).toEqual(['1', '2']);
  if (!wide) {
    expect(starts.at(-1).optionsSource).toBeTruthy();
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...blocks)).toBeLessThanOrEqual(4 << 20);
  } else expect(starts.at(-1).options.query).toBe(value);
  expect(Math.max(...await Promise.all(literals))).toBeLessThanOrEqual(256 << 10);
  for (const start of starts.filter(item => item.optionsSource)) {
    expect((await request.get(`/api/sources/${start.optionsSource}`)).status()).toBe(404);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`literal-${encoding}-${width}.png`) });
  }
  expect(hash(await readFile(path))).toBe(before);
  saved = await readPresets();
  expect(saved.filters[0].body.query).toBe(value);
});
}
