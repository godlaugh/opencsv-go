import { test, expect, fixture, openFile, command, snapshot, cell, clickControl, populatedPixels } from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function filterAndSort(page, query, count) {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill(query);
  await clickControl(page, '#filterButton');
  await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(count);
  const before = await snapshot(page);
  if (before.largeRead) await expect.poll(async () => (await snapshot(page)).largeView?.totalFinal).toBe(true);
  await cell(page, 0, 0);
  await command(page, 'column.sortDescending');
  if (before.largeRead) {
    await expect.poll(async () => (await snapshot(page)).largeView?.viewVersion).toBeGreaterThan(before.largeView.viewVersion);
    await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
  }
}

async function find(page, query, scope = 'view') {
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#findScopeSelect').selectOption(scope);
  await page.locator('#commandInput').fill(query);
  await page.locator('#commandInput').press('Enter');
}

for (const format of ['csv', 'xlsx']) {
  test(`${format} reveals a search match ahead of delivered index progress`, async ({ page }, info) => {
    const count = format === 'csv' ? 30000 : 800, target = count / 2;
    const csv = await fixture(info, 'progress.csv', 'id,marker,payload\n' + Array.from({ length: count }, (_, index) =>
      `${index + 1},${index + 1 === target ? 'middle-hit' : 'ordinary'},${'x'.repeat(format === 'csv' ? 400 : 20)}\n`).join(''));
    let path = csv;
    if (format === 'xlsx') {
      await mkdir(info.outputDir, { recursive: true });
      path = info.outputPath('progress.xlsx');
      execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path, '-workbook-ui-csv', csv], {
        env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
      });
    }
    const held = deferred(), release = deferred();
    await page.route('**/api/index-status?**', async route => {
      held.resolve();
      await release.promise;
      await route.continue();
    });
    await page.goto('/');
    try {
      await openFile(page, path);
      await held.promise;
      expect((await snapshot(page)).largeRead).toBeTruthy();
      expect((await snapshot(page)).sourceRowCount).toBeLessThan(target);
      await find(page, 'middle-hit');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'true');
      await expect.poll(async () => (await snapshot(page, [target - 1])).records[0].values?.[1]).toBe('middle-hit');
      const state = await snapshot(page, [target - 1]);
      expect(state.records[0].source).toBe(target);
      expect(state.selected).toEqual({ row: target - 1, col: 1 });
      const y = state.headerHeight + (target - 1) * state.rowHeight - state.scrollY;
      expect(y).toBeGreaterThanOrEqual(state.headerHeight);
      expect(y + state.rowHeight).toBeLessThanOrEqual(await page.locator('#grid').evaluate(canvas => canvas.clientHeight));
      await expect(page.locator('body')).toHaveAttribute('data-find-highlight', `${target - 1}:1:0-10`);
      await expect(page.locator('#findSourcePreview')).toBeHidden();
      await page.screenshot({ path: info.outputPath('match-before-progress.png') });
    } finally { release.resolve(); }
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    await expect(page.locator('body')).toHaveAttribute('data-find-highlight', `${target - 1}:1:0-10`);
  });
}

