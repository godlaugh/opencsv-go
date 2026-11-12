import { readFile } from 'node:fs/promises';
import { compositionFixtures, compositionRow, compositionFilter, compositionSources } from './composition-oracle.mjs';

export const workbookManifests = JSON.parse(await readFile(new URL('./workbook-manifests.json', import.meta.url)));
const csvLimits = { C100: [1000, 2000], C1: [2000, 8000], C10: [3000, 60000] };
const workbookLimits = { X250: [3000, 10000], X1: [5000, 60000], XM: [5000, 30000], XS: [10000, 60000] };
const csv = [
  { name: 'C100', path: '.cache/alpha/100mb.csv', format: 'csv', rows: 720000, columns: 12,
    bytes: 112857510, sha256: 'dd9c9fe8e5b20a223eb49249f2bbd5a3865b0919f5b30d4c5f491bad4a27e535' },
  ...compositionFixtures.filter(spec => spec.format === 'csv'),
];

export const performanceFixtures = [
  ...csv.map(spec => ({ ...spec, label: spec.name, firstScreenLimitMs: csvLimits[spec.name][0],
    queryLimitMs: csvLimits[spec.name][1], prefixLimitMs: 500 })),
  ...Object.entries(workbookManifests).flatMap(([name, { manifest }]) => manifest.sheets.map((sheet, sheetIndex) => ({
    name, label: name === 'XM' ? `${name}-${sheet.name}` : name, path: `.cache/large-workflows/${name}.xlsx`,
    format: 'xlsx', rows: sheet.rows, columns: sheet.columns, sheet: sheet.name, sheetIndex, worksheetPath: sheet.path,
    bytes: manifest.sourceBytes, sha256: manifest.sourceSHA256, sharedStrings: manifest.sharedStrings,
    firstScreenLimitMs: workbookLimits[name][0], queryLimitMs: workbookLimits[name][1], prefixLimitMs: 1000,
  }))),
];

export const searchActions = ['search-prefix', 'search-middle', 'search-tail', 'search-absent', 'search-many'];
export const filterActions = ['filter-zero-percent', 'filter-one-percent', 'filter-fifty-percent', 'filter-all'];
export const sortActions = ['sort-one-key', 'sort-three-key'];
const sortLimits = { C100: 5000, C1: 20000, C10: 180000, X250: 15000, X1: 90000, XM: 45000, XS: 90000 };
const mask = (1n << 64n) - 1n;
function xsShared(index) {
  let value = (BigInt(index + 1) * 0x9e3779b97f4a7c15n) & mask;
  value = ((value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n) & mask;
  return `shared-${String(index).padStart(7, '0')}-${value.toString(16).padStart(16, '0')}`;
}

export function performanceRow(spec, row) {
  if (spec.name !== 'XS') return compositionRow(spec, row, spec.sheetIndex ?? 0);
  return Array.from({ length: spec.columns }, (_, column) => {
    if (!row) return `field_${String(column).padStart(2, '0')}`;
    if (!column) return String(row);
    if (column % 4 === 2) return `2026-05-${String((row - 1) % 28 + 1).padStart(2, '0')}`;
    return xsShared(column === 1 ? spec.sharedStrings - row : (row * 37 + column * 7919) % spec.sharedStrings);
  });
}

export const performanceFilter = spec => spec.name === 'XS'
  ? `where CAST(c1 AS number) <= ${spec.rows / 100}` : compositionFilter(spec);
export const performanceFilterSources = spec => spec.name === 'XS'
  ? Array.from({ length: spec.rows / 100 }, (_, index) => index + 1) : compositionSources(spec);

export function filterWorkload(spec, action) {
  if (!filterActions.includes(action)) throw new Error(`unknown filter workload: ${action}`);
  if (!Number.isSafeInteger(spec.rows) || spec.rows <= 0 || spec.rows % 100) throw new Error('filter fixture rows must be a positive multiple of 100');
  const sequentialID = spec.format === 'csv' || spec.name === 'XS';
  let count = spec.rows, query = 'where CAST(c1 AS number) >= 1', sourceAt = ordinal => ordinal + 1;
  if (action === 'filter-zero-percent') {
    count = 0;
    query = 'where CAST(c1 AS number) < 0';
  } else if (action === 'filter-one-percent') {
    count = spec.rows / 100;
    query = performanceFilter(spec);
    sourceAt = spec.name === 'XS' ? ordinal => ordinal + 1
      : spec.format === 'csv' ? ordinal => spec.rows * 99 / 100 + ordinal + 1 : ordinal => (ordinal + 1) * 100;
  } else if (action === 'filter-fifty-percent') {
    count = spec.rows / 2;
    query = sequentialID ? `where CAST(c1 AS number) <= ${count}` : "where c7 = 'FALSE'";
    if (!sequentialID) sourceAt = ordinal => ordinal * 2 + 1;
  }
  const tailOnly = action === 'filter-one-percent' && spec.format === 'csv';
  return { query, count, firstPageSize: Math.min(160, count),
    firstPageLimitMs: count && !tailOnly ? spec.prefixLimitMs : null,
    firstPageScope: !count ? 'empty' : tailOnly ? 'tail-only' : 'prepared-prefix',
    sourceAt(ordinal) {
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= count) throw new RangeError('filter ordinal out of bounds');
      return sourceAt(ordinal);
    } };
}

