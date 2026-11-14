import assert from 'node:assert/strict';

export const preparationFaultWorkloads = [
  ...['utf16', 'xlsx'].flatMap(format => ['row-data', 'row-offsets'].map(kind => ({
    id: `${format}-${kind}`, format, kind,
    title: `${format} ${kind} storage faults retain the prefix and recover complete queries`,
  }))),
  ...['shared-data', 'shared-offsets'].map(kind => ({
    id: `xlsx-${kind}`, format: 'xlsx', kind,
    title: `xlsx ${kind} faults preserve open documents and recover complete queries`,
  })),
];

export const sourceFaultWorkloads = ['csv', 'xlsx'].flatMap(format => ['source-data', 'source-bitmap'].map(kind => ({
  id: `${format}-${kind}`, format, kind,
  title: `${format} ${kind} faults preserve prior documents and retry complete queries`,
})));

export const sourceOffsetFaultWorkloads = [{
  id: 'csv-source-offsets', format: 'csv', kind: 'source-offsets',
  title: 'csv source-offsets faults preserve published rows and retry complete queries',
}];

export const sourceCreationFaultWorkloads = ['csv', 'xlsx'].map(format => ({
  id: `${format}-source-create`, format, kind: 'source-create',
  title: `${format} source creation failures preserve prior documents and retry complete queries`,
}));

export const lateSourceFaultWorkloads = ['csv', 'xlsx'].flatMap(format => ['source-data', 'source-bitmap'].flatMap(kind =>
  ['search', 'filter', 'sort'].map(query => ({
    id: `late-${format}-${kind}-${query}`, format, kind, query,
    title: `${format} late ${kind} failure terminates ${query} and retries the same source`,
  }))));

export function preparationFaultWorkload(id) {
  const selected = [...preparationFaultWorkloads, ...sourceFaultWorkloads, ...sourceOffsetFaultWorkloads, ...sourceCreationFaultWorkloads, ...lateSourceFaultWorkloads].find(item => item.id === id);
  assert.ok(selected, 'unknown preparation fault workload');
  return { ...selected, project: 'large-read-lifecycle',
    grep: selected.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$' };
}

export function preparationFaultBudget() {
  // 1 GiB <= 3 * D + 1 GiB for every nonnegative D; no invented decoded size.
  return { limitBytes: 1024 ** 3, imageBytes: 1024 ** 3,
    basis: 'conservative 1 GiB test ceiling, at most the LQP-08 budget for every nonnegative D; not measured D or a product file-size limit' };
}