for (const count of [12, 30000]) {
  test(`view and source search preserve coordinates and navigate ${count} CSV rows`, async ({ page, request }, info) => {
    const path = await fixture(info, 'scope.csv', 'id,label,group,note\n' + Array.from({ length: count }, (_, i) =>
      `${i + 1},needle \u4e2d\u6587 ${i + 1},${i % 2 ? 'keep' : 'hide'},${'x'.repeat(400)}\n`).join(''));
    await page.goto('/');
    await openFile(page, path);
    await filterAndSort(page, 'keep', count / 2);
    await find(page, 'needle');
    await expect(page.locator('#findMatchCount')).toHaveText(`1/${(count / 2).toLocaleString('en-US')}`);
    await expect.poll(async () => (await snapshot(page, [0])).records[0].source).toBe(count);
    expect((await snapshot(page)).viewMapped).toBe(true);
    await expect(page.locator('#findSourcePreview')).toBeHidden();
    await page.locator('#findPrevButton').click();
    await expect.poll(async () => (await snapshot(page)).selected.row).toBe(count / 2 - 1);
    await expect.poll(async () => (await snapshot(page, [count / 2 - 1])).records[0].source).toBe(2);
    const accepted = (await snapshot(page)).largeView;
    let starts = 0, searchIdentity;
    page.on('response', async response => {
      if (!response.url().endsWith('/api/search/start') || !response.ok()) return;
      starts++;
      const result = await response.json();
      searchIdentity = Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, result[key]]));
    });
    await find(page, 'needle', 'source');
    await expect(page.locator('#findMatchCount')).toHaveText(`1/${count.toLocaleString('en-US')}`);
    await expect(page.locator('#findSourceCoordinate')).toHaveText('Source row 2, column 2');
    await expect(page.locator('#findSourceValue')).toHaveText('needle \u4e2d\u6587 1');
    await expect(page.locator('#findSourceValue mark')).toHaveText('needle');
    expect((await snapshot(page)).viewMapped).toBe(true);
    expect((await snapshot(page)).sourceRowCount).toBe(count / 2);
    if (accepted) expect((await snapshot(page)).largeView).toEqual(accepted);
    await page.locator('#findPrevButton').click();
    await expect(page.locator('#findMatchCount')).toHaveText(`${count.toLocaleString('en-US')}/${count.toLocaleString('en-US')}`);
    await expect(page.locator('#findSourceValue')).toHaveText(`needle \u4e2d\u6587 ${count}`);
    await page.locator('#findNextButton').click();
    await expect(page.locator('#findSourceValue')).toHaveText('needle \u4e2d\u6587 1');
    if (count === 12) {
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const overflow = await page.locator('#findBar').evaluate(bar => {
          const outer = bar.getBoundingClientRect();
          return [...bar.querySelectorAll('button,select,input,span')].filter(element => {
            const rect = element.getBoundingClientRect();
            return rect.width && (rect.left < outer.left || rect.right > outer.right + 1);
          }).map(element => element.id);
        });
        expect(overflow).toEqual([]);
        await page.screenshot({ path: info.outputPath(`scope-${viewport.width}.png`) });
      }
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark');
      await page.screenshot({ path: info.outputPath('scope-dark-390.png') });
    }
    const heldWindow = deferred(), releaseWindow = deferred();
    const previewRequests = [];
    if (accepted) {
      await page.route('**/api/window?**', async route => {
        const response = await route.fetch();
        heldWindow.resolve();
        await releaseWindow.promise;
        await route.fulfill({ response });
      });
      page.on('request', request => {
        if (request.url().endsWith('/api/cell/page')) previewRequests.push(request.url());
      });
    }
    try {
      await page.locator('#findRevealButton').click();
      if (accepted) {
        await heldWindow.promise;
        expect((await snapshot(page)).loadingWindow).toBe(true);
      }
    } finally {
      releaseWindow.resolve();
    }
    await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(false);
    await expect.poll(async () => (await snapshot(page, [0])).records[0].source).toBe(1);
    await expect(page.locator('#findSourcePreview')).toBeHidden();
    expect(previewRequests).toEqual([]);
    await page.locator('#findNextButton').click();
    await expect.poll(async () => (await snapshot(page)).selected.row).toBe(1);
    await expect.poll(async () => (await snapshot(page, [1])).records[0].values[1]).toBe('needle \u4e2d\u6587 2');
    if (accepted) {
      expect(starts).toBe(1);
      const result = await request.post('/api/search/status', { data: searchIdentity });
      expect(result.ok()).toBe(true);
      expect((await result.json()).matches).toBe(count);
    }
    await find(page, 'not present', 'source');
    await expect(page.locator('#findMatchCount')).toHaveText('0/0');
    await expect(page.locator('#findSourcePreview')).toBeHidden();
  });
}

