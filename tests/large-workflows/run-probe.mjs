import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rmdir, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { startRSSSampler } from '../ui/rss-sampler.mjs';
import { startScratchSampler } from './scratch-sampler.mjs';

const root = resolve('.cache/large-workflows');
await mkdir(root, { recursive: true });
const engine = process.env.WORKFLOW_ENGINE || 'sqlite';
if (!['sqlite', 'duckdb', 'native'].includes(engine)) throw new Error(`Unknown probe engine: ${engine}`);
const binary = resolve(root, engine === 'duckdb' ? 'duckdb-probe' : 'workflow-probe');
const buildArgs = engine === 'duckdb'
  ? ['-C', 'experiments/duckdb', 'build', '-o', binary, '.']
  : ['build', '-o', binary, './tests/large-workflows'];
const implementation = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const worktree = execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim();
const sourcePaths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
  'go.mod', 'go.sum', 'cmd/opencsv/main.go', 'cmd/opencsv/default.pgo', 'internal/appruntime', 'pkg/queryview', 'pkg/xlsx', 'pkg/csvcore', 'pkg/document', 'pkg/bytesource', 'internal/workflowprobe', 'experiments/duckdb',
  'tests/large-workflows', 'tests/ui/rss-sampler.mjs', 'tests/ui/rss-sampler.c'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const sourceHashes = {};
for (const path of [...new Set(sourcePaths)].sort()) {
  sourceHashes[path] = createHash('sha256').update(await readFile(path)).digest('hex');
}
execFileSync('go', buildArgs, { stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
const binaryBytes = (await stat(binary)).size;
const buildInfo = execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' });
const scratchRoot = await mkdtemp(resolve(root, 'probe-scratch-'));
const child = spawn(binary, ['-cache', scratchRoot, '-wait', ...(engine === 'native' ? ['-engine', 'native'] : []), ...process.argv.slice(2)],
  { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TMPDIR: scratchRoot } });
const exit = once(child, 'exit');
let sampler;
let result;
let failure;
let runtime;
let sampling;
let scratchSampler;
let scratchSampling;
const events = [];
try {
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    events.push(event);
    process.stdout.write(`${line}\n`);
    if (event.phase === 'ready') {
      runtime = event;
      // Both channels sample the same backend process; this is not renderer evidence.
      sampler = await startRSSSampler(child.pid, child.pid, 25);
      scratchSampler = await startScratchSampler(scratchRoot);
      child.stdin.write('\n');
    }
    if (event.phase === 'failed') throw new Error(event.error);
    if (event.phase === 'complete') {
      result = event;
      break;
    }
  }
} catch (error) {
  failure = error;
} finally {
  if (sampler) {
    const samples = sampler.samples;
    let ownership;
    let sampleError;
    try { ownership = await sampler.stop(); }
    catch (error) { sampleError = error.message; failure ||= error; }
    const peakRSSKiB = samples.reduce((peak, sample) => Math.max(peak, sample.serverRSSKiB), 0);
    const maximumGapMs = samples.reduce((gap, sample, index) => index ? Math.max(gap, sample.timeMs - samples[index - 1].timeMs) : gap, 0);
    sampling = { ...ownership, valid: !sampleError, error: sampleError, intervalMs: 25, maximumGapMs,
      idleRSSKiB: samples[0]?.serverRSSKiB, peakRSSKiB,
      increaseRSSKiB: samples.length ? peakRSSKiB - samples[0].serverRSSKiB : null, samples };
  }
  if (result && child.exitCode === null) child.stdin.end('\n');
  else if (child.exitCode === null) child.kill('SIGTERM');
  try {
    const [code, signal] = await exit;
    if (code !== 0) failure ||= new Error(`Probe exited ${code}/${signal}`);
  } catch (error) { failure ||= error; }
  if (scratchSampler) {
    scratchSampling = await scratchSampler.stop();
    if (!scratchSampling.valid) failure ||= new Error(scratchSampling.error);
  }
  try { await rmdir(scratchRoot); }
  catch (error) {
    if (error.code !== 'ENOTEMPTY') failure ||= error;
    // Nonempty owned scratch is retained for diagnosis, never silently discarded.
  }
}
if (!result) failure ||= new Error('No probe result');
result = { ...result, phase: failure ? 'failed' : 'complete', acceptance: false, error: failure?.message,
  recordedAt: new Date().toISOString(), platform: process.platform, implementation, worktree, sourceHashes,
  binaryBytes, buildInfo, runtime, sampler: sampling, scratchSampling, events };
const name = (process.env.WORKFLOW_RUN || `sort-${result.keys ?? 'failed'}`).replace(/[^a-zA-Z0-9_-]/g, '_');
await writeFile(resolve(root, `${name}.json`), JSON.stringify(result, null, 2));
if (failure) throw failure;
process.stdout.write(JSON.stringify({ totalMs: result.totalMs, prepareMs: result.prepareMs, sealMs: result.sealMs,
  peakRSSMiB: result.sampler.peakRSSKiB / 1024, maximumRSSGapMs: result.sampler.maximumGapMs, acceptance: false }) + '\n');
