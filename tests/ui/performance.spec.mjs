import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, alphaDir, binary, openFile, snapshot, populatedPixels, cell, editCell, fixture } from './helpers.mjs';
import { requireDesktopTests } from './desktop-policy.mjs';

test.beforeAll(() => { requireDesktopTests(); });

const large = join(alphaDir, '100mb.csv');
const million = join(alphaDir, 'million.csv');
test.setTimeout(180_000);

async function record(info, name, data) {
  const body = JSON.stringify({
    measuredAt: new Date().toISOString(),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    workingTree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(),
    os: execFileSync('sw_vers', [], { encoding: 'utf8' }).trim(),
    machine: execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize'], { encoding: 'utf8' }).trim(),
    viewport: info.project.use.viewport,
    cache: 'Fresh browser context per test; generated local files; OS cache not flushed.',
    ...data,
  }, null, 2);
  await writeFile(join(alphaDir, `${process.env.ALPHA_RUN || 'baseline'}-${name}.json`), body);
  await info.attach(name, { body, contentType: 'application/json' });
}

test('AP-02 three full indexes and verified far-row windows', async ({ browser }, info) => {
  const runs = [];
  for (let run = 0; run < 3; run++) {
    runs.push(JSON.parse(execFileSync(binary, ['bench', '-rows', '720000', '-cols', '12', '-window-start', '700000', '-window-rows', '120', '-out', large], { encoding: 'utf8' })));
  }
  await record(info, 'AP-02', {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    os: execFileSync('sw_vers', [], { encoding: 'utf8' }).trim(),
    machine: execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize'], { encoding: 'utf8' }).trim(),
    browser: browser.version(), cache: 'Files freshly generated before each run; OS cache not flushed.', runs,
  });
  for (const run of runs) {
    expect(run.sizeBytes).toBeGreaterThan(100_000_000);
    expect(run.indexComplete).toBe(true);
    expect(run.indexedRows).toBe(720001);
    expect(run.windowRowsRead).toBe(120);
    expect(run.windowFirstRow[0]).toBe('700000');
    expect(run.windowLastRow[0]).toBe('700119');
    expect(run.windowFirstRow[1]).toBe('segment_3');
    expect(run.indexDurationUs).toBeLessThan(2_000_000);
    expect(run.windowDurationUs).toBeLessThan(100_000);
  }
});

for (let run = 1; run <= 3; run++) {
  test(`AP-01 populated first grid run ${run}`, async ({ page, browser }, info) => {
    if (!existsSync(large)) execFileSync(binary, ['generate', '-rows', '720000', '-cols', '12', large]);
    await page.addInitScript(() => {
      document.addEventListener('submit', (event) => {
        if (event.target.id === 'openForm') globalThis.__alphaOpenStart = performance.now();
      }, true);
      document.addEventListener('keydown', (event) => {
        if (event.target.id === 'pathInput' && event.key === 'Enter') globalThis.__alphaOpenStart = performance.now();
      }, true);
      const original = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (...args) {
        const result = original.apply(this, args);
        if (this.canvas.id === 'grid' && args[0] === 'segment_0' && globalThis.__alphaOpenStart && !globalThis.__alphaPaintPending) {
          globalThis.__alphaPaintPending = true;
          requestAnimationFrame(() => requestAnimationFrame(() => { globalThis.__alphaFirstPaint = performance.now(); }));
        }
        return result;
      };
    });
    await page.goto('/');
    await openFile(page, large);
    await expect.poll(() => page.evaluate(() => globalThis.__alphaFirstPaint || 0)).toBeGreaterThan(0);
    const measured = await page.evaluate(() => ({ start: __alphaOpenStart, paint: __alphaFirstPaint, durationMs: __alphaFirstPaint - __alphaOpenStart }));
    await cell(page, 1, 1);
    expect((await snapshot(page, [1])).records[0].values[1]).toBe('segment_1');
    expect(await populatedPixels(page)).toBeGreaterThan(10);
    await page.screenshot({ path: info.outputPath(`AP-01-${run}.png`) });
    await record(info, `AP-01-${run}`, { ...measured, bytes: (await stat(large)).size, rows: 720000, columns: 12, browser: browser.version(), freshBrowserContext: true, coldOSCache: false });
    expect(measured.durationMs).toBeLessThan(2000);
  });
}

async function openMillion(page) {
  if (!existsSync(million)) execFileSync(binary, ['generate', '-rows', '1000000', '-cols', '16', million]);
  await page.goto('/');
  await openFile(page, million);
  await expect.poll(async () => (await snapshot(page)).largeRead?.state, { timeout: 30_000 }).toBe('ready');
}

async function memory(browser, page) {
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  const { metrics } = await session.send('Performance.getMetrics');
  await session.detach();
  const system = await browser.newBrowserCDPSession();
  const { processInfo } = await system.send('SystemInfo.getProcessInfo');
  await system.detach();
  const rss = processInfo.filter(p => p.type === 'renderer').map(p => {
    try { return { pid: p.id, rssKiB: Number(execFileSync('ps', ['-o', 'rss=', '-p', String(p.id)], { encoding: 'utf8' }).trim()) }; }
    catch { return { pid: p.id, rssKiB: null }; }
  });
  return { heapBytes: metrics.find(m => m.name === 'JSHeapUsedSize')?.value, rendererRSS: rss };
}

