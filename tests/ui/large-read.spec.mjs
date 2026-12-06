import { test, expect, fixture, openFile, cell, editCell, command, snapshot, populatedPixels, alphaDir, binary, clickControl } from './helpers.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync, statSync, statfsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const rowCount = 100000;
const note = 'large-read-value-' + 'x'.repeat(100);
const largeData = (value = note) => 'id,note\n' + Array.from({ length: rowCount }, (_, i) => `${i + 1},${value}\n`).join('');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tab = (page, id) => page.locator(`.file-tab-row[data-document-id="${id}"]`);

async function memoryClipboard(page) {
  await page.addInitScript(() => {
    globalThis.copyWrites = [];
    globalThis.copyAttempts = 0;
    globalThis.copyRejections = 0;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      write: async items => {
        copyAttempts++;
        try {
          const values = await Promise.all(items[0].types.map(async type => [type, await (await items[0].getType(type)).text()]));
          copyWrites.push(Object.fromEntries(values));
        } catch (error) {
          copyRejections++;
          throw error;
        }
      },
    } });
  });
}

async function nativeCopy(page) {
  return page.evaluate(() => {
    const data = new DataTransfer();
    const event = new ClipboardEvent('copy', { clipboardData: data, cancelable: true });
    window.dispatchEvent(event);
    return { prevented: event.defaultPrevented, synchronous: data.getData('text/plain'), attempts: globalThis.copyAttempts };
  });
}

test('delayed programmatic scrollbar events cannot overwrite a new large-row jump', async ({ page, request }, info) => {
  await page.goto('/');
  const opened = await openFile(page, await fixture(info, 'scroll-echo.csv', largeData()));
  try {
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    const previous = await page.evaluate(() => {
      const state = __alphaRead(), canvas = document.querySelector('#grid');
      const bar = document.querySelector('#gridVerticalScroll');
      const horizontal = !document.querySelector('#gridHorizontalScroll').hidden;
      const visibleRows = Math.floor((canvas.clientHeight - state.headerHeight - (horizontal ? 12 : 0)) / state.rowHeight);
      const maximum = (state.totalRows - visibleRows) * state.rowHeight;
      const nativeMaximum = bar.scrollHeight - bar.clientHeight;
      for (let row = 1000; row < 10000; row++) {
        const y = (row - 2) * state.rowHeight, offset = y / maximum * nativeMaximum;
        if (Math.abs(Math.round(offset) / nativeMaximum * maximum - y) > 1.05) return row;
      }
      throw new Error('fixture does not exercise scrollbar quantization');
    });
    await page.locator('#largeReadRowInput').fill(String(previous + 1));
    await page.evaluate(() => {
      document.querySelector('#grid').addEventListener('focus', () => {
        const input = document.querySelector('#largeReadRowInput');
        input.value = '90001';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const before = __alphaRead();
        // Replay the queued old native event before the second window returns.
        document.querySelector('#gridVerticalScroll').dispatchEvent(new Event('scroll'));
        const after = __alphaRead();
        globalThis.__scrollEcho = { before: before.scrollY, after: after.scrollY,
          loading: before.loadingWindow, row: after.selected.row };
      }, { once: true });
    });
    await page.locator('#largeReadRowInput').press('Enter');
    await expect.poll(() => page.evaluate(() => globalThis.__scrollEcho)).toBeTruthy();
    const echo = await page.evaluate(() => __scrollEcho);
    expect(echo.loading).toBe(true);
    expect(echo.row).toBe(90000);
    expect(echo.after).toBe(echo.before);
    await expect.poll(async () => (await snapshot(page, [90000])).records[0].values).toEqual(['90001', note]);
    await expect(page.locator('#grid')).toBeFocused();
  } finally {
    await tab(page, opened.documentId).locator('.file-tab-close').click();
    await expect(tab(page, opened.documentId)).toHaveCount(0);
    expect((await request.get(`/api/session?id=${opened.documentId}`)).status()).toBe(400);
  }
});

