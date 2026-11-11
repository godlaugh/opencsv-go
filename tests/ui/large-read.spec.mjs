import { test, expect, fixture, openFile, cell, editCell, command, snapshot, populatedPixels, alphaDir, binary, clickControl } from './helpers.mjs';
import { writeFile } from 'node:fs/promises';
import { existsSync, statSync, statfsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const rowCount = 100000;
const note = 'large-read-value-' + 'x'.repeat(100);
const largeData = (value = note) => 'id,note\n' + Array.from({ length: rowCount }, (_, i) => `${i + 1},${value}\n`).join('');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tab = (page, id) => page.locator(`.file-tab-row[data-document-id="${id}"]`);

for (const locale of ['en', 'zh-cn']) {
  test(`large-read populated grid, controls, bounded copy and layout (${locale})`, async ({ page }, info) => {
    const path = await fixture(info, 'large.csv', largeData());
    await page.goto('/');
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption(locale);
    await clickControl(page, '#gridTabButton');
    const opened = await openFile(page, path);
    expect(opened.largeRead.mode).toBe('large-read');
    expect(JSON.stringify(opened)).not.toContain('"offsets"');
    await expect(page.locator('#largeReadBar')).toBeVisible();
    await expect(page.locator('#largeReadMode')).toHaveText(locale === 'en' ? 'Large file · Read only' : '\u5927\u6587\u4ef6 · \u53ea\u8bfb');
    for (const id of ['readOnlyButton', 'saveButton', 'saveAsButton', 'filterButton', 'sortButton', 'findButton', 'sqlTabButton', 'profileTabButton', 'diffButton', 'exportButton']) {
      await expect(page.locator(`#${id}`)).toBeDisabled();
    }
    expect((await snapshot(page, [0])).records[0].values).toEqual(['1', note]);
    await cell(page, 0, 0);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    // Exercise the actual copy-event formatter using an in-memory payload only.
    // This is deliberately not system clipboard acceptance.
    expect(await page.evaluate(() => {
      const data = new DataTransfer();
      window.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true }));
      return data.getData('text/plain');
    })).toBe('1');
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    expect((await snapshot(page)).sourceRowCount).toBe(rowCount);
    await page.locator('#largeReadRowInput').fill('99999');
    await page.locator('#largeReadRowInput').press('Enter');
    await expect.poll(async () => (await snapshot(page, [99998])).records[0].values).toEqual(['99999', note]);
    expect((await snapshot(page, [99998])).records[0].source).toBe(99999);
    await page.locator('#largeReadRowInput').fill('100001');
    await page.locator('#largeReadRowInput').press('Enter');
    await expect(page.locator('#largeReadMessage')).toBeVisible();
    expect((await snapshot(page)).selected.row).toBe(99998);
    await page.locator('#grid').click({ position: { x: 10, y: 10 } });
    expect((await snapshot(page)).selection).toBe('0:0-99999:1');
    expect(await page.evaluate(() => {
      const data = new DataTransfer();
      window.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true }));
      return data.getData('text/plain');
    })).toBe('');
    await expect(page.locator('#largeReadMessage')).toContainText('4,096');
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const overflow = await page.locator('#largeReadBar').evaluate(bar => {
        const bounds = bar.getBoundingClientRect();
        return [...bar.querySelectorAll('button,input,strong,progress,label')].filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width && (rect.left < bounds.left || rect.right > bounds.right + 1);
        }).map(element => element.id);
      });
      expect(overflow).toEqual([]);
      expect((await page.locator('#grid').boundingBox()).height).toBeGreaterThan(120);
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath(`large-${locale}-${viewport.width}.png`) });
    }
  });
}

