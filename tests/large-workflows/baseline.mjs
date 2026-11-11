import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';

// Historical baseline only: expected gaps are recorded, not counted as acceptance.
const root = resolve('.cache/large-workflows');
await mkdir(root, { recursive: true });
const binary = resolve(root, 'opencsv-baseline');
execFileSync('go', ['build', '-o', binary, './cmd/opencsv'], { stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(done => reservation.close(done));
const url = `http://127.0.0.1:${port}`;
const child = spawn(binary, ['serve', '-addr', `127.0.0.1:${port}`, '-web', resolve('web')]);
const exit = once(child, 'exit');
let output = '';
child.stdout.on('data', data => { output += data; });
child.stderr.on('data', data => { output += data; });
let browser;
const report = { acceptance: false, recordedAt: new Date().toISOString(), implementation: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), mode: 'headless-no-clipboard', gaps: [] };
try {
  const deadline = Date.now() + 10000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* Wait for our own server only. */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(output || 'baseline server did not start');
    await new Promise(done => setTimeout(done, 50));
  }
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ permissions: [], viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(url);
  await page.keyboard.press('ControlOrMeta+o');
  await page.locator('#pathInput').fill(resolve('.cache/alpha/1gb.csv'));
  const pendingOpen = page.waitForResponse(response => response.url().endsWith('/api/open'));
  const started = performance.now();
  await page.locator('#pathInput').press('Enter');
  const opened = await (await pendingOpen).json();
  if (opened.error) throw new Error(opened.error);
  await page.locator('#grid').waitFor({ state: 'visible' });
  const canvas = await page.locator('#grid').evaluate(element => {
    const ctx = element.getContext('2d');
    const pixels = ctx.getImageData(0, 0, element.width, element.height).data;
    let occupied = 0;
    for (let index = 0; index < pixels.length; index += 4) if (pixels[index + 3] && Math.min(pixels[index], pixels[index + 1], pixels[index + 2]) < 180) occupied++;
    return { width: element.width, height: element.height, occupied };
  });
  report.csv = { documentId: opened.documentId, readOnly: opened.readOnly, largeRead: opened.largeRead,
    apiAndVisibleCanvasMs: performance.now() - started, canvas, controls: {} };
  for (const id of ['findButton', 'filterButton', 'sortButton']) report.csv.controls[id] = { disabled: await page.locator(`#${id}`).isDisabled() };
  report.api = [];
  for (const [endpoint, options] of [['find', { query: 'segment_1' }], ['filter', { query: 'segment_1' }], ['sort', { column: 0, numeric: true }]]) {
    const response = await context.request.post(`${url}/api/${endpoint}`, { data: { documentId: opened.documentId, ...options } });
    report.api.push({ endpoint, status: response.status(), body: await response.json() });
    if (!response.ok()) report.gaps.push(`${endpoint} rejected for C1`);
  }
  const upload = resolve(root, 'baseline-upload.csv');
  await writeFile(upload, 'id,note\n' + ('1,' + 'x'.repeat(120) + '\n').repeat(100000));
  await page.keyboard.press('ControlOrMeta+o');
  const pendingUpload = page.waitForResponse(response => response.url().endsWith('/api/upload-open'));
  await page.locator('#fileInput').setInputFiles(upload);
  const uploadResponse = await pendingUpload;
  report.upload = { status: uploadResponse.status(), body: await uploadResponse.json() };
  if (!uploadResponse.ok()) report.gaps.push('ordinary CSV file input rejected above 10 MB');
  await page.screenshot({ path: resolve(root, 'baseline-import-error.png') });
  await context.request.post(`${url}/api/close`, { data: { documentId: opened.documentId, discard: true } });
  if (report.gaps.length !== 4) throw new Error('Baseline changed; inspect and update evidence, not expected gaps blindly.');
  await writeFile(resolve(root, 'baseline.json'), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ acceptance: false, gaps: report.gaps, api: report.api, upload: report.upload }) + '\n');
} finally {
  await browser?.close();
  if (child.exitCode === null) child.kill('SIGTERM');
  await exit;
}
