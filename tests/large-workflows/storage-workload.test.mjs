import test from 'node:test';
import assert from 'node:assert/strict';
import { storageWorkload } from './storage-workload.mjs';
import { performanceFixtures, searchActions, filterActions, sortActions } from './performance-oracle.mjs';
import { lifecycleFixtures } from './lifecycle-oracle.mjs';
import { storageBudget } from './storage-envelope.mjs';
import { cancellationWorkloads } from './cancellation-workloads.mjs';
import { nativeStorageFixtures, nativeStorageRow } from './native-storage-oracle.mjs';
import { createHash } from 'node:crypto';
import { nativeFaultScenarios } from './native-fault-scenarios.mjs';

test('storage selectors preserve every existing performance workload and repetition', () => {
  for (const spec of performanceFixtures) for (const method of ['path', 'chooser']) {
    for (const action of [...searchActions, ...filterActions, ...sortActions]) for (const repetition of ['1', '2', '3']) {
      const selected = storageWorkload(spec.label, method, action, repetition);
      assert.equal(selected.kind, 'first-use');
      assert.equal(selected.project, 'large-workflows-perf');
      assert.equal(selected.spec, spec);
      assert.equal(selected.repetition, Number(repetition));
      const title = `${spec.label} ${method} ${action} first use run ${repetition}`;
      assert.equal(selected.title, title);
      assert.ok(new RegExp(selected.grep).test(`[large-workflows-perf] file ${title}`));
      assert.ok(!new RegExp(selected.grep).test(`${title} extra`));
    }
  }
});

test('bounded native faults are explicit additions, not replacement of OS permission coverage', () => {
  assert.deepEqual(nativeFaultScenarios.map(item => item.name), ['host-permissions', 'bounded-writes', 'bounded-permissions']);
  assert.deepEqual(nativeFaultScenarios[0].faults, [['sort-spill', 'permission', 0], ['sort-spill', 'quota', 0],
    ['sort-rows', 'disk-full', 515], ['sort-rows', 'permission', 515]]);
  assert.deepEqual(nativeFaultScenarios[1].faults, nativeFaultScenarios[0].faults.slice(1));
  for (const spec of nativeStorageFixtures) {
    const method = spec.format === 'csv' ? 'path' : 'chooser';
    const selected = storageWorkload(spec.label, method, 'native-faults');
    assert.equal(selected.spec, spec);
    assert.equal(selected.project, 'large-sort');
    assert.equal(selected.kind, 'native-faults');
    assert.equal(selected.repetition, undefined);
    assert.equal(selected.title, `${spec.format} ${nativeFaultScenarios[1].title}`);
    assert.ok(new RegExp(selected.grep).test(selected.title));
    assert.ok(!new RegExp(selected.grep).test(`${spec.format} ${nativeFaultScenarios[0].title}`));
    assert.throws(() => storageWorkload(spec.label, method === 'path' ? 'chooser' : 'path', 'native-faults'));
    assert.throws(() => storageWorkload(spec.label, method, 'native-faults', '2'));
  }
  assert.throws(() => storageWorkload('X1', 'chooser', 'native-faults'));
});

test('bounded OS permission faults select a separate complete workflow without changing existing fault cases', () => {
  const scenario = nativeFaultScenarios.find(item => item.name === 'bounded-permissions');
  assert.deepEqual(scenario.faults, [['sort-spill', 'permission-path', 0]]);
  for (const spec of nativeStorageFixtures) {
    const method = spec.format === 'csv' ? 'path' : 'chooser';
    const selected = storageWorkload(spec.label, method, 'native-permission-faults');
    assert.equal(selected.kind, 'native-faults');
    assert.equal(selected.project, 'large-sort');
    assert.equal(selected.title, `${spec.format} ${scenario.title}`);
    assert.deepEqual(nativeFaultScenarios.filter(item => new RegExp(selected.grep).test(`${spec.format} ${item.title}`)), [scenario]);
    assert.throws(() => storageWorkload(spec.label, method, 'native-permission-faults', '2'));
    assert.throws(() => storageWorkload(spec.label, method === 'path' ? 'chooser' : 'path', 'native-permission-faults'));
  }
  assert.throws(() => storageWorkload('X1', 'chooser', 'native-permission-faults'));
});

test('storage selectors cover exactly the fourteen existing lifecycle routes and selected-sheet budgets', () => {
  const titles = [];
  for (const spec of lifecycleFixtures) for (const sheet of spec.sheets) for (const method of ['path', 'chooser']) {
    titles.push(`${spec.name} ${sheet} ${method}: five query lifecycles and fresh restart`);
  }
  assert.equal(titles.length, 14);
  let selectedCount = 0;
  for (const spec of performanceFixtures) for (const method of ['path', 'chooser']) {
    if (['C100', 'X250'].includes(spec.name)) {
      assert.throws(() => storageWorkload(spec.label, method, 'lifecycle'), /no existing lifecycle/);
      continue;
    }
    const selected = storageWorkload(spec.label, method, 'lifecycle');
    selectedCount++;
    assert.equal(selected.kind, 'lifecycle');
    assert.equal(selected.project, 'large-workflows-lifecycle');
    assert.equal(selected.repetition, undefined);
    assert.deepEqual(titles.filter(title => new RegExp(selected.grep).test(title)), [selected.title]);
    assert.deepEqual(storageBudget(selected.spec), storageBudget(spec));
  }
  assert.equal(selectedCount, 14);
});