test('large-read bounded copy fetches missing rows and discards late results without the system clipboard', async ({ page }, info) => {
  const path = await fixture(info, 'copy-large.csv', largeData());
  const smallPath = await fixture(info, 'copy-small.csv', 'id,note\n1,small\n');
  await page.addInitScript(() => {
    globalThis.copyWrites = [];
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { copyWrites.push(text); },
      write: async items => { copyWrites.push(await (await items[0].getType('text/plain')).text()); },
    } });
  });
  await page.goto('/');
  await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 1);
  await command(page, 'edit.copyRowWithHeaders');
  await expect.poll(() => page.evaluate(() => copyWrites)).toEqual([`id\tnote\n1\t${note}`]);

  await cell(page, 0, 0);
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaX: 0, deltaY: 2000 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(2000 * rowHeight);
  await cell(page, 2000, 1, { modifiers: ['Shift'] });
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  const copyWindows = [];
  page.on('request', request => {
    if (request.url().includes('/api/window?')) copyWindows.push(new URL(request.url()));
  });
  await clickControl(page, '#copyFormatButton');
  const expected = Array.from({ length: 2001 }, (_, i) => `${i + 1}\t${note}`).join('\n');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe(expected);
  expect(copyWindows.length).toBeGreaterThan(5);
  expect(copyWindows.every(url => Number(url.searchParams.get('count')) <= 160 && url.searchParams.get('generation') === '1')).toBe(true);
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);

  const held = deferred();
  const release = deferred();
  let holdOnce = true;
  await page.route('**/api/window?*', async route => {
    if (!holdOnce) return route.continue();
    holdOnce = false;
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await clickControl(page, '#copyFormatButton');
  await held.promise;
  const small = await openFile(page, smallPath);
  release.resolve();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
  expect((await snapshot(page)).largeReadCopying).toBe(false);
  expect(await page.evaluate(() => copyWrites.length)).toBe(2);
});

test('large-read stale source clears rows, retry changes generation and restores new values', async ({ page }, info) => {
  const path = await fixture(info, 'changing.csv', largeData());
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await writeFile(path, largeData('changed-' + 'y'.repeat(110)));
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
  const stale = await snapshot(page, [0]);
  expect(stale.cacheRows).toBe(0);
  expect(stale.sourceRowCount).toBe(0);
  expect(stale.records[0].values).toBeUndefined();
  await page.locator('#retryIndexButton').click();
  await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(opened.largeRead.generation + 1);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'changed-' + 'y'.repeat(110)]);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
  expect((await snapshot(page)).largeReadPolling).toBe(false);
  await expect(page.locator('#largeReadBar')).toBeHidden();
});

test('source invalidation discards a successful but delayed old window', async ({ page }, info) => {
  const path = await fixture(info, 'late-window.csv', largeData());
  const held = deferred();
  const release = deferred();
  const finished = deferred();
  await page.goto('/');
  await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await page.route('**/api/window?*', async route => {
    const start = Number(new URL(route.request().url()).searchParams.get('start'));
    if (start < 90000) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    finished.resolve();
  });
  await page.locator('#largeReadRowInput').fill('99999');
  await page.locator('#largeReadRowInput').press('Enter');
  await held.promise;
  await writeFile(path, largeData('new-source-' + 'z'.repeat(110)));
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
  release.resolve();
  await finished.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const stale = await snapshot(page, [99998]);
  expect(stale.largeRead.state).toBe('stale');
  expect(stale.largeReadPolling).toBe(false);
  expect(stale.loadingWindow).toBe(false);
  expect(stale.cacheRows).toBe(0);
  expect(stale.sourceRowCount).toBe(0);
  expect(stale.records[0].values).toBeUndefined();
});

