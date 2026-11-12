import { test, expect, fixture, openFile, snapshot, cell, command, clickControl, populatedPixels } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const variants = ['small-csv', 'large-csv', 'small-xlsx', 'large-xlsx'];
const labels = ['Needle', 'needle', 'pre Needle post', '\u4e2d\u6587 Needle \u4e2d\u6587', '\u{1f600}Needle \u4e2d\u6587 Needle', 'other'];
const literalRanges = [[[0, 6]], [[0, 6]], [[4, 10]], [[3, 9]], [[2, 8], [12, 18]], []];
const hash = data => createHash('sha256').update(data).digest('hex');
const identity = value => Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, value[key]]));

async function openFixture(page, info, variant, count, many = false) {
  const large = variant.startsWith('large'), workbook = variant.endsWith('xlsx');
  const padding = large && !workbook ? 'p'.repeat(Math.ceil(12 * 1024 * 1024 / count)) : 'payload';
  const records = Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    return [String(id), many ? 'Needle' : labels[index % labels.length], many ? 'Needle' : id % 5 ? 'quiet' : 'Needle',
      id % 2 ? 'hide' : 'keep', id === 1 ? 'begin-hit' : id === Math.floor(count / 2) ? 'middle-hit' : id === count ? 'tail-hit' : '', padding];
  });
  const csv = await fixture(info, 'options.csv', 'id,label,other,group,marker,payload\n' + records.map(row => row.join(',')).join('\n') + '\n');
  let path = csv;
  if (workbook) {
    await mkdir(info.outputDir, { recursive: true });
    path = info.outputPath('options.xlsx');
    execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path, '-workbook-ui-csv', csv,
      `-workbook-ui-padding=${large}`], { env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
  }
  const sourceHash = hash(await readFile(path));
  await page.goto('/');
  await openFile(page, path);
  expect(Boolean((await snapshot(page)).largeRead)).toBe(large);
  if (large) await expect.poll(async () => (await snapshot(page)).largeRead?.state).toBe('ready');
  expect((await snapshot(page)).sourceRowCount).toBe(count);
  return { records, path, sourceHash };
}

async function filteredSorted(page, count) {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('keep');
  await clickControl(page, '#filterButton');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count / 2);
  const before = await snapshot(page);
  if (before.largeRead) await expect(page.locator('body')).toHaveAttribute('data-large-view-final', 'true');
  await cell(page, 0, 0);
  const response = page.waitForResponse(reply => new URL(reply.url()).pathname === (before.largeRead ? '/api/sort/start' : '/api/sort'));
  await command(page, 'column.sortDescending');
  expect((await response).ok()).toBe(true);
  if (before.largeRead) await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  await expect.poll(async () => (await snapshot(page, [0])).records[0].source).toBe(count);
}

async function columnSelection(page, column) {
  await page.keyboard.press('Escape');
  const before = await snapshot(page);
  const x = before.rowNumberWidth + before.columns.slice(0, column).reduce((sum, item) => sum + item.width, 0) + 20 - before.scrollX;
  await page.locator('#grid').click({ position: { x, y: 15 } });
}

async function startSearch(page, options) {
  if (options.column !== undefined) await columnSelection(page, options.column);
  await page.keyboard.press('ControlOrMeta+f');
  for (const [selector, wanted] of [['Case', options.caseSensitive], ['Whole', options.wholeCell], ['Regex', options.regex], ['Selection', options.column !== undefined]]) {
    const control = page.locator(`#find${selector}Button`);
    if ((await control.getAttribute('aria-pressed') === 'true') !== Boolean(wanted)) await control.click();
  }
  await page.locator('#findScopeSelect').selectOption(options.scope || 'view');
  await page.locator('#commandInput').fill(options.query);
  const large = Boolean((await snapshot(page)).largeRead);
  const response = page.waitForResponse(reply => new URL(reply.url()).pathname === (large ? '/api/search/start' : '/api/find'), { timeout: 5000 });
  await page.locator('#commandInput').press('Enter');
  const reply = await response;
  expect(reply.ok(), await reply.text()).toBe(true);
  const payload = await reply.json(), sent = reply.request().postDataJSON();
  const requestOptions = large ? sent.options : sent;
  for (const flag of ['caseSensitive', 'wholeCell', 'regex']) expect(requestOptions[flag]).toBe(Boolean(options[flag]));
  expect(requestOptions.scope).toBe(options.scope || 'view');
  if (options.column !== undefined) {
    expect(requestOptions.column).toBe(options.column);
    expect(requestOptions.cells || []).toEqual([]);
    expect(Buffer.byteLength(reply.request().postData())).toBeLessThan(1024);
  }
  if (large) await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'true');
  return { large, payload, sent, id: identity(payload) };
}

