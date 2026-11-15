import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test as base, expect, binary, fixture, openFile, cell, command, snapshot, populatedPixels } from './helpers.mjs';
import { nativeClipboardTestPolicy } from './desktop-policy.mjs';
import { compositionCSV } from '../large-workflows/composition-oracle.mjs';
import { closeTestDocuments, waitForOwnedScratchCleanup, recordPerformance } from './large-read-perf-helpers.mjs';

const policy = nativeClipboardTestPolicy();
const fingerprint = value => ({ bytes: Buffer.byteLength(value), sha256: createHash('sha256').update(value).digest('hex') });
const valueAt = row => `record-${row}-` + 'x'.repeat(12000) + '-\u5b8c\u6574\u5c3e\u90e8\n"quoted"\tend';
const rowAt = row => [String(row), valueAt(row), row % 2 ? 'odd' : 'even'];
const test = base.extend({
  serverLaunch: [async ({}, use) => {
    const scratch = await mkdtemp(resolve('.cache/large-workflows/native-clipboard-'));
    try {
      await use({ executable: binary, args: ['serve'], addrFlag: '-addr', webFlag: '-web',
        env: { TMPDIR: scratch }, verifyCleanExit: true });
    } finally { expect(await readdir(scratch)).toEqual([]); await rmdir(scratch); }
  }, { scope: 'worker' }],
});
test.use({ trace: 'off' });
test.setTimeout(120_000);
test.beforeEach(async ({ server }) => { await server.restart(); });

async function copiedFingerprint(page) {
  if (!policy.acceptance) return fingerprint(await page.evaluate(() => globalThis.__nativeCopyProbe.at(-1)?.['text/plain'] || ''));
  // Never record unexpected clipboard contents, which may still belong to the
  // user before the app's asynchronous write completes.
  try { return fingerprint(execFileSync('pbpaste', [], { encoding: 'utf8', timeout: 3000, maxBuffer: 8 << 20 })); }
  catch { throw new Error('System clipboard observation failed or exceeded its probe limit'); }
}

