import { execFile, execFileSync } from 'node:child_process';
import { existsSync, statfsSync } from 'node:fs';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { expect, alphaDir, binary, openFile, snapshot, editCell } from './helpers.mjs';
import { startRSSSampler } from './rss-sampler.mjs';
import { startHighwaterObserver, summarizeHighwater } from '../large-workflows/rss-highwater-observer.mjs';

const execute = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const diagnosticsLaunch = { executable: binary, args: ['serve', '-diagnostics'], addrFlag: '-addr', webFlag: '-web', env: {} };
export const referenceFixtures = [
  { name: '100mb', rows: 720000, columns: 12, minimumBytes: 100_000_000, maximumBytes: 125_000_000, limitMs: 2000 },
  { name: '1gb', rows: 5000000, columns: 16, minimumBytes: 1_000_000_000, maximumBytes: 1_250_000_000, limitMs: 5000 },
];

export async function generatedFixture(shape) {
  const path = join(alphaDir, `${shape.name}.csv`);
  if (!existsSync(path)) {
    const disk = statfsSync(alphaDir);
    expect(disk.bavail * disk.bsize, 'fixture generation requires 3 GiB free').toBeGreaterThan(3 * 1024 ** 3);
    execFileSync(binary, ['generate', '-rows', String(shape.rows), '-cols', String(shape.columns), path]);
  }
  const bytes = (await stat(path)).size;
  expect(bytes).toBeGreaterThanOrEqual(shape.minimumBytes);
  expect(bytes).toBeLessThanOrEqual(shape.maximumBytes);
  return { ...shape, path, bytes, encoding: 'UTF-8', delimiter: ',', header: true, lineEnding: 'LF' };
}

export function captureBenchmarkEnvironment(command = execFileSync, filesystem = statfsSync) {
  const observedAt = new Date().toISOString();
  const options = { encoding: 'utf8', timeout: 5000 };
  const battery = command('pmset', ['-g', 'batt'], options).trim();
  const settings = command('pmset', ['-g', 'custom'], options).trim();
  if (!battery || !settings) throw new Error('Benchmark power snapshot is empty');
  const disk = filesystem(alphaDir);
  if (!['bsize', 'bavail', 'bfree', 'blocks'].every(key => Number.isSafeInteger(disk[key])) || disk.bsize <= 0) {
    throw new Error('Benchmark filesystem snapshot is invalid');
  }
  return { observedAt, power: { battery, settings }, storage: {
    path: alphaDir, measurement: 'statfs blocks; not Finder or important-usage available capacity',
    blockSizeBytes: disk.bsize, availableBytes: disk.bavail * disk.bsize,
    freeBytes: disk.bfree * disk.bsize, capacityBytes: disk.blocks * disk.bsize,
  } };
}

export async function recordPerformance(info, name, browser, data) {
  const body = JSON.stringify({
    measuredAt: new Date().toISOString(),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    workingTree: execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim(),
    os: execFileSync('sw_vers', [], { encoding: 'utf8' }).trim(),
    machine: execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize'], { encoding: 'utf8' }).trim(),
    browser: browser.version(), viewport: info.project.use.viewport,
    display: process.env.OPENCSV_TEST_DISPLAY || null,
    mode: process.env.OPENCSV_TEST_MODE || 'background',
    cache: 'Fresh browser context and server per test; generated local file; OS cache not flushed.',
    ...data,
  }, null, 2);
  const repeat = info.repeatEachIndex ? `-repeat-${info.repeatEachIndex}` : '';
  await writeFile(join(alphaDir, `${process.env.ALPHA_RUN || 'large-read'}-${name}${repeat}.json`), body);
  await info.attach(name, { body, contentType: 'application/json' });
}

