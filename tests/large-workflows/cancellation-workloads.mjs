// Natural production phases, shared with the storage-envelope selector.
export const cancellationWorkloads = [
  ['C10', 'sort-scanning'], ['C10', 'sort-ordering'],
  ['X1', 'prepare'], ['XS', 'prepare'], ['X1', 'sort-scanning'], ['X1', 'sort-ordering'],
  ...['C10', 'X1', 'XS'].flatMap(label => [[label, 'search'], [label, 'filter']]),
];