test('storage selectors reject unknown, expanded or ambiguous workloads', () => {
  for (const args of [['missing', 'path', 'sort-one-key'], ['C10', 'other', 'lifecycle'],
    ['XM', 'chooser', 'lifecycle'], ['XM-North|XS', 'chooser', 'lifecycle'],
    ['XS', 'chooser', 'lifecycle', '2'], ['C10', 'path', 'filter-all', '0'],
    ['C10', 'path', 'filter-all', '4'], ['C10', 'path', 'filter-all', '1|2'],
    ['C10', 'path', 'unknown'], ['C10', 'path', 'sort-one-key$', '1'],
    ['C10', 'path', 'cancel-prepare'], ['XS', 'chooser', 'cancel-sort-ordering'],
    ['X1', 'path', 'cancel-search$', '1'], ['X1', 'path', 'cancel-prepare', '4']]) {
    assert.throws(() => storageWorkload(...args));
  }
});

test('storage selectors preserve all 72 natural cancellation cases without changing phases or repeats', () => {
  assert.deepEqual(cancellationWorkloads, [
    ['C10', 'sort-scanning'], ['C10', 'sort-ordering'], ['X1', 'prepare'], ['XS', 'prepare'],
    ['X1', 'sort-scanning'], ['X1', 'sort-ordering'], ['C10', 'search'], ['C10', 'filter'],
    ['X1', 'search'], ['X1', 'filter'], ['XS', 'search'], ['XS', 'filter'],
  ]);
  const titles = [];
  for (const [label, action] of cancellationWorkloads) for (const method of ['path', 'chooser']) {
    for (const run of ['1', '2', '3']) {
      const selected = storageWorkload(label, method, `cancel-${action}`, run);
      assert.equal(selected.kind, 'cancellation');
      assert.equal(selected.project, 'large-workflows-cancel');
      assert.equal(selected.repetition, Number(run));
      assert.equal(selected.title, `${label} ${method} ${action} cancellation run ${run}`);
      titles.push(selected.title);
      assert.ok(new RegExp(selected.grep).test(selected.title));
      assert.ok(!new RegExp(selected.grep).test(`${selected.title}0`));
      assert.deepEqual(storageBudget(selected.spec), storageBudget(performanceFixtures.find(spec => spec.label === label)));
    }
  }
  assert.equal(new Set(titles).size, 72);
});

test('native recovery budgets bind independently measured full-value fixtures, not compressed XLSX bytes', () => {
  let decoded = 0, window = [];
  const digest = createHash('sha256');
  for (let source = 0; source <= 20000; source++) {
    const row = nativeStorageRow(source);
    decoded += row.reduce((bytes, cell) => bytes + Buffer.byteLength(cell), 0);
    if (source) window.push(row);
    if (window.length === 160) { digest.update(JSON.stringify(window)); window = []; }
  }
  digest.update(JSON.stringify(window));
  const valuesSHA256 = digest.digest('hex');
  assert.equal(nativeStorageFixtures.length, 2);
  for (const spec of nativeStorageFixtures) {
    assert.equal(spec.decodedValueBytes, decoded);
    assert.equal(spec.sharedStringValueBytes, 0);
    assert.equal(spec.valuesSHA256, valuesSHA256);
    const method = spec.format === 'csv' ? 'path' : 'chooser';
    const selected = storageWorkload(spec.label, method, 'native-recovery');
    assert.equal(selected.spec, spec);
    assert.equal(selected.project, 'native-storage-diagnostics');
    assert.equal(selected.kind, 'native-recovery');
    assert.equal(selected.repetition, undefined);
    assert.equal(selected.title, `${spec.format} production native diagnostics survive recovery, mapped search, close and restart`);
    assert.ok(new RegExp(selected.grep).test(selected.title));
    const dataBytes = spec.format === 'csv' ? decoded + 3 * 20001 : decoded;
    assert.equal(storageBudget(spec).dataBytes, dataBytes);
    assert.equal(storageBudget(spec).limitBytes, 3 * dataBytes + 1024 ** 3);
    assert.throws(() => storageWorkload(spec.label, method === 'path' ? 'chooser' : 'path', 'native-recovery'));
    assert.throws(() => storageWorkload(spec.label, method, 'native-recovery', '2'));
    assert.throws(() => storageWorkload(spec.label, method, 'sort-three-key'));
  }
  assert.throws(() => storageWorkload('X1', 'chooser', 'native-recovery'));
  assert.throws(() => nativeStorageRow(-1));
  assert.throws(() => nativeStorageRow(20001));
});