function expectedMatches(records, ids, options, mapped = false, many = false) {
  const found = [];
  ids.forEach((id, viewRow) => {
    const label = (id - 1) % labels.length;
    for (const col of options.column === undefined ? [1, 2, 4] : [options.column]) {
      let ranges = [];
      if (options.query.endsWith('-hit')) {
        if (col === 4 && records[id - 1][4] === options.query) ranges = [[0, options.query.length]];
      } else if (options.query === '\u4e2d\u6587') {
        if (col === 1 && label === 3) ranges = [[0, 2], [10, 12]];
        if (col === 1 && label === 4) ranges = [[9, 11]];
      } else if (options.query !== 'not-present') {
        const other = col === 2 && (many || id % 5 === 0);
        if (other) ranges = [[0, 6]];
        if (col === 1) {
          if (many) ranges = [[0, 6]];
          else if (options.regex) {
            if ([0, 1, 3].includes(label) && (!options.caseSensitive || label !== 1)) ranges = [[0, labels[label].length]];
          } else if ((!options.caseSensitive || label !== 1) && (!options.wholeCell || label < 2)) ranges = literalRanges[label];
        }
      }
      if (ranges.length) found.push({ row: id, col, viewRow: mapped ? viewRow : undefined,
        ranges: ranges.map(([start, end]) => ({ start, end })) });
    }
  });
  return found;
}

async function assertAllMatches(page, request, search, expected) {
  await expect(page.locator('#findMatchCount')).toHaveText(expected.length ? `1/${expected.length.toLocaleString('en-US')}` : '0/0');
  for (let offset = 0; offset < Math.max(1, expected.length); offset += 200) {
    const reply = await request.post(search.large ? '/api/search/page' : '/api/find', {
      data: search.large ? { ...search.id, offset, limit: 200 } : { ...search.sent, offset, limit: 200 },
    });
    expect(reply.ok(), await reply.text()).toBe(true);
    const result = await reply.json();
    expect(search.large ? result.status.matches : result.total).toBe(expected.length);
    if (search.large) expect(result.status.totalFinal).toBe(true);
    expect((result.matches || []).map(({ row, col, viewRow, ranges }) => ({ row, col, viewRow, ranges })))
      .toEqual(expected.slice(offset, offset + 200));
  }
}

async function assertSelected(page, match, records, sourcePreview) {
  if (sourcePreview) {
    await expect(page.locator('#findSourceCoordinate')).toHaveText(`Source row ${(match.row + 1).toLocaleString('en-US')}, column ${match.col + 1}`);
    await expect(page.locator('#findSourceValue')).toHaveText(records[match.row - 1][match.col]);
    await expect(page.locator('#findSourceValue mark')).toHaveText(match.ranges.map(range => records[match.row - 1][match.col].slice(range.start, range.end)));
  } else {
    const row = match.viewRow ?? match.row - 1;
    await expect.poll(async () => (await snapshot(page)).selected).toEqual({ row, col: match.col });
    await expect.poll(async () => (await snapshot(page, [row])).records[0].source).toBe(match.row);
    await expect.poll(async () => (await snapshot(page, [row])).records[0].values?.[match.col]).toBe(records[match.row - 1][match.col]);
    await expect(page.locator('body')).toHaveAttribute('data-find-highlight', match.ranges.map(range => `${row}:${match.col}:${range.start}-${range.end}`).join(','));
  }
}

