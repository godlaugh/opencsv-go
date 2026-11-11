import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, alphaDir, binary, openFile, cell, snapshot, populatedPixels } from './helpers.mjs';
import { requireDesktopTests } from './desktop-policy.mjs';

test.beforeAll(() => { requireDesktopTests(); });

test.setTimeout(180_000);

const fixtures = [
  { name: '100mb', rows: 720000, columns: 12, minimumBytes: 100_000_000, maximumBytes: 125_000_000, limitMs: 2000 },
  { name: '1gb', rows: 5000000, columns: 16, minimumBytes: 1_000_000_000, maximumBytes: 1_250_000_000, limitMs: 5000 },
];

const rssKiB = (pid) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim());

async function memorySnapshot(page, server) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const { metrics } = await cdp.send('Performance.getMetrics');
  await cdp.detach();
  return { serverPid: server.pid, serverRSSKiB: rssKiB(server.pid), jsHeapBytes: metrics.find(m => m.name === 'JSHeapUsedSize')?.value };
}

async function record(info, name, browser, data) {
  const body = JSON.stringify({
    measuredAt: new Date().toISOString(),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    workingTree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(),
    os: execFileSync('sw_vers', [], { encoding: 'utf8' }).trim(),
    machine: execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize'], { encoding: 'utf8' }).trim(),
    browser: browser.version(), viewport: info.project.use.viewport,
    cache: 'Fresh browser context; generated local file; OS cache not flushed.',
    ...data,
  }, null, 2);
  await writeFile(join(alphaDir, `${process.env.ALPHA_RUN || 'large-read'}-${name}.json`), body);
  await info.attach(name, { body, contentType: 'application/json' });
}

for (const fixture of fixtures) {
  for (let run = 1; run <= 3; run++) {
    test(`LP-01 ${fixture.name} interactive first screen run ${run}`, async ({ page, browser, server }, info) => {
      const path = join(alphaDir, `${fixture.name}.csv`);
      if (!existsSync(path)) execFileSync(binary, ['generate', '-rows', String(fixture.rows), '-cols', String(fixture.columns), path]);
      const bytes = (await stat(path)).size;
      expect(bytes).toBeGreaterThanOrEqual(fixture.minimumBytes);
      expect(bytes).toBeLessThanOrEqual(fixture.maximumBytes);
      await page.addInitScript(() => {
        document.addEventListener('keydown', (event) => {
          if (event.target.id === 'pathInput' && event.key === 'Enter') globalThis.__largeOpenStart = performance.now();
        }, true);
        const original = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (...args) {
          const result = original.apply(this, args);
          if (this.canvas.id === 'grid' && args[0] === 'segment_0' && globalThis.__largeOpenStart && !globalThis.__largePaintPending) {
            globalThis.__largePaintPending = true;
            requestAnimationFrame(() => requestAnimationFrame(() => { globalThis.__largeFirstPaint = performance.now(); }));
          }
          return result;
        };
      });
      await page.goto('/');
      const before = await memorySnapshot(page, server);
      const openResponse = page.waitForResponse(r => r.url().endsWith('/api/open') && r.request().method() === 'POST');
      const opened = await openFile(page, path);
      await expect.poll(() => page.evaluate(() => globalThis.__largeFirstPaint || 0)).toBeGreaterThan(0);
      const durationMs = await page.evaluate(() => __largeFirstPaint - __largeOpenStart);
      await cell(page, 1, 1);
      expect((await snapshot(page, [1])).records[0].values[1]).toBe('segment_1');
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      const after = await memorySnapshot(page, server);
      const responseBytes = (await (await openResponse).body()).length;
      await page.screenshot({ path: info.outputPath(`${fixture.name}-${run}.png`) });
      await record(info, `LP-01-${fixture.name}-${run}`, browser, {
        fixture: { ...fixture, bytes }, durationMs, responseBytes,
        indexCompleteAtOpen: opened.document.rowIndex.complete,
        indexRowsAtOpen: opened.document.rowIndex.rows,
        indexOffsetsInResponse: opened.document.rowIndex.offsets?.length || 0,
        before, after, memoryIsSnapshotNotPeak: true,
      });
      expect(durationMs).toBeLessThan(fixture.limitMs);
    });
  }
}