test('XLSX whole-sheet search reveals a filtered-out source row without restarting the job', async ({ page }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('scope.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  await page.goto('/');
  await clickControl(page, '#settingsTabButton');
  await page.locator('#localeSelect').selectOption('zh-cn');
  await clickControl(page, '#gridTabButton');
  await openFile(page, path);
  await filterAndSort(page, 'where c1 >= 290', 11);
  await expect(page.locator('#findScopeSelect option[value="source"]')).toHaveText('\u6574\u5f20\u5de5\u4f5c\u8868');
  await find(page, '/^(3|300)$/');
  await expect(page.locator('#findMatchCount')).toHaveText('1/1');
  await find(page, '/^(3|300)$/', 'source');
  await expect(page.locator('#findSourceValue')).toHaveText('3');
  await expect(page.locator('#findSourceCoordinate')).toHaveText('\u6e90\u884c 4\uff0c\u5217 1');
  expect((await snapshot(page)).sourceRowCount).toBe(11);
  await page.screenshot({ path: info.outputPath('scope-xlsx-zh.png') });
  await page.locator('#findRevealButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(2);
  await expect.poll(async () => (await snapshot(page, [2])).records[0].values[0]).toBe('3');
  await page.getByRole('tab', { name: 'Other', exact: true }).click();
  await expect(page.locator('#findMatchCount')).toHaveText('0/0');
  await expect(page.locator('#findSourcePreview')).toBeHidden();
});

test('late source previews cannot overwrite a new query or tab', async ({ page }, info) => {
  const path = await fixture(info, 'late.csv', 'id,label,group,note\n' + Array.from({ length: 30000 }, (_, i) =>
    `${i + 1},needle,${i % 2 ? 'keep' : 'hide'},${'x'.repeat(400)}\n`).join(''));
  const other = await fixture(info, 'other.csv', 'id,name\n1,other\n');
  await page.goto('/');
  await openFile(page, path);
  await filterAndSort(page, 'keep', 15000);
  const held = deferred(), release = deferred();
  await page.route('**/api/cell/page', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await find(page, 'needle', 'source');
  await held.promise;
  const next = await openFile(page, other);
  release.resolve();
  await expect(page.locator('#findSourcePreview')).toBeHidden();
  expect((await snapshot(page)).documentId).toBe(next.documentId);
  await find(page, 'other');
  await expect(page.locator('#findMatchCount')).toHaveText('1/1');
  await expect(page.locator('#findSourcePreview')).toBeHidden();
});

test('late long-match previews preserve a manually selected row and viewport', async ({ page }, info) => {
  const count = 30000;
  const path = await fixture(info, 'late-long.csv', 'id,note\n' + Array.from({ length: count }, (_, index) =>
    `${index + 1},${'x'.repeat(index === count - 1 ? 12000 : 400)}${index === count - 1 ? 'needle' : ''}\n`).join(''));
  await page.goto('/');
  const opened = await openFile(page, path);
  const held = deferred(), release = deferred(), delivered = deferred();
  await page.route('**/api/cell/page', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  });
  try {
    await find(page, 'needle');
    await held.promise;
    const before = await snapshot(page);
    await page.locator('#grid').click({ position: { x: before.rowNumberWidth + 20, y: before.headerHeight + before.rowHeight / 2 } });
    const chosen = await snapshot(page);
    expect(chosen.selected.row).toBeLessThan(count - 1);
    release.resolve();
    await delivered.promise;
    await expect(page.locator('#findSourceValue mark')).toHaveText('needle');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await snapshot(page);
    expect(after.selected).toEqual(chosen.selected);
    expect(after.scrollY).toBe(chosen.scrollY);
  } finally {
    release.resolve();
    const tab = page.locator(`.file-tab-row[data-document-id="${opened.documentId}"]`);
    await tab.locator('.file-tab-close').click();
    await expect(tab).toHaveCount(0);
  }
});

test('small current-view replace stays mapped and leaves hidden matches unchanged', async ({ page, request }, info) => {
  const path = await fixture(info, 'replace-scope.csv', 'id,label,group\n1,needle,hide\n2,needle,keep\n3,needle,keep\n');
  await page.goto('/');
  const opened = await openFile(page, path);
  await filterAndSort(page, 'keep', 2);
  await find(page, 'needle');
  await page.locator('#replaceToggleButton').click();
  await page.locator('#replaceInput').fill('shown');
  await page.locator('#replacePreviewButton').click();
  await expect(page.locator('body')).toHaveAttribute('data-replace-preview-count', '2');
  await page.locator('#replaceAllButton').click();
  await expect.poll(async () => (await snapshot(page, [0, 1])).records.map(row => row.values?.[1])).toEqual(['shown', 'shown']);
  expect((await snapshot(page)).viewMapped).toBe(true);
  expect((await snapshot(page)).selected.row).toBe(0);
  const hidden = await request.post('/api/find', { data: { documentId: opened.documentId, query: 'needle', scope: 'source' } });
  expect((await hidden.json()).matches.map(match => match.row)).toEqual([1]);
  await find(page, 'needle', 'source');
  await expect(page.locator('#findSourceValue')).toHaveText('needle');
  await page.locator('#replaceToggleButton').click();
  const invalidWindows = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/window' && !/^\d+$/.test(url.searchParams.get('start'))) invalidWindows.push(url.href);
  });
  await page.locator('#replacePreviewButton').click();
  await expect(page.locator('#status')).toContainText('first source row 2, column 2');
  expect((await snapshot(page)).sourceRowCount).toBe(2);
  expect(invalidWindows).toEqual([]);
  const saveCombined = page.locator('.active-sort-chip [data-command="view.saveCombined"]');
  await expect(saveCombined).toBeEnabled();
  await find(page, '3');
  await page.locator('#replaceToggleButton').click();
  await page.locator('#replaceInput').fill('4');
  await page.locator('#replaceAllButton').click();
  await expect(saveCombined).toBeDisabled();
  await expect.poll(async () => (await snapshot(page, [0])).records[0].values?.[0]).toBe('4');
});