async function jumpByWheel(page, row) {
  const state = await snapshot(page);
  const box = await page.locator('#grid').boundingBox();
  await page.mouse.move(box.x + 120, box.y + state.headerHeight + 40);
  await page.locator('#grid').dispatchEvent('wheel', { deltaY: row * state.rowHeight - state.scrollY, deltaX: 0 });
  await expect.poll(async () => {
    const state = await snapshot(page, [row]);
    return !state.loadingWindow && state.records[0].values?.[0];
  }).toBe(String(row + 1));
}

test('AP-03 cache retention across 100 nonadjacent windows', async ({ page, browser }, info) => {
  await openMillion(page);
  const before = await memory(browser, page);
  const counts = [];
  for (let i = 1; i <= 100; i++) {
    const row = i * 9000;
    await jumpByWheel(page, row);
    const state = await snapshot(page, [row]);
    expect(state.records[0].source).toBe(row + 1);
    counts.push(state.cacheRows);
  }
  await jumpByWheel(page, 9000);
  await cell(page, 9000, 1);
  expect((await snapshot(page)).selected).toEqual({ row: 9000, col: 1 });
  expect((await snapshot(page, [9000])).records[0].values[1]).toBe('segment_0');
  const after = await memory(browser, page);
  await record(info, 'AP-03-cache', { before, after, counts, maxCachedRows: Math.max(...counts), bytes: (await stat(million)).size, rows: 1000000, columns: 16, browser: browser.version() });
  expect(Math.max(...counts)).toBeLessThanOrEqual(4096);
});

test('AP-03 edited row survives eviction on a small fixture', async ({ page, browser }, info) => {
  const small = await fixture(info, 'eviction.csv', 'id,name\n' + Array.from({ length: 12000 }, (_, i) => `${i + 1},name_${i}\n`).join(''));
  await page.goto('/');
  await openFile(page, small);
  await editCell(page, 0, 1, 'edited before eviction');
  const counts = [];
  for (let row = 300; row <= 11700; row += 300) {
    await jumpByWheel(page, row);
    counts.push((await snapshot(page)).cacheRows);
  }
  await jumpByWheel(page, 0);
  await cell(page, 0, 1);
  expect((await snapshot(page, [0])).records[0].values[1]).toBe('edited before eviction');
  expect((await snapshot(page)).dirty).toBe(true);
  await record(info, 'AP-03-edits', { counts, bytes: (await stat(small)).size, rows: 12000, columns: 2, browser: browser.version(), valueSurvived: true });
  expect(Math.max(...counts)).toBeLessThanOrEqual(4096);
});

for (let run = 1; run <= 3; run++) {
  test(`AP-04 scrolling frame intervals run ${run}`, async ({ page, browser }, info) => {
    await openMillion(page);
    await page.bringToFront();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,v8,blink.user_timing', transferMode: 'ReturnAsStream' });
    const box = await page.locator('#grid').boundingBox();
    await page.evaluate(() => {
      globalThis.__alphaFrames = [];
      globalThis.__alphaLongTasks = [];
      globalThis.__alphaMeasuring = true;
      globalThis.__alphaObserver = new PerformanceObserver(list => __alphaLongTasks.push(...list.getEntries().map(e => ({ start: e.startTime, duration: e.duration, name: e.name, attribution: e.attribution }))));
      __alphaObserver.observe({ type: 'longtask', buffered: false });
      let previous;
      const tick = now => {
        if (!__alphaMeasuring) return;
        if (previous) __alphaFrames.push(now - previous);
        previous = now;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const started = Date.now();
    while (Date.now() - started < 10_000) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x + 200, y: box.y + 100, deltaX: 0, deltaY: 56 });
      await new Promise(done => setTimeout(done, 8));
    }
    const result = await page.evaluate(() => {
      __alphaMeasuring = false;
      __alphaObserver.disconnect();
      const frames = __alphaFrames.slice().sort((a,b) => a-b);
      return { frames: __alphaFrames, p50: frames[Math.floor(frames.length * .5)], p95: frames[Math.ceil(frames.length * .95) - 1], longTasks: __alphaLongTasks, scrollY: __alphaRead().scrollY };
    });
    const completed = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    const { stream } = await completed;
    let trace = '';
    for (;;) {
      const chunk = await cdp.send('IO.read', { handle: stream });
      trace += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString() : chunk.data;
      if (chunk.eof) break;
    }
    await cdp.send('IO.close', { handle: stream });
    await cdp.detach();
    await writeFile(join(alphaDir, `${process.env.ALPHA_RUN || 'baseline'}-AP-04-${run}-trace.json`), trace);
    await record(info, `AP-04-${run}`, { ...result, bytes: (await stat(million)).size, rows: 1000000, columns: 16, browser: browser.version(), requiredRefreshHz: 60 });
    expect(result.frames.length).toBeGreaterThan(250);
    expect(result.p50).toBeGreaterThan(14);
    expect(result.p50).toBeLessThan(19);
    expect(result.scrollY).toBeGreaterThan(1000);
    expect(result.p95).toBeLessThanOrEqual(33.4);
    expect(result.longTasks.filter(task => task.duration > 100)).toEqual([]);
  });
}
