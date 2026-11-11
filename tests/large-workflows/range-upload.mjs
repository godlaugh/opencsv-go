import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rmdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = resolve('.cache/large-workflows');
await mkdir(root, { recursive: true });
const sourcePath = resolve(process.env.WORKFLOW_SOURCE || '.cache/alpha/1gb.csv');
const sourceSize = (await stat(sourcePath)).size;
const runName = (process.env.WORKFLOW_RUN || 'range-upload').replace(/[^a-zA-Z0-9_-]/g, '_');
const scratch = await mkdtemp(resolve(root, 'range-upload-run-'));
const binary = resolve(root, 'opencsv-range-upload');
const sourceHashes = {};
for (const path of execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
  'pkg/bytesource', 'pkg/csvcore', 'pkg/document', 'pkg/appserver', 'pkg/xlsx', 'pkg/queryview', 'web/src/app.js', 'web/src/range-upload.js',
  'tests/large-workflows/range-upload.mjs'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
  sourceHashes[path] = createHash('sha256').update(await readFile(path)).digest('hex');
}
execFileSync('go', ['build', '-o', binary, './cmd/opencsv'], { stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(done => reservation.close(done));
const url = `http://127.0.0.1:${port}`;
const server = spawn(binary, ['serve', '-addr', `127.0.0.1:${port}`, '-web', resolve('web')], { env: { ...process.env, TMPDIR: scratch } });
const exit = once(server, 'exit');
let output = '';
server.stdout.on('data', data => { output += data; });
server.stderr.on('data', data => { output += data; });
let browser;
let opened;
const report = { acceptance: false, mode: 'headless-no-clipboard', sourcePath, sourceSize, sourceHashes,
  implementation: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  worktree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(), recordedAt: new Date().toISOString(), chunks: [] };
try {
  const deadline = Date.now() + 10000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch {}
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(output || 'server did not start');
    await new Promise(done => setTimeout(done, 50));
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ permissions: [], viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () {
      if (this.size > 4 * 1024 * 1024) throw new Error('whole-file arrayBuffer is forbidden');
      return original.call(this);
    };
  });
  const page = await context.newPage();
  const pageErrors = [];
  const chunkHeaders = [];
  const unexpectedRequests = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('/blocks/')) chunkHeaders.push(request.allHeaders().then(headers => ({ path: new URL(request.url()).pathname, bytes: Number(headers['content-length']) })));
    if (request.url().endsWith('/api/upload-open')) unexpectedRequests.push(request.url());
  });
  await page.goto(url);
  await page.keyboard.press('ControlOrMeta+o');
  const pendingOpen = page.waitForResponse(response => /\/api\/sources\/[^/]+\/open$/.test(response.url()));
  const started = performance.now();
  await page.locator('#fileInput').setInputFiles(sourcePath);
  const response = await pendingOpen;
  opened = await response.json();
  if (!response.ok() || !opened.sourceId || !opened.largeRead) throw new Error(JSON.stringify(opened));
  report.firstScreenSource = await (await fetch(`${url}/api/sources/${opened.sourceId}`)).json();
  await page.waitForFunction(() => Number(document.body.dataset.largeReadAvailableRows) >= 160);
  report.canvas = await page.locator('#grid').evaluate(canvas => {
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let occupied = 0;
    for (let n = 0; n < pixels.length; n += 4) if (pixels[n + 3] && Math.min(pixels[n], pixels[n + 1], pixels[n + 2]) < 180) occupied++;
    return { width: canvas.width, height: canvas.height, occupied };
  });
  if (report.canvas.occupied < 100 || report.firstScreenSource.received >= sourceSize) throw new Error('preview required the whole source or canvas is blank');
  await page.locator('#grid').click({ position: { x: 200, y: 70 } });
  report.firstScreenAndSelectionMs = performance.now() - started;
  await page.screenshot({ path: resolve(root, `${runName}-preview.png`) });
  let searchStarted;
  if (process.env.WORKFLOW_SEARCH === '1') {
    if (![1090774595, 11307744299].includes(sourceSize)) throw new Error('search diagnostic requires a frozen C1/C10 fixture');
    searchStarted = performance.now();
    await page.keyboard.press('ControlOrMeta+f');
    await page.locator('#commandInput').fill('segment_0');
    const searchResponse = page.waitForResponse(response => response.url().endsWith('/api/search/start')
      && response.request().postDataJSON()?.options?.query === 'segment_0');
    await page.locator('#commandInput').press('Enter');
    const query = await (await searchResponse).json();
    if (!query.jobId) throw new Error(JSON.stringify(query));
    report.search = { identity: { documentId: query.documentId, generation: query.generation, worksheet: query.worksheet,
      viewVersion: query.viewVersion, jobId: query.jobId } };
    await page.waitForFunction(() => Number(document.body.dataset.largeFindMatches) > 0);
    report.search.firstMatchesMs = performance.now() - searchStarted;
  }
  if (process.env.WORKFLOW_STOP_EARLY === '1') {
    const before = await readdir(scratch);
    if (!before.some(name => name.startsWith('opencsv-source-'))) throw new Error('no live owned source to test shutdown');
    server.kill('SIGTERM');
    const [exitCode, exitSignal] = await exit;
    const after = await readdir(scratch);
    if (exitCode !== 0 || exitSignal || after.length) throw new Error(`shutdown leaked work: ${JSON.stringify({ exitCode, exitSignal, after })}`);
    report.shutdown = { exitCode, before, after };
    await writeFile(resolve(root, `${runName}.json`), JSON.stringify(report, null, 2));
    process.stdout.write(JSON.stringify({ acceptance: false, interruptedAfterPreview: true, shutdown: report.shutdown }) + '\n');
  } else {
  await page.waitForFunction(() => document.body.dataset.largeReadState === 'ready', null, { timeout: 180000 });
  report.completeMs = performance.now() - started;
  report.source = await (await fetch(`${url}/api/sources/${opened.sourceId}`)).json();
  const status = await (await fetch(`${url}/api/index-status?id=${opened.documentId}`)).json();
  report.index = status;
  if (report.search) {
    await page.waitForFunction(() => document.body.dataset.largeFindState === 'ready', null, { timeout: 180000 });
    report.search.completeMs = performance.now() - searchStarted;
    const dataRows = sourceSize === 1090774595 ? 5000000 : 50000000;
    const expected = Math.ceil(dataRows / 12) * 4;
    if (await page.locator('body').getAttribute('data-large-find-matches') !== String(expected)) throw new Error('incorrect search count');
    const tailPage = await (await fetch(`${url}/api/search/page`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...report.search.identity, offset: expected - 1, limit: 1 }) })).json();
    if (tailPage.matches?.[0]?.row !== Math.floor((dataRows - 1) / 12) * 12 + 1 || tailPage.matches[0].col !== 13 || !tailPage.status.totalFinal) throw new Error('incorrect final search location');
    report.search.final = tailPage.status;
    await page.locator('#findPrevButton').click();
    await page.waitForFunction(expected => document.querySelector('#findMatchCount').textContent === `${expected.toLocaleString()}/${expected.toLocaleString()}`, expected);
    await page.screenshot({ path: resolve(root, `${runName}-search-tail.png`) });
  }
  const expectedRows = sourceSize === 1090774595 ? 5000001 : sourceSize === 11307744299 ? 50000001 : sourceSize === 71424731 ? 250001 : null;
  if (!expectedRows || status.indexedRows !== expectedRows || !status.totalRowsFinal || !report.source.sealed) throw new Error('source/index completion differs');
  const tail = await (await fetch(`${url}/api/window?id=${opened.documentId}&generation=1&start=${expectedRows - 1}&count=1`)).json();
  if (tail.rows?.[0]?.[0] !== String(expectedRows - 1) || tail.sourceRows?.[0] !== expectedRows - 1) throw new Error('incorrect tail coordinate/value');
  if (sourcePath.endsWith('.xlsx') && (status.phase !== 'worksheet' || status.processedWorkBytes !== status.workBytes || status.columns !== 24)) throw new Error('incorrect worksheet completion metadata');
  report.chunks = await Promise.all(chunkHeaders);
  if (unexpectedRequests.length || report.chunks.some(chunk => !chunk.bytes || chunk.bytes > 4 * 1024 * 1024)) throw new Error('unexpected upload route or body size');
  report.transferredBytes = report.chunks.reduce((total, chunk) => total + chunk.bytes, 0);
  if (report.transferredBytes !== sourceSize) throw new Error('unexpected repeated/missing source bytes');
  if (pageErrors.length) throw new Error(pageErrors.join('\n'));
  report.pageErrors = pageErrors;
  await page.locator(`.file-tab-close[data-document-id="${opened.documentId}"]`).click();
  await page.waitForFunction(id => document.body.dataset.closedOpenTab?.startsWith(`${id}:`), opened.documentId);
  const cleanupDeadline = Date.now() + 5000;
  while ((await fetch(`${url}/api/sources/${opened.sourceId}`)).status !== 404) {
    if (Date.now() > cleanupDeadline) throw new Error('closed source retained');
    await new Promise(done => setTimeout(done, 20));
  }
  report.closedSourceRemoved = true;
  await writeFile(resolve(root, `${runName}.json`), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ acceptance: false, firstScreenAndSelectionMs: report.firstScreenAndSelectionMs,
    completeMs: report.completeMs, beforeFullUpload: report.firstScreenSource, chunks: report.chunks.length, transferredBytes: report.transferredBytes, cleanup: true }) + '\n');
  }
} catch (error) {
  report.failure = String(error);
  await writeFile(resolve(root, `${runName}-failure.json`), JSON.stringify(report, null, 2));
  throw error;
} finally {
  if (opened?.documentId) {
    await fetch(`${url}/api/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documentId: opened.documentId, force: true }) }).catch(() => {});
  }
  await browser?.close();
  if (server.exitCode === null) server.kill('SIGTERM');
  await exit;
  const remaining = await readdir(scratch);
  if (remaining.length) throw new Error(`owned scratch remains in ${scratch}: ${remaining.join(', ')}`);
  await rmdir(scratch);
}