test('bounded source preview preserves Unicode and treats cell markup as text', async ({ page }, info) => {
  const value = 'x'.repeat(500) + '\ud83d\ude00\u4e2d\u6587<script>needle</script>' + 'z'.repeat(500);
  const path = await fixture(info, 'unicode.csv', `id,label,group\n1,${value},hide\n2,other,keep\n`);
  await page.goto('/');
  await openFile(page, path);
  await filterAndSort(page, 'keep', 1);
  await find(page, '\u4e2d\u6587', 'source');
  await expect(page.locator('#findSourceValue mark')).toHaveText('\u4e2d\u6587');
  const snippet = await page.locator('#findSourceValue').textContent();
  expect(snippet.length).toBeLessThanOrEqual(247);
  expect(snippet).toContain('\ud83d\ude00\u4e2d\u6587<script>needle</script>');
  expect(await page.locator('#findSourceValue script').count()).toBe(0);
});

for (const encoding of ['utf-8', 'utf-16le']) {
test(`large ${encoding} source preview pages only the matched cell`, async ({ page }, info) => {
  const count = 30000, sourceRow = count - 1;
  const value = 'x'.repeat(180000) + '\u4e2d\ud83d\ude00\u6587<script>needle</script>' + 'z'.repeat(180000);
  const csv = 'id,label,group,note\n' + Array.from({ length: count }, (_, index) => {
    const row = index + 1;
    return `${row},${row === sourceRow ? value : 'ordinary'},${row % 2 ? 'hide' : 'keep'},${'p'.repeat(row === sourceRow ? 360000 : 400)}\n`;
  }).join('');
  const bytes = encoding === 'utf-8' ? Buffer.from(csv) : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]);
  const path = await fixture(info, 'cell-page.csv', bytes);
  await page.goto('/');
  await openFile(page, path);
  await filterAndSort(page, 'keep', count / 2);
  const view = (await snapshot(page)).largeView;
  const cellResponse = page.waitForResponse(response => response.url().endsWith('/api/cell/page'));
  const rowRequests = [];
  const capture = request => { if (request.url().includes('/api/window?')) rowRequests.push(request.url()); };
  page.on('request', capture);
  await find(page, 'needle', 'source');
  const response = await cellResponse;
  expect(response.ok()).toBe(true);
  const payload = await response.json();
  expect(payload.row).toBe(sourceRow);
  expect(payload.column).toBe(1);
  expect(payload.offset).toBeGreaterThan(170000);
  expect(payload.nextOffset - payload.offset).toBe(payload.value.length);
  expect(payload.value.length).toBeLessThanOrEqual(512);
  expect(payload.more).toBe(true);
  expect(payload.rows).toBeUndefined();
  expect((await response.body()).byteLength).toBeLessThan(32 << 10);
  await expect(page.locator('#findSourceValue mark')).toHaveText('needle');
  const snippet = await page.locator('#findSourceValue').textContent();
  expect(snippet.length).toBeLessThanOrEqual(247);
  expect(snippet).toContain('\u4e2d\ud83d\ude00\u6587<script>needle</script>');
  expect(snippet.startsWith('...')).toBe(true);
  expect(snippet.endsWith('...')).toBe(true);
  expect(await page.locator('#findSourceValue script').count()).toBe(0);
  expect((await snapshot(page)).largeView).toEqual(view);
  page.off('request', capture);
  expect(rowRequests.some(url => new URL(url).searchParams.get('start') === String(sourceRow) && new URL(url).searchParams.get('count') === '1')).toBe(false);
  await page.emulateMedia({ colorScheme: encoding === 'utf-8' ? 'light' : 'dark' });
  await page.setViewportSize({ width: encoding === 'utf-8' ? 1440 : 390, height: 900 });
  await expect(page.locator('body')).toHaveAttribute('data-theme', encoding === 'utf-8' ? 'light' : 'dark');
  const overflow = await page.locator('#findBar').evaluate(bar => {
    const outer = bar.getBoundingClientRect();
    return [...bar.querySelectorAll('button,select,input,span')].filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.width && (rect.left < outer.left || rect.right > outer.right + 1);
    }).map(element => element.id);
  });
  expect(overflow).toEqual([]);
  expect(await populatedPixels(page)).toBeGreaterThan(10);
  await page.screenshot({ path: info.outputPath('bounded-cell-preview.png') });
  const revealedFragment = page.waitForResponse(response => response.url().endsWith('/api/cell/page'));
  await page.locator('#findRevealButton').click();
  await expect.poll(async () => (await snapshot(page)).viewMapped).toBe(false);
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(sourceRow - 1);
  await expect.poll(async () => (await snapshot(page, [sourceRow - 1])).records[0].source).toBe(sourceRow);
  expect((await revealedFragment).ok()).toBe(true);
  await expect(page.locator('#findSourceValue mark')).toHaveText('needle');
  await expect(page.locator('#findRevealButton')).toBeHidden();
});
}