export function sortWorkload(spec, action) {
  if (!sortActions.includes(action)) throw new Error(`unknown sort workload: ${action}`);
  if (!sortLimits[spec.name] || !Number.isSafeInteger(spec.rows) || spec.rows <= 0 ||
      !['csv', 'xlsx'].includes(spec.format) || (spec.format === 'xlsx' && spec.rows > 1048575) ||
      (spec.name === 'XS' && (!Number.isSafeInteger(spec.sharedStrings) || spec.sharedStrings < spec.rows))) {
    throw new Error('invalid sort fixture');
  }
  const three = action === 'sort-three-key';
  const descendingID = { column: 0, mode: 'number', descending: true };
  const keys = !three ? [descendingID] : spec.name === 'XS'
    ? [{ column: 2, mode: 'date', descending: false }, { column: 3, mode: 'text', descending: false }, descendingID]
    : [{ column: 1, mode: 'text', descending: false }, { column: 2, mode: 'date', descending: false },
      spec.format === 'csv' ? descendingID : { column: 7, mode: 'text', descending: false }];
  return { keys, count: spec.rows, limitMs: sortLimits[spec.name], prepareOracle() {
    let sourceAt = ordinal => spec.rows - ordinal, retainedRowIDs = 0, groupCount = 0;
    if (spec.format === 'csv' && three) {
      const groups = [];
      let total = 0;
      for (const segment of [0, 1, 10, 11, 2, 3, 4, 5, 6, 7, 8, 9]) for (let day = 0; day < 28; day++) {
        for (let residue = 0; residue < 84; residue++) {
          if (residue % 12 !== segment || residue % 28 !== day || residue + 1 > spec.rows) continue;
          const first = residue + 1, count = Math.floor((spec.rows - first) / 84) + 1;
          total += count;
          groups.push({ first, end: total });
        }
      }
      if (total !== spec.rows) throw new Error('sort oracle count differs');
      groupCount = groups.length;
      sourceAt = ordinal => {
        let low = 0, high = groups.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (groups[middle].end <= ordinal) low = middle + 1;
          else high = middle;
        }
        return groups[low].first + (groups[low].end - ordinal - 1) * 84;
      };
    } else if (spec.format === 'xlsx' && (three || spec.name !== 'XS')) {
      // At most 4 MiB in the test driver, allocated only after product timing.
      const rows = Uint32Array.from({ length: spec.rows }, (_, index) => index + 1);
      const id = row => ((row - 1) * 104729 + 31) % spec.rows + 1;
      const marker = row => row === 1 ? 'prefix-hit' : row === spec.rows / 2 ? 'middle-hit'
        : row === spec.rows ? 'tail-hit' : row % 5 ? 'ordinary' : 'many-hit';
      rows.sort((left, right) => {
        if (!three) return id(right) - id(left);
        if (spec.name === 'XS') {
          return (left - 1) % 28 - (right - 1) % 28 ||
            (left * 37 + 3 * 7919) % spec.sharedStrings - (right * 37 + 3 * 7919) % spec.sharedStrings || right - left;
        }
        const group = (left - 1) % 100 - (right - 1) % 100, date = (left - 1) % 365 - (right - 1) % 365;
        if (group || date) return group || date;
        const a = marker(left), b = marker(right);
        return a === b ? left - right : a < b ? -1 : 1;
      });
      retainedRowIDs = rows.length;
      sourceAt = ordinal => rows[ordinal];
    }
    return { count: spec.rows, retainedRowIDs, groupCount, sourceAt(ordinal) {
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= spec.rows) throw new RangeError('sort ordinal out of bounds');
      return sourceAt(ordinal);
    } };
  } };
}

// O(1)-space ordinal contracts, not application predicates or returned row maps.
export function searchWorkload(spec, action) {
  if (!searchActions.includes(action)) throw new Error(`unknown search workload: ${action}`);
  const many = action === 'search-many', absent = action === 'search-absent';
  const row = action === 'search-middle' ? spec.rows / 2 : action === 'search-tail' ? spec.rows : 1;
  let count = absent ? 0 : 1, column = spec.format === 'csv' ? 3 : 7;
  let sourceAt = () => row, options = { caseSensitive: false, wholeCell: false };
  let query = absent ? 'no-such-marker' : spec.format === 'csv' ? `note row ${row} col 4`
    : { 'search-prefix': 'prefix-hit', 'search-middle': 'middle-hit', 'search-tail': 'tail-hit', 'search-many': 'many-hit' }[action];
  if (spec.name === 'XS') {
    column = 1;
    options = { column, caseSensitive: true, wholeCell: !many };
    query = absent ? 'no-such-marker' : many ? 'shared-' : performanceRow(spec, row)[column];
    if (many) { count = spec.rows; sourceAt = ordinal => ordinal + 1; }
  } else if (many && spec.format === 'csv') {
    column = 1;
    options = { column, caseSensitive: true, wholeCell: true };
    query = 'segment_1';
    count = Math.floor((spec.rows + 10) / 12);
    sourceAt = ordinal => 2 + ordinal * 12;
  } else if (many) {
    count = spec.rows / 5 - 2;
    sourceAt = ordinal => (ordinal + 1) * 5 + (ordinal >= spec.rows / 10 - 1 ? 5 : 0);
  }
  return { query, options, count, matchAt(ordinal) {
    if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= count) throw new RangeError('match ordinal out of bounds');
    return { row: sourceAt(ordinal), col: column, ranges: [{ start: 0, end: query.length }] };
  } };
}