const cases = [
  { query: 'Needle' }, { query: 'Needle', caseSensitive: true },
  { query: 'Needle', wholeCell: true }, { query: 'Needle', wholeCell: true, caseSensitive: true },
  { query: '^(?:Needle|\u4e2d\u6587 Needle \u4e2d\u6587)$', regex: true, wholeCell: true },
  { query: '^(?:Needle|\u4e2d\u6587 Needle \u4e2d\u6587)$', regex: true, caseSensitive: true },
  { query: '\u4e2d\u6587' }, { query: 'Needle', column: 1 }, { query: 'Needle', column: 2, caseSensitive: true, wholeCell: true },
  ...['begin-hit', 'middle-hit', 'tail-hit', 'not-present'].map(query => ({ query })),
];

for (const variant of variants) {
  test(`${variant} search options preserve full locators in original, sorted and whole-source scopes`, async ({ page, request }, info) => {
    const data = await openFixture(page, info, variant, 320);
    await page.emulateMedia({ colorScheme: variant.endsWith('xlsx') ? 'dark' : 'light' });
    const source = data.records.map((_, i) => i + 1), sorted = source.filter(id => id % 2 === 0).reverse();
    for (const stage of ['original', 'sorted', 'source']) {
      if (stage === 'sorted') await filteredSorted(page, source.length);
      for (const item of cases) {
        const options = { ...item, scope: stage === 'source' ? 'source' : 'view' };
        const expected = expectedMatches(data.records, stage === 'sorted' ? sorted : source, options, stage === 'sorted');
        const before = await snapshot(page);
        const search = await startSearch(page, options);
        await assertAllMatches(page, request, search, expected);
        if (expected.length) {
          await assertSelected(page, expected[0], data.records, stage === 'source');
          await page.locator('#findPrevButton').click();
          await expect(page.locator('#findMatchCount')).toHaveText(`${expected.length.toLocaleString('en-US')}/${expected.length.toLocaleString('en-US')}`);
          await assertSelected(page, expected.at(-1), data.records, stage === 'source');
          await page.locator('#findNextButton').click();
          await assertSelected(page, expected[0], data.records, stage === 'source');
          if (stage === 'source' && options.query === '\u4e2d\u6587') {
            for (const width of [1440, 390]) {
              await page.setViewportSize({ width, height: 900 });
              expect(await populatedPixels(page)).toBeGreaterThan(10);
              await page.screenshot({ path: info.outputPath(`unicode-${width}.png`) });
            }
            await page.setViewportSize({ width: 1440, height: 900 });
          }
        }
        expect((await snapshot(page)).sourceRowCount).toBe(before.sourceRowCount);
        expect((await snapshot(page)).viewMapped).toBe(stage !== 'original');
      }
    }
    expect(hash(await readFile(data.path))).toBe(data.sourceHash);
  });

  test(`${variant} complete column search navigates beyond 10000 in a sorted subset and the whole source`, async ({ page, request }, info) => {
    const data = await openFixture(page, info, variant, 20050, true);
    await filteredSorted(page, data.records.length);
    const source = data.records.map((_, i) => i + 1), sorted = source.filter(id => id % 2 === 0).reverse();
    for (const scope of ['view', 'source']) {
      const options = { query: 'Needle', column: 1, wholeCell: true, scope };
      const expected = expectedMatches(data.records, scope === 'view' ? sorted : source, options, scope === 'view', true);
      expect(expected.length).toBeGreaterThan(10000);
      const search = await startSearch(page, options);
      await assertAllMatches(page, request, search, expected);
      const pageStart = Math.floor((expected.length - 1) / 100) * 100;
      const steps = [['Prev', expected.length - 1], ...Array.from({ length: expected.length - pageStart }, (_, i) => ['Prev', expected.length - 2 - i]),
        ['Next', pageStart], ['Prev', pageStart - 1]];
      for (const [direction, ordinal] of steps) {
        await page.locator(`#find${direction}Button`).click();
        await expect(page.locator('#findMatchCount')).toHaveText(`${(ordinal + 1).toLocaleString('en-US')}/${expected.length.toLocaleString('en-US')}`);
        await assertSelected(page, expected[ordinal], data.records, scope === 'source');
      }
      expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath(`${scope}-many.png`) });
    }
    expect(hash(await readFile(data.path))).toBe(data.sourceHash);
  });
}

