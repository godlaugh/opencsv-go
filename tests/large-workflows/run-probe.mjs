import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { startRSSSampler } from '../ui/rss-sampler.mjs';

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
  'go.mod', 'go.sum', 'pkg/queryview', 'pkg/xlsx', 'pkg/csvcore', 'pkg/document', 'pkg/bytesource', 'internal/workflowprobe', 'experiments/duckdb',
  'tests/large-workflows', 'tests/ui/rss-sampler.mjs', 'tests/ui/rss-sampler.c'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const sourceHashes = {};
for (const path of [...new Set(sourcePaths)].sort()) {
  sourceHashes[path] = createHash('sha256').update(await readFile(path)).digest('hex');
}
execFileSync('go', buildArgs, { stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') } });
const binaryBytes = (await stat(binary)).size;
const buildInfo = execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' });
const child = spawn(binary, ['-cache', root, '-wait', ...(engine === 'native' ? ['-engine', 'native'] : []), ...process.argv.slice(2)], { stdio: ['pipe', 'pipe', 'inherit'] });
const exit = once(child, 'exit');
let sampler;
let result;
let failure;
let runtime;
try {
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    process.stdout.write(`${line}\n`);
    if (event.phase === 'ready') {
      runtime = event;
      // Both channels sample the same backend process; this is not renderer evidence.
      sampler = await startRSSSampler(child.pid, child.pid, 25);
      child.stdin.write('\n');
    }
    if (event.phase === 'failed') throw new Error(event.error);
    if (event.phase === 'complete') {
      const ownership = await sampler.stop();
      const samples = sampler.samples;
      sampler = null;
      const peakRSSKiB = Math.max(...samples.map(sample => sample.serverRSSKiB));
      const gaps = samples.slice(1).map((sample, index) => sample.timeMs - samples[index].timeMs);
      result = { ...event, recordedAt: new Date().toISOString(), platform: process.platform,
        implementation, worktree, sourceHashes, binaryBytes, buildInfo, runtime,
        sampler: { ...ownership, intervalMs: 25, maximumGapMs: Math.max(...gaps), idleRSSKiB: samples[0].serverRSSKiB, peakRSSKiB,
          increaseRSSKiB: peakRSSKiB - samples[0].serverRSSKiB, samples } };
      const name = (process.env.WORKFLOW_RUN || `sort-${event.keys}`).replace(/[^a-zA-Z0-9_-]/g, '_');
      await writeFile(resolve(root, `${name}.json`), JSON.stringify(result, null, 2));
      child.stdin.end('\n');
    }
  }
} catch (error) {
  failure = error;
} finally {
  if (sampler) await sampler.stop();
  if (!result && child.exitCode === null) child.kill('SIGTERM');
  const [code] = await exit;
  if (code !== 0) failure ||= new Error(`Probe exited ${code}`);
}
if (failure) throw failure;
if (!result) throw new Error('No probe result');
process.stdout.write(JSON.stringify({ totalMs: result.totalMs, prepareMs: result.prepareMs, sealMs: result.sealMs,
  peakRSSMiB: result.sampler.peakRSSKiB / 1024, maximumRSSGapMs: result.sampler.maximumGapMs, acceptance: false }) + '\n');
