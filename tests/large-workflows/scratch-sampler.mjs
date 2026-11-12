import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export async function readScratchUsage(root) {
  const usage = { logicalBytes: 0, allocatedBytes: 0, spillBytes: 0, files: 0 };
  async function visit(path, inSpill = false) {
    let info;
    try { info = await lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (info.isSymbolicLink()) throw new Error(`Unexpected symlink in owned scratch: ${path}`);
    if (info.isDirectory()) {
      let entries;
      try { entries = await readdir(path); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const name of entries) await visit(join(path, name), inSpill || name === 'spill');
    } else if (info.isFile()) {
      usage.logicalBytes += info.size;
      usage.allocatedBytes += info.blocks * 512;
      if (inSpill) usage.spillBytes += info.size;
      usage.files++;
    } else throw new Error(`Unexpected file type in owned scratch: ${path}`);
  }
  await visit(root);
  return usage;
}

export async function startScratchSampler(root, intervalMs = 250) {
  const samples = [];
  const began = performance.now();
  let timer;
  let pending;
  let failure;
  let stopped = false;
  async function sample() {
    const started = performance.now();
    const usage = await readScratchUsage(root);
    samples.push({ timeMs: started - began, durationMs: performance.now() - started, ...usage });
  }
  function schedule() {
    timer = setTimeout(() => {
      pending = sample().catch(error => { failure = error; }).finally(() => {
        if (!stopped && !failure) schedule();
      });
    }, intervalMs);
  }
  await sample();
  schedule();
  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await pending;
      try { await sample(); } catch (error) { failure ||= error; }
      return {
        root, intervalMs, valid: !failure, error: failure?.message,
        scope: 'owned per-run TMPDIR and engine cache; all regular files and sidecars, no symlink traversal; sampled peaks are lower bounds, not a proven exact high-water mark',
        peakSampledLogicalBytes: samples.reduce((peak, item) => Math.max(peak, item.logicalBytes), 0),
        peakSampledAllocatedBytes: samples.reduce((peak, item) => Math.max(peak, item.allocatedBytes), 0),
        peakSampledSpillBytes: samples.reduce((peak, item) => Math.max(peak, item.spillBytes), 0),
        maximumGapMs: samples.reduce((gap, item, index) => index ? Math.max(gap, item.timeMs - samples[index - 1].timeMs) : gap, 0),
        afterClose: samples.at(-1), samples,
      };
    },
  };
}