for (const locale of ['en', 'zh-cn']) {
  test(`large-read populated grid, controls, bounded copy and layout (${locale})`, async ({ page }, info) => {
    const path = await fixture(info, 'large.csv', largeData());
    await memoryClipboard(page);
    await page.goto('/');
    await clickControl(page, '#settingsTabButton');
    await page.locator('#localeSelect').selectOption(locale);
    await clickControl(page, '#gridTabButton');
    const opened = await openFile(page, path);
    expect(opened.largeRead.mode).toBe('large-read');
    expect(JSON.stringify(opened)).not.toContain('"offsets"');
    await expect(page.locator('#largeReadBar')).toBeVisible();
    await expect(page.locator('#largeReadMode')).toHaveText(locale === 'en' ? 'Large file · Read only' : '\u5927\u6587\u4ef6 · \u53ea\u8bfb');
    for (const id of ['readOnlyButton', 'saveButton', 'saveAsButton', 'sqlTabButton', 'profileTabButton', 'diffButton', 'exportButton']) {
      await expect(page.locator(`#${id}`)).toBeDisabled();
    }
    await expect(page.locator('#findButton')).toBeEnabled();
    await expect(page.locator('#filterButton')).toBeEnabled();
    await expect(page.locator('#sortButton')).toBeEnabled();
    expect((await snapshot(page, [0])).records[0].values).toEqual(['1', note]);
    await cell(page, 0, 0);
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    // Exercise the actual copy event with promise-backed, in-memory writes only.
    // This is deliberately not system clipboard acceptance.
    expect(await nativeCopy(page)).toEqual({ prevented: true, synchronous: '', attempts: 1 });
    await expect.poll(() => page.evaluate(() => copyWrites[0]?.['text/plain'])).toBe('1');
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
    expect(await nativeCopy(page)).toEqual({ prevented: true, synchronous: '', attempts: 1 });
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

test('native large copy starts in the gesture, reads uncached pages and rejects superseded writes', async ({ page }, info) => {
  const path = await fixture(info, 'native-copy.csv', largeData());
  await memoryClipboard(page);
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 0);
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaY: 2000 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(2000 * rowHeight);
  await cell(page, 2000, 1, { modifiers: ['Shift'] });
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  expect(await nativeCopy(page)).toEqual({ prevented: true, synchronous: '', attempts: 1 });
  await expect.poll(() => page.evaluate(() => copyWrites[0]?.['text/plain'])).toBe(
    Array.from({ length: 2001 }, (_, i) => `${i + 1}\t${note}`).join('\n'));
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();

  await cell(page, 2000, 1);
  const held = deferred(), release = deferred();
  let holdOnce = true;
  await page.route('**/api/copy/window', async route => {
    if (!holdOnce) return route.continue();
    holdOnce = false;
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  expect((await nativeCopy(page)).attempts).toBe(2);
  await held.promise;
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);
  // Same-selection supersession must reject the old promise, not just compare coordinates.
  expect((await nativeCopy(page)).attempts).toBe(3);
  await expect.poll(() => page.evaluate(() => copyWrites.length)).toBe(2);
  release.resolve();
  await expect.poll(() => page.evaluate(() => copyRejections)).toBe(1);
  expect(await page.evaluate(() => copyWrites[1]['text/plain'])).toBe(note);
  expect(await page.evaluate(() => copyWrites[1]['text/html'])).toContain(note);
  expect((await snapshot(page)).largeReadCopying).toBe(false);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('native large copy preserves the clipboard on changed selection, excess bytes and permission failure', async ({ page }, info) => {
  const value = 'prefix-\u4e2d\u{1f680}-"quoted"-' + 'x'.repeat(12000) + '-tail';
  const path = await fixture(info, 'native-long-copy.csv', 'id,note\n' +
    Array.from({ length: 1000 }, (_, i) => `${i + 1},"${value.replaceAll('"', '""')}"\n`).join(''));
  await memoryClipboard(page);
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 1);
  expect((await nativeCopy(page)).attempts).toBe(1);
  await expect.poll(() => page.evaluate(() => copyWrites[0]?.['text/plain'])).toBe(value);
  const held = deferred(), release = deferred();
  await page.route('**/api/copy/window', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await nativeCopy(page);
  await held.promise;
  await cell(page, 0, 0);
  release.resolve();
  await expect.poll(() => page.evaluate(() => copyRejections)).toBe(1);
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);
  await page.unroute('**/api/copy/window');

  await cell(page, 0, 1);
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaY: 100 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(100 * rowHeight);
  await cell(page, 100, 1, { modifiers: ['Shift'] });
  await nativeCopy(page);
  await expect(page.locator('#largeReadMessage')).toContainText('1 MiB');
  await expect.poll(() => page.evaluate(() => copyRejections)).toBe(2);
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);

  await cell(page, 100, 0);
  await page.evaluate(() => {
    navigator.clipboard.write = async () => { throw new DOMException('Denied for test', 'NotAllowedError'); };
  });
  await nativeCopy(page);
  await expect(page.locator('#status')).toContainText('Denied for test');
  await expect.poll(async () => (await snapshot(page)).largeReadCopying).toBe(false);
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
});

test('native copy retains synchronous small-file behavior and full-value plain-text fallback', async ({ page }, info) => {
  const smallPath = await fixture(info, 'small-native.csv', 'id,note\n1,small\n');
  const largePath = await fixture(info, 'fallback-native.csv', largeData());
  await memoryClipboard(page);
  await page.goto('/');
  const small = await openFile(page, smallPath);
  await cell(page, 0, 1);
  expect(await nativeCopy(page)).toEqual({ prevented: true, synchronous: 'small', attempts: 0 });
  expect(await page.locator('#commandInput').evaluate(input => {
    const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  })).toBe(false);
  const large = await openFile(page, largePath);
  await cell(page, 0, 1);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
    writeText: async text => { copyWrites.push({ 'text/plain': text }); },
  } }));
  expect((await nativeCopy(page)).synchronous).toBe('');
  await expect.poll(() => page.evaluate(() => copyWrites)).toEqual([{ 'text/plain': note }]);
  await page.evaluate(() => {
    globalThis.fallbackCalls = [];
    document.execCommand = name => { fallbackCalls.push(name); return true; };
    navigator.clipboard.writeText = () => new Promise((resolve, reject) => { globalThis.rejectLegacyWrite = reject; });
  });
  await nativeCopy(page);
  await expect.poll(() => page.evaluate(() => typeof rejectLegacyWrite)).toBe('function');
  await tab(page, large.documentId).locator('.file-tab-close').click();
  await page.evaluate(async () => {
    rejectLegacyWrite(new DOMException('Delayed permission failure', 'NotAllowedError'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(await page.evaluate(() => fallbackCalls)).toEqual([]);
  expect(await page.evaluate(() => copyWrites.length)).toBe(1);
  await tab(page, small.documentId).locator('.file-tab-close').click();
});

test('large copy rejects format-expanded payloads and pending native writes after close', async ({ page }, info) => {
  const value = '"'.repeat(12000);
  const path = await fixture(info, 'escaped-copy.csv', 'id,note\n' +
    Array.from({ length: 1000 }, (_, i) => `${i + 1},"${value.replaceAll('"', '""')}"\n`).join(''));
  await memoryClipboard(page);
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 1);
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaY: 60 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(60 * rowHeight);
  await cell(page, 60, 1, { modifiers: ['Shift'] });
  await command(page, 'edit.copyCsv');
  await expect(page.locator('#largeReadMessage')).toContainText('1 MiB');
  await expect.poll(() => page.evaluate(() => copyRejections)).toBe(1);
  expect(await page.evaluate(() => copyWrites.length)).toBe(0);
  await cell(page, 60, 0);
  const held = deferred(), release = deferred();
  await page.route('**/api/copy/window', async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await nativeCopy(page);
  await held.promise;
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  release.resolve();
  await expect.poll(() => page.evaluate(() => copyRejections)).toBe(2);
  expect(await page.evaluate(() => copyWrites.length)).toBe(0);
  expect((await snapshot(page)).largeReadCopying).toBe(false);
});

test('background search cancellation consumes its acknowledgement', async ({ page, request }, info) => {
  await page.goto('/');
  const opened = await openFile(page, await fixture(info, 'cancel-ack.csv', largeData()));
  try {
    await page.unrouteAll({ behavior: 'wait' });
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('large-read-value');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    const job = (await snapshot(page)).largeFind.identity;
    const response = page.waitForResponse(reply => reply.url().endsWith('/api/search/cancel') &&
      reply.request().postDataJSON().jobId === job.jobId);
    await page.locator('#commandInput').fill('no matching value');
    await page.locator('#commandInput').press('Enter');
    const cancelled = await response;
    expect(cancelled.ok()).toBe(true);
    let finished = false;
    cancelled.finished().then(() => { finished = true; }).catch(() => {});
    await expect.poll(() => finished).toBe(true);
    expect((await cancelled.body()).length).toBeLessThanOrEqual(16 * 1024);
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '0');
  } finally {
    await tab(page, opened.documentId).locator('.file-tab-close').click();
    await expect(tab(page, opened.documentId)).toHaveCount(0);
    expect((await request.get(`/api/session?id=${opened.documentId}`)).status()).toBe(400);
  }
});

for (const superseded of [false, true]) test(`worksheet switch joins an existing search cancellation before changing generation${superseded ? ' when superseded' : ''}`, async ({ page, request }, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const path = info.outputPath('search-cancel-order.xlsx');
  execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', path], {
    env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
  await page.addInitScript(() => {
    const native = window.fetch.bind(window);
    let release;
    const gate = new Promise(done => { release = done; });
    globalThis.searchControlOrder = { armed: false, held: false, released: false, requests: [], cancellations: [],
      release() { this.released = true; release(); } };
    window.fetch = async (input, init) => {
      const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
      const state = searchControlOrder;
      const cancellation = path === '/api/search/cancel' && state.armed;
      if (cancellation && !state.released) { state.held = true; await gate; }
      if (path === '/api/worksheet') state.requests.push({ released: state.released });
      const response = await native(input, init);
      if (cancellation) state.cancellations.push(response.status);
      return response;
    };
  });
  await page.goto('/');
  const opened = await openFile(page, path);
  let newer;
  try {
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('1');
    await page.locator('#commandInput').press('Enter');
    await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
    const identity = (await snapshot(page)).largeFind.identity;
    await page.evaluate(() => { searchControlOrder.armed = true; });
    await page.locator('#workbookTabs [data-sheet-index="2"]').click();
    await expect.poll(() => page.evaluate(() => searchControlOrder.held)).toBe(true);
    expect(await page.evaluate(() => searchControlOrder.requests)).toEqual([]);
    if (superseded) newer = await openFile(page, await fixture(info, 'newer.csv', 'id,value\n1,keep\n'));
    await page.evaluate(() => searchControlOrder.release());
    await expect.poll(() => page.evaluate(() => searchControlOrder.cancellations)).toEqual([200]);
    if (superseded) {
      expect(await page.evaluate(() => searchControlOrder.requests)).toEqual([]);
      expect((await snapshot(page, [0])).documentId).toBe(newer.documentId);
      expect((await snapshot(page, [0])).records[0].values).toEqual(['1', 'keep']);
      const original = await request.get(`/api/index-status?id=${opened.documentId}`);
      expect(original.ok()).toBe(true); expect((await original.json()).generation).toBe(1);
      return;
    }
    await expect.poll(async () => (await snapshot(page)).largeRead.generation).toBe(2);
    await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
    expect(await page.evaluate(() => searchControlOrder.requests)).toEqual([{ released: true }]);
    expect(await page.evaluate(() => searchControlOrder.cancellations)).toEqual([200]);
    expect((await request.post('/api/search/status', { data: identity })).status()).toBe(400);
    expect((await snapshot(page)).largeFind).toBeNull();
  } finally {
    await page.evaluate(() => searchControlOrder.release());
    await expect.poll(async () => (await snapshot(page)).largeReadBusy).toBe(false);
    if (newer) await tab(page, newer.documentId).locator('.file-tab-close').click();
    await tab(page, opened.documentId).locator('.file-tab-close').click();
  }
});

for (const retirement of ['filtering', 'closing']) test(`late search starts retired by ${retirement} do not cancel a stale job`, async ({ page, request }, info) => {
  await page.goto('/');
  const opened = await openFile(page, await fixture(info, 'filter-search-retirement.csv', largeData()));
  const held = deferred(), release = deferred(), replies = [];
  let obsolete;
  page.on('response', response => {
    if (!response.url().endsWith('/api/search/cancel') || response.request().postDataJSON().jobId !== obsolete?.jobId) return;
    replies.push((async () => ({ status: response.status(), body: await response.json() }))());
  });
  await page.route('**/api/search/start', async route => {
    if (route.request().postDataJSON().options.query !== 'large-read-value') return route.continue();
    const response = await route.fetch();
    obsolete = await response.json();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('large-read-value');
    await page.locator('#commandInput').press('Enter');
    await held.promise;
    let filtered;
    if (retirement === 'filtering') {
      await page.locator('#filterButton').click();
      await expect.poll(async () => (await snapshot(page)).largeView?.state).toBe('ready');
      filtered = await snapshot(page);
      expect(filtered.sourceRowCount).toBe(rowCount);
      expect(filtered.largeView.viewVersion).not.toBe(obsolete.viewVersion);
      expect(filtered.largeFind).toBeNull();
    } else {
      await tab(page, opened.documentId).locator('.file-tab-close').click();
      await expect(tab(page, opened.documentId)).toHaveCount(0);
    }
    release.resolve();
    await expect.poll(async () => (await snapshot(page)).pendingLargeFindStarts).toBe(0);
    if (filtered) {
      await page.locator('#commandInput').fill('no matching value');
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
      await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '0');
      const current = (await snapshot(page)).largeFind.identity;
      expect(current.jobId).not.toBe(obsolete.jobId);
      expect(current.viewVersion).toBe(filtered.largeView.viewVersion);
    }
    const identity = Object.fromEntries(['documentId', 'generation', 'worksheet', 'viewVersion', 'jobId'].map(key => [key, obsolete[key]]));
    const oldStatus = await request.post('/api/search/status', { data: identity });
    expect(oldStatus.status()).toBe(400);
    const cancellations = await Promise.all(replies);
    await info.attach('obsolete-search-cancellations', { body: JSON.stringify(cancellations), contentType: 'application/json' });
    expect(cancellations).toEqual([]);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    if (await tab(page, opened.documentId).count()) await tab(page, opened.documentId).locator('.file-tab-close').click();
    expect((await request.get(`/api/session?id=${opened.documentId}`)).status()).toBe(400);
  }
});

test('large CSV search pages beyond 10000 and keeps its job on another editable tab', async ({ page, request }, info) => {
  const path = await fixture(info, 'search-large.csv', largeData());
  const smallPath = await fixture(info, 'search-small.csv', 'id,note\n1,small\n');
  await page.goto('/');
  const large = await openFile(page, path);
  const held = deferred(), release = deferred();
  let identity;
  await page.route('**/api/search/start', async route => {
    const response = await route.fetch();
    const started = await response.json();
    identity = { documentId: started.documentId, generation: started.generation, worksheet: started.worksheet,
      viewVersion: started.viewVersion, jobId: started.jobId };
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('#commandInput').fill('large-read-value');
  await page.locator('#commandInput').press('Enter');
  await held.promise;
  const small = await openFile(page, smallPath);
  release.resolve();
  await editCell(page, 0, 1, 'edited while searching');
  await expect.poll(async () => {
    const result = await request.post('/api/search/status', { data: identity });
    expect(result.ok()).toBe(true);
    return (await result.json()).state;
  }).toBe('ready');
  expect((await snapshot(page)).documentId).toBe(small.documentId);
  expect((await snapshot(page, [0])).records[0].values[1]).toBe('edited while searching');
  const pageReply = await request.post('/api/search/page', { data: { ...identity, offset: 10001, limit: 2 } });
  expect((await pageReply.json()).matches.map(match => match.row)).toEqual([10002, 10003]);
  await tab(page, large.documentId).locator('.file-button').click();
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '100000');
  await page.locator('#findPrevButton').click();
  await expect.poll(async () => (await snapshot(page)).selected.row).toBe(99999);
  await expect(page.locator('#findMatchCount')).toHaveText('100,000/100,000');
  expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);
  await page.screenshot({ path: info.outputPath('search-tail.png') });
  await page.unroute('**/api/search/start');
  await page.locator('#commandInput').fill('not present in any row');
  await page.locator('#commandInput').press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '0');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-final', 'true');
});

test('large search serializes superseded starts and reveals off-screen matches', async ({ page, request }, info) => {
  const path = await fixture(info, 'wide-search.csv', 'id,a,b,c,d,e,f,g,h,i,j,note\n' +
    Array.from({ length: rowCount }, (_, i) => `${i + 1}${','.repeat(11)}${note}\n`).join(''));
  await page.goto('/');
  await openFile(page, path);
  await page.keyboard.press('ControlOrMeta+f');
  const held = deferred(), release = deferred(), retired = deferred();
  let obsolete;
  page.on('request', request => {
    if (request.url().endsWith('/api/search/cancel') && request.postDataJSON().jobId === obsolete?.jobId) retired.resolve(request);
  });
  await page.route('**/api/search/start', async route => {
    if (route.request().postDataJSON().options.query !== 'obsolete query') return route.continue();
    const response = await route.fetch();
    obsolete = await response.json();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.locator('#commandInput').fill('obsolete query');
  await page.locator('#commandInput').press('Enter');
  await held.promise;
  await page.locator('#commandInput').fill('large-read-value');
  await page.locator('#commandInput').press('Enter');
  release.resolve();
  const cancelled = await (await retired.promise).response();
  expect(cancelled.ok()).toBe(true);
  expect((await cancelled.body()).length).toBeLessThanOrEqual(16 * 1024);
  await expect(page.locator('body')).toHaveAttribute('data-large-find-matches', '100000');
  await expect(page.locator('body')).toHaveAttribute('data-large-find-state', 'ready');
  const oldStatus = await request.post('/api/search/status', { data: { documentId: obsolete.documentId,
    generation: obsolete.generation, worksheet: obsolete.worksheet, viewVersion: obsolete.viewVersion, jobId: obsolete.jobId } });
  expect(oldStatus.status()).toBe(400);
  const elapsed = await page.locator('body').getAttribute('data-find-elapsed-ms');
  expect(Number(elapsed)).toBeGreaterThan(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator('#findNextButton').click();
    await expect.poll(async () => (await snapshot(page)).selected.col).toBe(11);
    await expect.poll(async () => {
      const state = await snapshot(page);
      return state.rowNumberWidth + state.columns.slice(0, 11).reduce((sum, col) => sum + col.width, 0) - state.scrollX;
    }).toBeLessThan(width - 20);
    const state = await snapshot(page);
    const left = state.rowNumberWidth + state.columns.slice(0, 11).reduce((sum, col) => sum + col.width, 0) - state.scrollX;
    expect(left).toBeGreaterThanOrEqual(state.rowNumberWidth);
    expect(left).toBeLessThan(width - 20);
    if (width === 390) expect(state.scrollX).toBeGreaterThan(0);
    await expect(page.locator('body')).toHaveAttribute('data-find-elapsed-ms', elapsed);
    await page.screenshot({ path: info.outputPath(`search-visible-${width}.png`) });
  }
});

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
    if (request.url().endsWith('/api/copy/window')) copyWindows.push(request.postDataJSON());
  });
  await clickControl(page, '#copyFormatButton');
  const expected = Array.from({ length: 2001 }, (_, i) => `${i + 1}\t${note}`).join('\n');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe(expected);
  expect(copyWindows.length).toBeGreaterThan(5);
  expect(copyWindows.every(body => body.count <= 160 && body.generation === 1 && JSON.stringify(body.columns) === '[0,1]')).toBe(true);
  expect((await snapshot(page, [500])).records[0].values).toBeUndefined();
  expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);

  const held = deferred();
  const release = deferred();
  let holdOnce = true;
  await page.route('**/api/copy/window', async route => {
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

test('large copy transports only selected columns and rejects an oversized selection without partial writes', async ({ page }, info) => {
  const value = 'prefix-\u4e2d\u{1f680}-"quoted"-' + 'x'.repeat(12000) + '-tail';
  const quoted = `"${value.replaceAll('"', '""')}"`;
  const path = await fixture(info, 'wide-copy.csv', 'id,note\n' + Array.from({ length: 1000 }, (_, i) => `${i + 1},${quoted}\n`).join(''));
  await page.addInitScript(() => {
    globalThis.copyWrites = [];
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { copyWrites.push(text); },
      write: async items => { copyWrites.push(await (await items[0].getType('text/plain')).text()); },
    } });
  });
  const copies = [];
  page.on('response', async response => {
    if (response.url().endsWith('/api/copy/window') && response.ok()) {
      copies.push({ request: response.request().postDataJSON(), body: await response.json() });
    }
  });
  await page.goto('/');
  const opened = await openFile(page, path);
  await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
  await cell(page, 0, 0);
  await command(page, 'edit.copy');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe('1');
  await expect.poll(() => copies.length).toBe(1);
  expect(copies[0].request.columns).toEqual([0]);
  expect(copies[0].body.rows).toEqual([['1']]);
  expect(copies[0].body.sourceRows).toEqual([1]);
  expect(copies[0].body.bytes).toBe(1);
  expect(JSON.stringify(copies[0].body).length).toBeLessThan(1024);
  await cell(page, 0, 1);
  await command(page, 'edit.copyRaw');
  await expect.poll(() => page.evaluate(() => copyWrites.at(-1))).toBe(value);
  await expect.poll(() => copies.length).toBe(2);
  expect(copies[1].request.columns).toEqual([1]);
  expect(copies[1].body.rows).toEqual([[value]]);
  expect(copies[1].body.bytes).toBe(Buffer.byteLength(value));
  const { rowHeight } = await snapshot(page);
  await page.locator('#grid').dispatchEvent('wheel', { deltaX: 0, deltaY: 100 * rowHeight });
  await expect.poll(async () => (await snapshot(page)).scrollY).toBe(100 * rowHeight);
  await cell(page, 100, 1, { modifiers: ['Shift'] });
  await clickControl(page, '#copyFormatButton');
  await expect(page.locator('#largeReadMessage')).toContainText('1 MiB');
  expect(await page.evaluate(() => copyWrites.length)).toBe(2);
  expect((await snapshot(page)).cacheRows).toBeLessThanOrEqual(4096);
  await tab(page, opened.documentId).locator('.file-tab-close').click();
  await expect.poll(async () => (await snapshot(page)).documentId).toBe('');
  expect((await page.request.get(`/api/index-status?id=${opened.documentId}`)).status()).toBe(400);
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

for (const phase of ['poll', 'block']) for (const rejectClose of [false, true]) {
  test(`chooser close joins ${phase} transport and ${rejectClose ? 'resumes after rejection' : 'reclaims its source'}`, async ({ page, request }, info) => {
    const path = await fixture(info, 'closing-upload.csv', largeData(note.repeat(5)));
    // Deterministic lifecycle gate, not a performance observation. Other source
    // requests reach the real server; only one pending poll/block waits for abort.
    await page.addInitScript(({ phase, rejectClose }) => {
      const original = window.fetch;
      const state = window.rangeCloseProbe = { held: false, active: 0, events: [], errors: [], closed: 0 };
      let polled = false;
      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const source = url.pathname.startsWith('/api/sources/');
        const poll = source && url.pathname.endsWith('/requests');
        const hold = phase === 'poll' ? poll && polled : /\/blocks\/[1-9]\d*$/.test(url.pathname);
        if (poll) polled = true;
        if (hold && !state.held) {
          state.held = true;
          state.active++;
          state.events.push('held');
          try {
            await new Promise((_, reject) => {
              init.signal.throwIfAborted();
              init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
            });
          } finally {
            state.active--;
            state.events.push('joined');
          }
        }
        if (url.pathname === '/api/close') {
          state.events.push(`close:${state.active}`);
          if (rejectClose && state.closed++ === 0) {
            return Response.json({ error: 'test close rejected' }, { status: 400 });
          }
        }
        const response = await original(input, init);
        if (source && !response.ok) state.errors.push({ path: url.pathname, status: response.status });
        return response;
      };
    }, { phase, rejectClose });
    await page.goto('/');
    await page.keyboard.press('ControlOrMeta+o');
    const opening = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(new URL(response.url()).pathname));
    await page.locator('#fileInput').setInputFiles(path);
    const opened = await (await opening).json();
    await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
    await expect.poll(() => page.evaluate(() => rangeCloseProbe.active)).toBe(1);
    await tab(page, opened.documentId).locator('.file-tab-close').click();
    if (rejectClose) {
      await expect(page.locator('body')).toHaveAttribute('data-close-tab-blocked', `${opened.documentId}:test close rejected`);
      expect((await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(200);
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
      expect((await snapshot(page, [0])).records[0].values).toEqual(['1', note.repeat(5)]);
      await tab(page, opened.documentId).locator('.file-tab-close').click();
    }
    await expect(tab(page, opened.documentId)).toHaveCount(0);
    await expect.poll(async () => (await request.get(`/api/sources/${opened.sourceId}`)).status()).toBe(404);
    const probe = await page.evaluate(() => rangeCloseProbe);
    expect(probe.events).toEqual(['held', 'joined', 'close:0', ...(rejectClose ? ['close:0'] : [])]);
    expect(probe.active).toBe(0);
    expect(probe.errors).toEqual([]);
    expect((await request.get(`/api/session?id=${opened.documentId}`)).status()).toBe(400);
  });
}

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