for (const variant of ['small-csv', 'small-xlsx']) {
  test(`${variant} column replace preview and apply retain scope after search navigation`, async ({ page, request }, info) => {
    const data = await openFixture(page, info, variant, 320, true);
    await filteredSorted(page, data.records.length);
    const options = { query: 'Needle', column: 1, wholeCell: true };
    await startSearch(page, options);
    await page.locator('#findPrevButton').click();
    await expect(page.locator('#findMatchCount')).toHaveText('160/160');
    await page.locator('#replaceToggleButton').click();
    await page.locator('#replaceInput').fill('changed');
    await page.locator('#replacePreviewButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-replace-preview-count', '160');
    await page.locator('#replaceButton').click();
    await expect.poll(async () => (await snapshot(page, [159])).records[0].values?.[1]).toBe('changed');
    for (const scope of ['view', 'source']) {
      await startSearch(page, { ...options, scope });
      await expect(page.locator('#findMatchCount')).toHaveText(scope === 'view' ? '1/159' : '1/160');
      await page.locator('#findPrevButton').click();
      await page.locator('#replaceToggleButton').click();
      await page.locator('#replaceInput').fill('changed');
      await page.locator('#replacePreviewButton').click();
      await expect(page.locator('body')).toHaveAttribute('data-replace-preview-count', scope === 'view' ? '159' : '160');
      const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/replace');
      await page.locator('#replaceAllButton').click();
      const reply = await response;
      expect(reply.ok()).toBe(true);
      expect(reply.request().postDataJSON().column).toBe(1);
      expect((await reply.json()).count).toBe(scope === 'view' ? 159 : 160);
      const { documentId } = await snapshot(page);
      for (const column of [1, 2]) {
        const response = await request.post('/api/find', { data: { documentId, scope: 'source', query: 'Needle', wholeCell: true, column, limit: 400 } });
        expect(response.ok()).toBe(true);
        const payload = await response.json();
        const expected = data.records.map((_, i) => i + 1).filter(id => column === 2 || (scope === 'view' && id % 2));
        expect(payload.total).toBe(expected.length);
        expect((payload.matches || []).map(match => [match.row, match.col])).toEqual(expected.map(id => [id, column]));
      }
      expect((await snapshot(page)).viewMapped).toBe(true);
      expect((await snapshot(page)).sourceRowCount).toBe(160);
    }
    await cell(page, 0, 1);
    await cell(page, 1, 1, { modifiers: ['Shift'] });
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#findScopeSelect').selectOption('view');
    await page.locator('#commandInput').fill('changed');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('#findMatchCount')).toHaveText('1/2');
    await columnSelection(page, 1);
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#replaceToggleButton').click();
    await page.locator('#replaceInput').fill('limited');
    await page.locator('#replacePreviewButton').click();
    await expect(page.locator('body')).toHaveAttribute('data-replace-preview-count', '2');
    const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/replace');
    await page.locator('#replaceAllButton').click();
    const reply = await response;
    expect(reply.ok()).toBe(true);
    expect(reply.request().postDataJSON().column).toBeUndefined();
    expect(reply.request().postDataJSON().cells).toEqual([{ row: 320, col: 1 }, { row: 318, col: 1 }]);
    expect((await reply.json()).count).toBe(2);
    expect(hash(await readFile(data.path))).toBe(data.sourceHash);
  });
}