export async function closeTestDocuments(page, request) {
  const ids = await page.locator('.file-tab-row[data-document-id]').evaluateAll(tabs => tabs.map(tab => tab.dataset.documentId));
  await page.goto('about:blank');
  const closed = [];
  for (const documentId of ids) {
    const response = await request.post('/api/close', { data: { documentId, force: true } });
    const alreadyClosed = !response.ok();
    try {
      // pagehide closes browser-upload sessions before this cleanup may reach them.
      if (alreadyClosed) {
        expect(response.status()).toBe(400);
        expect(await response.json()).toEqual({ error: 'document not found' });
      }
    } finally { await response.dispose(); }
    const session = await request.get(`/api/session?id=${encodeURIComponent(documentId)}`);
    try {
      expect(session.status()).toBe(400);
      expect(await session.json()).toEqual({ error: 'document not found' });
    } finally { await session.dispose(); }
    closed.push({ documentId, alreadyClosed, sessionGone: true });
  }
  return closed;
}

export async function waitForOwnedScratchCleanup(root, timeoutMs = 10000) {
  const report = { root, startedTimeMs: performance.now(), observations: [] };
  for (;;) {
    const entries = await readdir(root);
    const timeMs = performance.now();
    report.observations.push({ timeMs, entries });
    if (!entries.length) return { ...report, completedTimeMs: timeMs, empty: true };
    if (timeMs - report.startedTimeMs >= timeoutMs) {
      const error = new Error('Owned scratch did not drain before memory observation ended');
      error.scratchDrain = report;
      throw error;
    }
    await delay(25);
  }
}

export async function boundedJSON(response, maximumBytes, transport) {
  expect(response.ok()).toBe(true);
  const body = await response.body();
  const data = JSON.parse(body.toString());
  expect(body.length).toBeLessThanOrEqual(maximumBytes);
  const hasOffsets = value => value && typeof value === 'object' &&
    (Object.hasOwn(value, 'offsets') || Object.values(value).some(hasOffsets));
  expect(Boolean(hasOffsets(data)), 'full offsets must never be transported').toBe(false);
  transport.push({ route: new URL(response.url()).pathname, bytes: body.length, maximumBytes });
  return data;
}

export async function readStatus(request, id, transport = []) {
  const response = await request.get(`/api/index-status?id=${id}`);
  try { return await boundedJSON(response, 16 * 1024, transport); }
  finally { await response.dispose(); }
}

export async function waitForReady(request, id, transport = []) {
  const started = performance.now();
  let status;
  do {
    status = await readStatus(request, id, transport);
    if (status.state === 'ready') return status;
    expect(['queued', 'indexing'], JSON.stringify(status)).toContain(status.state);
    await delay(25);
  } while (performance.now() - started < 30_000);
  throw new Error(`Index did not finish: ${JSON.stringify(status)}`);
}

export const expectedGeneratedRow = (row, columns) => Array.from({ length: columns }, (_, col) => {
  if (col === 0) return String(row + 1);
  if (col % 4 === 0) return ((row + 1) * (col + 3) / 7).toFixed(2);
  if (col % 4 === 1) return `segment_${row % 12}`;
  if (col % 4 === 2) return `2026-05-${String(row % 28 + 1).padStart(2, '0')}`;
  return `note row ${row + 1} col ${col + 1}`;
});

export function verifyFixtureMetadata(opened, shape) {
  const metadata = opened.document.metadata;
  expect(metadata.sizeBytes).toBe(shape.bytes);
  expect(metadata.encoding.name).toBe('utf-8');
  expect(metadata.encoding.hasBom).toBe(false);
  expect(metadata.lineEnding.name).toBe('lf');
  expect(metadata.dialect.delimiter).toBe(44);
  expect(metadata.dialect.hasHeader).toBe(true);
  expect(metadata.dialect.estimatedColumns).toBe(shape.columns);
  return metadata;
}

export async function verifiedWindows(request, opened, shape) {
  verifyFixtureMetadata(opened, shape);
  const windows = [];
  for (const start of [0, Math.floor(shape.rows / 2), shape.rows - 160]) {
    const began = performance.now();
    const response = await request.get(`/api/window?id=${opened.documentId}&generation=${opened.largeRead.generation}&start=${start + 1}&count=160`);
    expect(response.ok()).toBe(true);
    const result = await response.json();
    const durationMs = performance.now() - began;
    await response.dispose();
    expect(result.generation).toBe(opened.largeRead.generation);
    expect(result.pending).toBe(false);
    expect(result.totalRowsFinal).toBe(true);
    expect(result.rows).toHaveLength(160);
    expect(result.sourceRows).toEqual(Array.from({ length: 160 }, (_, index) => start + index + 1));
    expect(result.rows).toEqual(Array.from({ length: 160 }, (_, index) => expectedGeneratedRow(start + index, shape.columns)));
    windows.push({ start, count: 160, durationMs, verifiedCells: 160 * shape.columns, first: result.rows[0], last: result.rows.at(-1) });
  }
  return windows;
}

