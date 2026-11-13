import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, relative, resolve } from 'node:path';
import { createStorageEnvelope } from './storage-envelope.mjs';
import { preparationFaultWorkload, preparationFaultBudget } from './preparation-fault-workload.mjs';

const [id] = process.argv.slice(2), workload = preparationFaultWorkload(id);
assert.equal(process.env.OPENCSV_TEST_MODE, 'background');
const run = process.env.ALPHA_RUN;
assert.match(run ?? '', /^[a-zA-Z0-9_-]+$/, 'a unique ALPHA_RUN is required');
for (const suffix of ['storage-envelope.json', 'ui-results.json'])
  assert.equal(fs.existsSync(`.cache/alpha/${run}-${suffix}`), false, 'use a fresh run name');
const envelope = createStorageEnvelope('.cache/large-workflows', preparationFaultBudget(), { filesystem: 'exfat' });
const report = envelope.report;
report.workload = workload;
report.implementation = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
report.worktree = execFileSync('git', ['status', '--short'], { encoding: 'utf8' });
report.toolSHA256 = Object.fromEntries(['storage-envelope.mjs', 'storage-capabilities.c',
  'preparation-fault-workload.mjs', 'run-preparation-fault-envelope.mjs'].map(name => {
  const path = `tests/large-workflows/${name}`;
  return [path, createHash('sha256').update(fs.readFileSync(path)).digest('hex')];
}));
try {
  const child = spawn(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test',
    `--project=${workload.project}`, '--grep', workload.grep],
  { stdio: 'inherit', env: { ...process.env, OPENCSV_WORKFLOW_SCRATCH_PARENT: envelope.work } });
  report.runnerPid = child.pid;
  const [code, signal] = await once(child, 'close');
  report.runnerExit = { code, signal };
  const after = envelope.observe('after-workload');
  assert.equal(after.observedUsedBytes, report.observations[0].observedUsedBytes,
    'owned storage must return to its pre-workload baseline');
  assert.equal(code, 0, 'the complete preparation fault test must pass');
  assert.equal(signal, null);
  const results = JSON.parse(fs.readFileSync(`.cache/alpha/${run}-ui-results.json`));
  assert.equal(results.stats.expected, 1);
  for (const key of ['unexpected', 'skipped', 'flaky']) assert.equal(results.stats[key], 0);
  assert.deepEqual(results.errors, []);
  const flatten = suite => [...suite.specs ?? [], ...(suite.suites ?? []).flatMap(flatten)];
  const cases = flatten(results); assert.equal(cases.length, 1); assert.equal(cases[0].title, workload.title);
  assert.equal(cases[0].tests.length, 1); assert.equal(cases[0].tests[0].results.length, 1);
  const result = cases[0].tests[0].results[0];
  assert.equal(result.status, 'passed'); assert.equal(result.retry, 0);
  const attachments = result.attachments.filter(item => item.name === 'preparation-storage');
  assert.equal(attachments.length, 1);
  const evidence = JSON.parse(fs.readFileSync(attachments[0].path));
  const childPath = relative(envelope.work, evidence.scratch);
  assert.ok(childPath && !isAbsolute(childPath) && childPath !== '..' && !childPath.startsWith('../'));
  assert.equal(evidence.completed, true); assert.equal(evidence.error, undefined);
  assert.equal(evidence.title, workload.title); assert.equal(evidence.storageEnvelopeParent, envelope.work);
  assert.equal(evidence.scratchFilesystemDevice, report.observations[0].filesystemDevice);
  assert.deepEqual(evidence.serverScratchEnvironment, { TMPDIR: evidence.scratch, SQLITE_TMPDIR: evidence.scratch });
  report.containment = { reportPath: attachments[0].path, root: evidence.scratch,
    parent: evidence.storageEnvelopeParent, filesystemDevice: evidence.scratchFilesystemDevice };
  report.workflowPassed = true;
} catch (error) { report.error = error.stack; process.exitCode = 1; }
finally {
  try { envelope.close(); } catch (error) { report.cleanupError = error.stack; process.exitCode = 1; }
  fs.writeFileSync(`.cache/alpha/${run}-storage-envelope.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ id, workflowPassed: report.workflowPassed ?? false,
    logicalUpperBoundBytes: report.observations[0]?.logicalUpperBoundBytes, limitBytes: report.limitBytes,
    detached: report.detached ?? false, rootRemoved: report.rootRemoved ?? false, error: report.error }));
}