test('late small-file search cannot select a row or publish cancellation on another tab', async ({ page }, info) => {
  const path = await fixture(info, 'old.csv', 'id,name\n1,old\n2,old\n');
  const other = await fixture(info, 'new.csv', 'id,name\n1,new\n');
  await page.goto('/');
  await openFile(page, path);
  const held = deferred(), release = deferred(), delivered = deferred();
  await page.route('**/api/find', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  });
  await find(page, 'old');
  await held.promise;
  const opened = await openFile(page, other);
  const newStatus = await page.locator('#status').textContent();
  release.resolve();
  await delivered.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await snapshot(page)).documentId).toBe(opened.documentId);
  await expect(page.locator('#findMatchCount')).toHaveText('0/0');
  await expect(page.locator('#status')).toHaveText(newStatus);
});

test('source invalidation clears a successful but delayed match preview', async ({ page, request }, info) => {
  const path = await fixture(info, 'stale-preview.csv', 'id,label,group,note\n' + Array.from({ length: 30000 }, (_, i) =>
    `${i + 1},needle,${i % 2 ? 'keep' : 'hide'},${'x'.repeat(400)}\n`).join(''));
  await page.goto('/');
  const opened = await openFile(page, path);
  await filterAndSort(page, 'keep', 15000);
  const held = deferred(), release = deferred(), delivered = deferred();
  await page.route('**/api/cell/page', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  });
  await find(page, 'needle', 'source');
  await held.promise;
  await writeFile(path, 'id,label,group,note\n1,changed,keep,changed\n');
  await request.get(`/api/index-status?id=${opened.documentId}`);
  await expect(page.locator('body')).toHaveAttribute('data-large-read-state', 'stale');
  await expect(page.locator('#findSourcePreview')).toBeHidden();
  release.resolve();
  await delivered.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator('#findSourcePreview')).toBeHidden();
  await expect(page.locator('#findMatchCount')).toHaveText('0/0');
  expect((await snapshot(page)).sourceRowCount).toBe(0);
});