async function copyGesture(page) {
  await expect(page.locator('#grid')).toBeFocused();
  if (policy.acceptance) await page.keyboard.press('Meta+c');
  else {
    expect(await page.evaluate(() => {
      const event = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(true);
  }
}

for (const format of ['csv', 'xlsx']) {
  test(`${format} mapped full-value copy and oversized-write preservation`, async ({ page, request, serverLaunch, browser }, info) => {
    const report = { acceptance: false, mode: policy.mode, nativeClipboardVerified: false, format,
      scope: policy.acceptance ? 'Real system clipboard bridge for large mapped/complete values; not the whole LQ-06 matrix'
        : 'Page-only clipboard diagnostic; does not touch or validate the system clipboard', checks: [], cleanupErrors: [],
      headless: info.project.use.headless, serverScratch: serverLaunch.env.TMPDIR,
      binarySHA256: fingerprint(await readFile(binary)).sha256,
      buildInfo: execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' }), harnessSHA256: {}, webSHA256: {} };
    for (const path of ['tests/ui/native-clipboard.spec.mjs', 'tests/ui/desktop-policy.mjs', 'tests/ui/helpers.mjs',
      'tests/ui/large-read-perf-helpers.mjs', 'tests/large-workflows/composition-oracle.mjs']) {
      report.harnessSHA256[path] = fingerprint(await readFile(path)).sha256;
    }
    for (const path of execFileSync('git', ['ls-files', '-z', 'web'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
      report.webSHA256[path] = fingerprint(await readFile(path)).sha256;
    }
    const csv = [compositionCSV(['id', 'value', 'kind']), ...Array.from({ length: 1000 }, (_, index) => compositionCSV(rowAt(index + 1)))].join('\n');
    let source = await fixture(info, 'native-clipboard.csv', csv);
    if (format === 'xlsx') {
      await mkdir(info.outputDir, { recursive: true });
      const workbook = info.outputPath('native-clipboard.xlsx');
      execFileSync('go', ['run', './tests/large-workflows', '-generate-workbook-ui', workbook, '-workbook-ui-csv', source], {
        env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
      });
      source = workbook;
    }
    report.source = source;
    report.sourceBefore = fingerprint(await readFile(source));
    expect(report.sourceBefore.bytes).toBeGreaterThan(10_000_000);
    expect(info.project.use.headless).toBe(!policy.acceptance);
    if (policy.acceptance) expect(execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim()).toBe('');
    else await page.addInitScript(() => {
      globalThis.__nativeCopyProbe = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        write: async items => {
          const pairs = await Promise.all(items[0].types.map(async type => [type, await (await items[0].getType(type)).text()]));
          globalThis.__nativeCopyProbe.push(Object.fromEntries(pairs));
        },
        writeText: async () => { throw new Error('Unexpected clipboard fallback in native-copy probe'); },
      } });
    });
    try {
      await page.goto('/');
      if (policy.acceptance) await page.bringToFront();
      const opened = await openFile(page, source);
      expect(opened.largeRead).toBeTruthy();
      await expect.poll(async () => (await snapshot(page)).largeRead.state).toBe('ready');
      await page.keyboard.press('ControlOrMeta+f');
      await page.locator('#commandInput').fill('where CAST(c1 AS number) >= 998');
      await page.locator('#filterButton').click();
      await expect.poll(async () => (await snapshot(page)).largeView.state).toBe('ready');
      await cell(page, 0, 0);
      await command(page, 'column.sortDescending');
      await expect(page.locator('body')).toHaveAttribute('data-large-sort-state', 'ready');
      await expect.poll(async () => (await snapshot(page, [0, 1, 2])).records.map(row => row.source)).toEqual([1000, 999, 998]);
      await cell(page, 0, 1);
      expect((await snapshot(page, [0])).records[0].values[1].length).toBeLessThan(valueAt(1000).length);
      await copyGesture(page);
      await expect.poll(() => copiedFingerprint(page)).toEqual(fingerprint(valueAt(1000)));
      await expect(page.locator('body')).toHaveAttribute('data-clipboard-flavors', 'text/html,text/plain');
      report.checks.push({ name: 'native-event-complete-mapped-cell', sourceRow: 1000, expected: fingerprint(valueAt(1000)) });

      const completeRow = compositionCSV(rowAt(1000));
      await command(page, 'edit.copyRowCsv');
      await expect.poll(() => copiedFingerprint(page)).toEqual(fingerprint(completeRow));
      report.checks.push({ name: 'command-complete-mapped-csv-row', sourceRow: 1000, expected: fingerprint(completeRow) });
      expect(await populatedPixels(page)).toBeGreaterThan(10);
      await page.screenshot({ path: info.outputPath('mapped-copy.png') });

      await command(page, 'view.clear');
      await expect.poll(async () => (await snapshot(page)).sourceRowCount).toBe(1000);
      await cell(page, 0, 1);
      const state = await snapshot(page);
      await page.locator('#grid').dispatchEvent('wheel', { deltaY: 100 * state.rowHeight });
      await expect.poll(async () => (await snapshot(page)).scrollY).toBe(100 * state.rowHeight);
      await cell(page, 100, 1, { modifiers: ['Shift'] });
      await copyGesture(page);
      await expect(page.locator('#largeReadMessage')).toContainText('1 MiB');
      await expect.poll(async () => (await snapshot(page)).largeReadCopying).toBe(false);
      expect(await copiedFingerprint(page)).toEqual(fingerprint(completeRow));
      report.checks.push({ name: 'oversized-write-preserves-prior-clipboard', retained: fingerprint(completeRow) });
      report.nativeClipboardVerified = policy.acceptance;
      report.diagnosticPassed = !policy.acceptance;
    } catch (error) { report.failure = String(error); throw error; }
    finally {
      for (const [name, action] of [
        ['documents', async () => { report.closedDocuments = await closeTestDocuments(page, request); }],
        ['scratch', async () => { report.scratch = await waitForOwnedScratchCleanup(serverLaunch.env.TMPDIR); }],
        ['source', async () => { report.sourceAfter = fingerprint(await readFile(source)); expect(report.sourceAfter).toEqual(report.sourceBefore); }],
      ]) {
        try { await action(); } catch (error) { report.cleanupErrors.push({ name, error: String(error) }); }
      }
      await recordPerformance(info, `native-clipboard-${format}`, browser, report);
      expect(report.cleanupErrors).toEqual([]);
    }
  });
}
