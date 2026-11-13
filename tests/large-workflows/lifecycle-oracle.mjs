import { compositionFixtures, compositionRow, compositionFilter, compositionSources, compositionKeys } from './composition-oracle.mjs';
import { performanceFixtures, performanceRow, sortWorkload } from './performance-oracle.mjs';

const shared = performanceFixtures.find(spec => spec.name === 'XS');
export const lifecycleFixtures = [...compositionFixtures, {
  name: shared.name, path: shared.path, format: shared.format, rows: shared.rows,
  columns: shared.columns, bytes: shared.bytes, sha256: shared.sha256,
  sharedStrings: shared.sharedStrings, sheets: [shared.sheet],
}];

export const lifecycleRow = (spec, row, sheet = 0) => spec.name === 'XS'
  ? performanceRow(spec, row) : compositionRow(spec, row, sheet);
export const lifecycleKeys = spec => spec.name === 'XS'
  ? sortWorkload(spec, 'sort-three-key').keys : compositionKeys;
export const lifecycleTailColumn = spec => spec.name === 'XS' ? 1 : spec.format === 'csv' ? 3 : 14;
// Two sorts; each also prepares a native position map at the existing 4096-row boundary.
export const lifecycleNativeEngines = spec => spec.rows / 100 >= 4096 ? 4 : 2;
export const lifecycleFilter = (spec, replacement = false) => spec.name === 'XS'
  ? `where CAST(c1 AS number) ${replacement ? '>' : '<='} ${replacement ? spec.rows * 99 / 100 : spec.rows / 100}`
  : compositionFilter(spec, replacement);

export function lifecycleSources(spec, replacement = false, keyCount = 0) {
  if (spec.name !== 'XS') return compositionSources(spec, replacement, keyCount);
  const sources = Array.from({ length: spec.rows / 100 }, (_, index) =>
    index + 1 + (replacement ? spec.rows * 99 / 100 : 0));
  if (!keyCount) return sources;
  // Shared-string names begin with a fixed-width index; lexical order is index order.
  return sources.sort((left, right) => {
    const date = (left - 1) % 28 - (right - 1) % 28;
    if (date || keyCount === 1) return date || left - right;
    const sharedIndex = (left * 37 + 3 * 7919) % spec.sharedStrings
      - (right * 37 + 3 * 7919) % spec.sharedStrings;
    if (sharedIndex || keyCount === 2) return sharedIndex || left - right;
    return right - left;
  });
}