export async function pageRenderer(browser, page, tracePath) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const marker = `opencsv-renderer-${process.pid}-${Date.now()}`;
    await cdp.send('Tracing.start', { categories: 'blink.user_timing', transferMode: 'ReturnAsStream' });
    await page.evaluate(name => { performance.mark(name); performance.clearMarks(name); }, marker);
    const completed = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    const { stream } = await completed;
    let trace = '';
    try {
      for (;;) {
        const chunk = await cdp.send('IO.read', { handle: stream });
        trace += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString() : chunk.data;
        if (chunk.eof) break;
      }
    } finally { await cdp.send('IO.close', { handle: stream }); }
    await writeFile(tracePath, trace);
    const pids = [...new Set(JSON.parse(trace).traceEvents.filter(event => event.name === marker).map(event => event.pid))];
    expect(pids, 'the current page user-timing marker must identify one real renderer').toHaveLength(1);
    const system = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await system.send('SystemInfo.getProcessInfo');
      expect(processInfo.some(process => process.type === 'renderer' && process.id === pids[0])).toBe(true);
    } finally { await system.detach(); }
    return { pid: pids[0], marker, tracePath };
  } finally { await cdp.detach(); }
}

export async function startMemorySampling(page, server, rendererPid, intervalMs = 25, { kernelHighwater = false } = {}) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const began = performance.now();
  let native, highwater;
  try {
    native = await startRSSSampler(server.pid, rendererPid, intervalMs);
    if (kernelHighwater) highwater = await startHighwaterObserver([server.pid, rendererPid], intervalMs);
  } catch (error) {
    try { await native?.stop(); } finally { await cdp.detach(); }
    throw error;
  }
  const samples = native.samples;
  const heapSamples = [];
  const sampleHeap = async () => {
    const started = performance.now();
    const [metrics, response] = await Promise.all([
      cdp.send('Performance.getMetrics'),
      fetch(`${server.url}/api/debug/memory`, { signal: AbortSignal.timeout(5000) }),
    ]);
    if (!response.ok) throw new Error(`Memory diagnostics failed: ${response.status}`);
    const go = await response.json();
    const jsHeapBytes = metrics.metrics.find(metric => metric.name === 'JSHeapUsedSize')?.value;
    for (const value of [jsHeapBytes, go.heapAllocBytes]) {
      if (!Number.isFinite(value) || value <= 0) throw new Error('Missing actual heap memory sample');
    }
    heapSamples.push({ timeMs: performance.now() - began, wallTimeMs: Date.now(), durationMs: performance.now() - started, jsHeapBytes, go });
  };
  try { await sampleHeap(); }
  catch (error) {
    try { await native.stop(); } finally {
      try { await highwater?.stop(); } finally { await cdp.detach(); }
    }
    throw error;
  }
  let stopped = false;
  let failure;
  // Native timestamps keep RSS measurement independent of renderer/Node stalls.
  const loop = (async () => {
    while (!stopped) {
      await delay(50);
      if (!stopped) await sampleHeap();
    }
  })().catch(error => { failure = error; });
  return {
    stop: async () => {
      stopped = true;
      let sampler, kernel, kernelFailure;
      try {
        // Keep RSS running until any final heap query is drained, then join it.
        await loop;
        if (failure) throw failure;
        await sampleHeap();
      } finally {
        try { sampler = await native.stop(); } finally {
          try { kernel = await highwater?.stop(); }
          catch (error) { kernelFailure = error; kernel = error.highwaterReport; }
          finally { await cdp.detach(); }
        }
      }
      const peak = key => samples.reduce((max, sample) => Math.max(max, sample[key]), 0);
      const gaps = samples.slice(1).map((sample, index) => sample.timeMs - samples[index].timeMs);
      const report = {
        serverPid: server.pid, rendererPid, intervalMs, samples, heapSamples,
        ...sampler, rssSource: 'macOS proc_pidinfo(PROC_PIDTASKINFO).pti_resident_size',
        maxIntervalMs: gaps.reduce((max, gap) => Math.max(max, gap), 0), maxSampleDurationMs: peak('durationMs'),
        idle: samples[0], idleHeap: heapSamples[0], heapIntervalMs: 50,
        peakServerRSSKiB: peak('serverRSSKiB'), peakRendererRSSKiB: peak('rendererRSSKiB'),
        serverIncreaseBytes: (peak('serverRSSKiB') - samples[0].serverRSSKiB) * 1024,
        rendererIncreaseBytes: (peak('rendererRSSKiB') - samples[0].rendererRSSKiB) * 1024,
        peakJSHeapBytes: Math.max(...heapSamples.map(sample => sample.jsHeapBytes)),
        peakGoHeapBytes: Math.max(...heapSamples.map(sample => sample.go.heapAllocBytes)),
        maxHeapIntervalMs: Math.max(...heapSamples.slice(1).map((sample, index) => sample.timeMs - heapSamples[index].timeMs)),
        forcedGC: false,
      };
      if (highwater) {
        report.kernelHighwater = kernel ?? { samples: highwater.samples };
        try {
          if (kernelFailure) throw kernelFailure;
          report.kernelHighwater = summarizeHighwater(kernel, report.idle, server.pid, rendererPid);
          for (const name of ['server', 'renderer']) {
            const sampledPeak = name === 'server' ? report.peakServerRSSKiB : report.peakRendererRSSKiB;
            expect(report.kernelHighwater[`${name}PeakBytes`]).toBeGreaterThanOrEqual(sampledPeak * 1024);
          }
        } catch (error) { report.kernelHighwaterError = String(error); }
      }
      return report;
    },
  };
}

