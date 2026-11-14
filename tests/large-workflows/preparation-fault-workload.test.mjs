import test from 'node:test';
import assert from 'node:assert/strict';
import { preparationFaultWorkloads, sourceFaultWorkloads, sourceOffsetFaultWorkloads, sourceCreationFaultWorkloads, lateSourceFaultWorkloads, preparationFaultWorkload, preparationFaultBudget } from './preparation-fault-workload.mjs';

test('preparation fault routes select all six existing complete tests exactly', () => {
  assert.equal(preparationFaultWorkloads.length, 6);
  assert.equal(new Set(preparationFaultWorkloads.map(item => item.id)).size, 6);
  for (const item of preparationFaultWorkloads) {
    const selected = preparationFaultWorkload(item.id), pattern = new RegExp(selected.grep);
    assert.equal(selected.project, 'large-read-lifecycle');
    assert.deepEqual(preparationFaultWorkloads.filter(candidate => pattern.test(candidate.title)), [item]);
    assert.equal(pattern.test(item.title + ' extra'), false);
  }
  for (const id of ['', 'csv-shared-data', 'xlsx-sort-spill', undefined])
    assert.throws(() => preparationFaultWorkload(id));
});

test('source staging fault selectors are distinct from preparation cache routes', () => {
  assert.equal(sourceFaultWorkloads.length, 4);
  const all = [...preparationFaultWorkloads, ...sourceFaultWorkloads];
  assert.equal(new Set(all.map(item => item.id)).size, 10);
  for (const item of sourceFaultWorkloads) {
    const selected = preparationFaultWorkload(item.id), pattern = new RegExp(selected.grep);
    assert.deepEqual(all.filter(candidate => pattern.test(candidate.title)), [item]);
    assert.equal(pattern.test(item.title + ' extra'), false);
  }
});

test('preparation failure envelope uses the universal budget floor without claiming D', () => {
  const budget = preparationFaultBudget();
  assert.equal(budget.limitBytes, 1024 ** 3);
  assert.equal(budget.imageBytes, budget.limitBytes);
  assert.equal(budget.imageBytes % 512, 0);
  assert.equal(Object.hasOwn(budget, 'dataBytes'), false);
  for (const dataBytes of [0, 1, 1024, 1024 ** 3, 20 * 1024 ** 3])
    assert.ok(budget.limitBytes <= 3 * dataBytes + 1024 ** 3);
});

test('late source routes cover both formats and writers during every active query', () => {
  assert.equal(lateSourceFaultWorkloads.length, 12);
  const all = [...preparationFaultWorkloads, ...sourceFaultWorkloads, ...lateSourceFaultWorkloads];
  assert.equal(new Set(all.map(item => item.id)).size, 22);
  for (const item of lateSourceFaultWorkloads) {
    const selected = preparationFaultWorkload(item.id), pattern = new RegExp(selected.grep);
    assert.deepEqual(all.filter(candidate => pattern.test(candidate.title)), [item]);
    assert.equal(pattern.test(item.title + ' extra'), false);
  }
});

test('CSV source-offset faults have an exact selector separate from source staging', () => {
  assert.equal(sourceOffsetFaultWorkloads.length, 1);
  const all = [...preparationFaultWorkloads, ...sourceFaultWorkloads, ...sourceOffsetFaultWorkloads, ...lateSourceFaultWorkloads];
  assert.equal(new Set(all.map(item => item.id)).size, 23);
  for (const item of sourceOffsetFaultWorkloads) {
    const pattern = new RegExp(preparationFaultWorkload(item.id).grep);
    assert.deepEqual(all.filter(candidate => pattern.test(candidate.title)), [item]);
    assert.equal(pattern.test(item.title + ' extra'), false);
  }
});

test('source creation selectors cover CSV and XLSX without matching later writer failures', () => {
  assert.equal(sourceCreationFaultWorkloads.length, 2);
  const all = [...preparationFaultWorkloads, ...sourceFaultWorkloads, ...sourceOffsetFaultWorkloads, ...sourceCreationFaultWorkloads, ...lateSourceFaultWorkloads];
  assert.equal(new Set(all.map(item => item.id)).size, 25);
  for (const item of sourceCreationFaultWorkloads) {
    const pattern = new RegExp(preparationFaultWorkload(item.id).grep);
    assert.deepEqual(all.filter(candidate => pattern.test(candidate.title)), [item]);
    assert.equal(pattern.test(item.title + ' extra'), false);
  }
});
