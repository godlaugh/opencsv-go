import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { resolve, relative, isAbsolute } from 'node:path';
import { storageBudget, createStorageEnvelope } from './storage-envelope.mjs';
import { storageWorkload } from './storage-workload.mjs';
import { nativeFaultScenarios } from './native-fault-scenarios.mjs';

const [label, method, action, repetition = '1'] = process.argv.slice(2);
const workload = storageWorkload(label, method, action, repetition);
const { spec } = workload;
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
report.repetition = workload.repetition;
report.workloadKind = workload.kind;
report.project = workload.project;
report.testTitle = workload.title;
report.implementation = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
report.worktree = execFileSync('git', ['status', '--short'], { encoding: 'utf8' }).trim();
report.toolSHA256 = Object.fromEntries(['storage-envelope.mjs', 'storage-workload.mjs', 'run-storage-envelope.mjs', 'storage-capabilities.c',
  'native-storage-oracle.mjs', 'native-storage-manifests.json', 'native-fault-scenarios.mjs'].map(name => {
  const path = `tests/large-workflows/${name}`;
  return [path, createHash('sha256').update(fs.readFileSync(path)).digest('hex')];
}));
try {
  const child = spawn(process.execPath, [resolve('node_modules/@playwright/test/cli.js'), 'test',
    `--project=${workload.project}`, '--grep', workload.grep],
  { stdio: 'inherit', env: { ...process.env, OPENCSV_WORKFLOW_SCRATCH_PARENT: envelope.work } });
  report.runnerPid = child.pid;
  const [code, signal] = await once(child, 'exit');
  report.runnerExit = { code, signal };
  envelope.observe('after-workload');
  assert.equal(code, 0, 'the selected complete workflow must pass');
  const results = JSON.parse(fs.readFileSync(`.cache/alpha/${run}-ui-results.json`));
  assert.equal(results.stats.expected, 1);
  for (const key of ['unexpected', 'skipped', 'flaky']) assert.equal(results.stats[key], 0);
  assert.deepEqual(results.errors, []);
  const flatten = suite => [...suite.specs ?? [], ...(suite.suites ?? []).flatMap(flatten)];
  const cases = flatten(results);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].title, workload.title);
  if (workload.kind === 'lifecycle') {
    const results = cases[0].tests.flatMap(test => test.results);
    assert.equal(results.length, 1);
    const attachments = results[0].attachments.filter(item => item.name === 'workflow-lifecycle');
    assert.equal(attachments.length, 1);
    const lifecycle = JSON.parse(fs.readFileSync(attachments[0].path));
    const childPath = relative(envelope.work, lifecycle.root);
    assert.ok(childPath && !isAbsolute(childPath) && childPath !== '..' && !childPath.startsWith('../'));
    assert.equal(lifecycle.storageEnvelopeParent, envelope.work);
    assert.equal(lifecycle.scratchFilesystemDevice, report.observations[0].filesystemDevice);
    assert.deepEqual(lifecycle.serverScratchEnvironment, { TMPDIR: lifecycle.root, SQLITE_TMPDIR: lifecycle.root });
    assert.equal(lifecycle.complete, true);
    assert.deepEqual(lifecycle.cleanupErrors, []);
    report.lifecycleContainment = { reportPath: attachments[0].path, root: lifecycle.root,
      parent: lifecycle.storageEnvelopeParent, filesystemDevice: lifecycle.scratchFilesystemDevice,
      serverScratchEnvironment: lifecycle.serverScratchEnvironment };
  }
  if (workload.kind === 'cancellation') {
    const results = cases[0].tests.flatMap(test => test.results);
    assert.equal(results.length, 1);
    const name = `${label}-${method}-${action.slice('cancel-'.length)}-cancel-${workload.repetition}`;
    const attachments = results[0].attachments.filter(item => item.name === name);
    assert.equal(attachments.length, 1);
    const reportPath = `.cache/alpha/${run}-${name}.json`;
    const cancellation = JSON.parse(fs.readFileSync(reportPath));
    assert.deepEqual(JSON.parse(Buffer.from(attachments[0].body, 'base64').toString()), cancellation);
    const childPath = relative(envelope.work, cancellation.scratchRoot);
    assert.ok(childPath && !isAbsolute(childPath) && childPath !== '..' && !childPath.startsWith('../'));
    assert.equal(cancellation.storageEnvelopeParent, envelope.work);
    assert.equal(cancellation.scratchFilesystemDevice, report.observations[0].filesystemDevice);
    assert.deepEqual(cancellation.serverScratchEnvironment, { TMPDIR: cancellation.scratchRoot, SQLITE_TMPDIR: cancellation.scratchRoot });
    assert.equal(cancellation.complete, true);
    assert.equal(cancellation.cancellationPassed, true);
    assert.deepEqual(cancellation.cleanupErrors, []);
    assert.deepEqual(cancellation.transportErrors, []);
    report.cancellationContainment = { reportPath, root: cancellation.scratchRoot,
      parent: cancellation.storageEnvelopeParent, filesystemDevice: cancellation.scratchFilesystemDevice,
      serverScratchEnvironment: cancellation.serverScratchEnvironment };
  }
  if (workload.kind === 'native-recovery') {
    const results = cases[0].tests.flatMap(test => test.results);
    assert.equal(results.length, 1);
    const attachments = results[0].attachments.filter(item => item.name === 'native-storage-integration');
    assert.equal(attachments.length, 1);
    const recovery = JSON.parse(fs.readFileSync(attachments[0].path));
    const childPath = relative(envelope.work, recovery.scratch);
    assert.ok(childPath && !isAbsolute(childPath) && childPath !== '..' && !childPath.startsWith('../'));
    assert.equal(recovery.storageEnvelopeParent, envelope.work);
    assert.equal(recovery.scratchFilesystemDevice, report.observations[0].filesystemDevice);
    assert.deepEqual(recovery.serverScratchEnvironment, { TMPDIR: recovery.scratch, SQLITE_TMPDIR: recovery.scratch });
    assert.deepEqual(recovery.fixture, spec);
    assert.equal(recovery.completed, true);
    assert.equal(recovery.sourceUnchanged, true);
    assert.equal(recovery.error, undefined);
    report.recoveryContainment = { reportPath: attachments[0].path, root: recovery.scratch,
      parent: recovery.storageEnvelopeParent, filesystemDevice: recovery.scratchFilesystemDevice,
      serverScratchEnvironment: recovery.serverScratchEnvironment };
  }
  if (workload.kind === 'native-faults') {
    const results = cases[0].tests.flatMap(test => test.results);
    assert.equal(results.length, 1);
    const attachments = results[0].attachments.filter(item => item.name === 'native-fault-integration');
    assert.equal(attachments.length, 1);
    const fault = JSON.parse(fs.readFileSync(attachments[0].path));
    const childPath = relative(envelope.work, fault.scratch);
    assert.ok(childPath && !isAbsolute(childPath) && childPath !== '..' && !childPath.startsWith('../'));
    assert.equal(fault.storageEnvelopeParent, envelope.work);
    assert.equal(fault.scratchFilesystemDevice, report.observations[0].filesystemDevice);
    assert.deepEqual(fault.serverScratchEnvironment, { TMPDIR: fault.scratch, SQLITE_TMPDIR: fault.scratch });
    assert.deepEqual(fault.fixture, spec);
    const scenario = action === 'native-permission-faults' ? 'bounded-permissions' : 'bounded-writes';
    assert.deepEqual(fault.scenario, nativeFaultScenarios.find(item => item.name === scenario));
    assert.equal(fault.completed, true);
    assert.equal(fault.sourceUnchanged, true);
    assert.equal(fault.error, undefined);
    report.faultContainment = { reportPath: attachments[0].path, root: fault.scratch,
      parent: fault.storageEnvelopeParent, filesystemDevice: fault.scratchFilesystemDevice,
      serverScratchEnvironment: fault.serverScratchEnvironment };
  }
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