export async function memoryWorkload(page, request, shape, smallPath, windowCount) {
  const transport = [];
  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/open');
  const opened = await openFile(page, shape.path);
  const metadata = verifyFixtureMetadata(opened, shape);
  await boundedJSON(await response, 1024 ** 2, transport);
  const small = await openFile(page, smallPath);
  await editCell(page, 0, 1, 'usable during indexing');
  const final = await waitForReady(request, opened.documentId, transport);
  expect(final.indexedRows).toBe(shape.rows + 1);
  expect(final.totalRowsFinal).toBe(true);
  const session = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session');
  await page.locator(`.file-tab-row[data-document-id="${opened.documentId}"] .file-button`).click();
  await boundedJSON(await session, 1024 ** 2, transport);
  await expect.poll(async () => (await snapshot(page)).documentId).toBe(opened.documentId);
  const counts = [];
  const stride = Math.floor((shape.rows - 160) / windowCount);
  expect(stride).toBeGreaterThan(160);
  for (let i = 1; i <= windowCount; i++) {
    const row = i * stride;
    await page.locator('#largeReadRowInput').fill(String(row + 1));
    await page.locator('#largeReadRowInput').press('Enter');
    await expect.poll(async () => (await snapshot(page, [row])).records[0].values?.[0]).toBe(String(row + 1));
    const state = await snapshot(page, [row]);
    expect(state.records[0].values).toEqual(expectedGeneratedRow(row, shape.columns));
    expect(state.records[0].source).toBe(row + 1);
    counts.push(state.cacheRows);
  }
  await readStatus(request, opened.documentId, transport);
  expect(await page.locator('.file-tab-row[data-document-id]').count()).toBe(2);
  return { metadata, transport, counts, maxCachedRows: Math.max(...counts), final, documentIds: [opened.documentId, small.documentId] };
}

export async function sourceDescriptors(server, path) {
  const { stdout } = await execute('/usr/sbin/lsof', ['-Fn', '-p', String(server.pid)]);
  return stdout.split('\n').filter(line => line === `n${path}`).length;
}
