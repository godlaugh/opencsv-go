import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { performanceFixtures, searchActions, filterActions, sortActions } from './performance-oracle.mjs';
import { storageBudget, createStorageEnvelope } from './storage-envelope.mjs';

const [label, method, action, repetition = '1'] = process.argv.slice(2);
const spec = performanceFixtures.find(spec => spec.label === label);
assert.ok(spec && ['path', 'chooser'].includes(method));
assert.ok([...searchActions, ...filterActions, ...sortActions].includes(action));
assert.match(repetition, /^[123]$/);
assert.equal(process.env.OPENCSV_TEST_MODE, 'background');
assert.match(process.env.ALPHA_RUN ?? '', /^[a-zA-Z0-9_-]+$/);
const run = process.env.ALPHA_RUN;
assert.equal(fs.existsSync(`.cache/alpha/${run}-ui-results.json`), false, 'use a new artifact run name');
const filesystem = process.env.OPENCSV_STORAGE_FILESYSTEM ?? 'apfs';
const envelope = createStorageEnvelope('.cache/large-workflows', storageBudget(spec), { filesystem });
const report = envelope.report;
report.fixture = spec;
report.method = method;
report.action = action;
report.repetition = Number(repetition);
report.implementation = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
report.worktree = execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim();
report.toolSHA256 = Object.fromEntries(['storage-envelope.mjs', 'run-storage-envelope.mjs', 'storage-capabilities.c'].map(name => {
  const path = `tests/large-workflows/${name}`;
  return [path, createHash('sha256').update(fs.readFileSync(path)).digest('hex')];
}));
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
try {
  const child = spawn(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test',
    '--project=large-workflows-perf', '--grep', `${escape(label)} ${method} ${action} first use run ${repetition}$`],
  { stdio: 'inherit', env: { ...process.env, OPENCSV_WORKFLOW_SCRATCH_PARENT: envelope.work } });
  report.runnerPid = child.pid;
  const [code, signal] = await once(child, 'exit');
  report.runnerExit = { code, signal };
  envelope.observe('after-workload');
  assert.equal(code, 0, 'the selected complete workflow must pass');
  const results = JSON.parse(fs.readFileSync(`.cache/alpha/${run}-ui-results.json`));
  assert.equal(results.stats.expected, 1);
  for (const key of ['unexpected', 'skipped', 'flaky']) assert.equal(results.stats[key], 0);
  report.workflowPassed = true;
} catch (error) { report.error = error.stack; process.exitCode = 1; }
finally {
  try { envelope.close(); } catch (error) { report.cleanupError = error.stack; process.exitCode = 1; }
  fs.writeFileSync(`.cache/alpha/${run}-storage-envelope.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ fixture: label, method, action, workflowPassed: report.workflowPassed ?? false,
    allocatedUpperBoundBytes: report.observations[0].allocatedUpperBoundBytes, limitBytes: report.limitBytes,
    logicalUpperBoundBytes: report.observations[0].logicalUpperBoundBytes, filesystem,
    detached: report.detached, rootRemoved: report.rootRemoved, error: report.error, cleanupError: report.cleanupError }));
}