test('late large open cannot replace a newer small tab and closes its session', async ({ page, request }, info) => {
  const largePath = await fixture(info, 'late-large.csv', largeData());
  const smallPath = await fixture(info, 'small.csv', 'id,note\n1,small\n');
  const held = deferred();
  const release = deferred();
  let abandoned;
  await page.route('**/api/open', async route => {
    if (route.request().postDataJSON().path !== largePath) return route.continue();
    const response = await route.fetch();
    abandoned = await response.json();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.goto('/');
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#pathInput').fill(largePath);
  await page.locator('#pathInput').press('Enter');
  await held.promise;
  const small = await openFile(page, smallPath);
  release.resolve();
  await expect.poll(async () => (await request.get(`/api/session?id=${abandoned.documentId}`)).status()).toBe(400);
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  expect((await snapshot(page)).readOnly).toBe(false);
  await editCell(page, 0, 1, 'still editable');
});

test('late large session and progress cannot take over another tab', async ({ page }, info) => {
  const largePath = await fixture(info, 'tab-large.csv', largeData());
  const smallPath = await fixture(info, 'tab-small.csv', 'id,note\n1,small\n');
  const statusHeld = deferred();
  const statusRelease = deferred();
  let holdStatus = true;
  await page.route('**/api/index-status?*', async route => {
    if (!holdStatus) return route.continue();
    holdStatus = false;
    const response = await route.fetch();
    statusHeld.resolve();
    await statusRelease.promise;
    await route.fulfill({ response });
  });
  await page.goto('/');
  const large = await openFile(page, largePath);
  await statusHeld.promise;
  const small = await openFile(page, smallPath);
  statusRelease.resolve();
  expect((await snapshot(page)).largeRead).toBeNull();
  const sessionHeld = deferred();
  const sessionRelease = deferred();
  await page.route(`**/api/session?id=${large.documentId}`, async route => {
    const response = await route.fetch();
    sessionHeld.resolve();
    await sessionRelease.promise;
    await route.fulfill({ response });
  });
  await tab(page, large.documentId).locator('.file-button').click();
  await sessionHeld.promise;
  await tab(page, small.documentId).locator('.file-button').click();
  sessionRelease.resolve();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(small.documentId);
  expect((await snapshot(page)).readOnly).toBe(false);
  await expect(page.locator('#largeReadBar')).toBeHidden();
  await editCell(page, 0, 1, 'small remains active');
  await tab(page, large.documentId).locator('.file-tab-close').click();
  expect((await snapshot(page)).largeReadPolling).toBe(false);
});

test('closing a pending tab switch resumes monitoring the active large tab', async ({ page, request }, info) => {
  const largePath = await fixture(info, 'active-large.csv', largeData());
  const smallPath = await fixture(info, 'pending-small.csv', 'id,note\n1,small\n');
  await page.goto('/');
  const small = await openFile(page, smallPath);
  const large = await openFile(page, largePath);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  const held = deferred();
  const release = deferred();
  const finished = deferred();
  await page.route(`**/api/session?id=${small.documentId}`, async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    finished.resolve();
  });
  await tab(page, small.documentId).locator('.file-button').click();
  await held.promise;
  await tab(page, small.documentId).locator('.file-tab-close').click();
  await expect(tab(page, small.documentId)).toHaveCount(0);
  expect((await request.get(`/api/session?id=${small.documentId}`)).status()).toBe(400);
  release.resolve();
  await finished.promise;
  await expect.poll(async () => (await snapshot(page)).largeReadPolling).toBe(true);
  expect((await snapshot(page)).documentId).toBe(large.documentId);
  await writeFile(largePath, largeData('changed-' + 'y'.repeat(110)));
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('stale');
});

test('natural 1 GB open, cancel and close leave no tab pollers or source descriptors across five cycles', async ({ page, request, server }, info) => {
  const path = join(alphaDir, '1gb.csv');
  if (!existsSync(path)) {
    const disk = statfsSync(alphaDir);
    expect(disk.bavail * disk.bsize, 'fixture generation requires 3 GiB free').toBeGreaterThan(3 * 1024 ** 3);
    execFileSync(binary, ['generate', '-rows', '5000000', '-cols', '16', path]);
  }
  const size = statSync(path).size;
  expect(size).toBeGreaterThan(1_000_000_000);
  expect(size).toBeLessThan(1_250_000_000);
  await page.goto('/');
  for (let cycle = 0; cycle < 5; cycle++) {
    const opened = await openFile(page, path);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await cell(page, 0, 0);
    await expect.poll(async () => (await snapshot(page)).largeRead.processedBytes).toBeGreaterThan(1 << 20);
    await expect(page.locator('#cancelIndexButton')).toBeEnabled();
    await page.locator('#cancelIndexButton').click();
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('cancelled');
    const cancelled = await snapshot(page, [0]);
    expect(cancelled.largeRead.totalRowsFinal).toBe(false);
    expect(cancelled.records[0].values).toHaveLength(16);
    expect(cancelled.cacheRows).toBeLessThanOrEqual(4096);
    const descriptors = execFileSync('/usr/sbin/lsof', ['-Fn', '-p', String(server.pid)], { encoding: 'utf8' });
    expect(descriptors.split('\n')).not.toContain(`n${path}`);
    await tab(page, opened.documentId).locator('.file-tab-close').click();
    await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
    const closed = await snapshot(page);
    expect(closed.largeReadPolling).toBe(false);
    expect(closed.largeReadBusy).toBe(false);
    expect(closed.largeReadCopying).toBe(false);
    expect((await request.get(`/api/index-status?id=${opened.documentId}`)).status()).toBe(400);
  }
});
