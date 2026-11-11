import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

let executable;
export function buildRSSSampler() {
  if (process.platform !== 'darwin') throw new Error('This reference RSS sampler requires macOS.');
  if (!executable) {
    mkdirSync('.cache/alpha', { recursive: true });
    const output = resolve('.cache/alpha/rss-sampler');
    execFileSync('cc', ['-Wall', '-Wextra', '-Werror', '-O2', resolve('tests/ui/rss-sampler.c'), '-o', output]);
    executable = output;
  }
  return executable;
}

export async function startRSSSampler(serverPid, rendererPid, intervalMs) {
  const child = spawn(buildRSSSampler(), [String(serverPid), String(rendererPid), String(intervalMs)]);
  const samples = [];
  let stopping = false;
  let failure;
  let stderr = '';
  let resolveFirst;
  let rejectFirst;
  const first = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  child.stderr.on('data', data => { stderr += data; });
  child.on('error', error => { failure = error; rejectFirst(error); });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const sample = JSON.parse(line);
      if (sample.serverPid !== serverPid || sample.rendererPid !== rendererPid ||
          ![sample.serverRSSKiB, sample.rendererRSSKiB, sample.wallTimeMs].every(value => Number.isFinite(value) && value > 0) ||
          ![sample.timeMs, sample.durationMs].every(value => Number.isFinite(value) && value >= 0) ||
          (samples.length && sample.timeMs <= samples.at(-1).timeMs)) {
        throw new Error('Invalid native RSS sample');
      }
      samples.push(sample);
      resolveFirst();
    } catch (error) { failure = error; rejectFirst(error); child.kill('SIGTERM'); }
  });
  const closed = new Promise(resolve => child.on('close', (code, signal) => {
    if (!stopping || code !== 0 || signal) failure ||= new Error(`RSS sampler exited: ${code}/${signal}: ${stderr}`);
    if (!samples.length) rejectFirst(failure || new Error('RSS sampler returned no samples'));
    resolve();
  }));
  const timeout = setTimeout(() => rejectFirst(new Error('RSS sampler startup timed out')), 5000);
  try { await first; }
  catch (error) { child.kill('SIGTERM'); await closed; throw error; }
  finally { clearTimeout(timeout); }
  return {
    samples,
    stop: async () => {
      stopping = true;
      child.kill('SIGTERM');
      await closed;
      if (failure) throw failure;
      return { samplerPid: child.pid, samplerExitCode: child.exitCode };
    },
  };
}
