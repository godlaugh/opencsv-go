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
  await command(page, 'column.filterBySelectedValue');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(500);
  expect((await snapshot(page, [0, 1])).records.map(row => row.source)).toEqual([1, 3]);
});
