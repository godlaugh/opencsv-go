// Frozen generator contracts, independently evaluated without application imports.
export const compositionFixtures = [
  { name: 'C1', path: '.cache/alpha/1gb.csv', format: 'csv', rows: 5_000_000, columns: 16,
    bytes: 1090774595, sha256: '9d6b8b2903e9c400fca0dc965aace23bc0575efefd2864f862218ac693ff266b', sheets: ['CSV'] },
  { name: 'C10', path: '.cache/large-workflows/C10.csv', format: 'csv', rows: 50_000_000, columns: 16,
    bytes: 11307744299, sha256: '2d4d79226edafc3888647d33e92c61017123ea023b76327b7e4ed0e1c7c2861a', sheets: ['CSV'] },
  { name: 'X1', path: '.cache/large-workflows/X1.xlsx', format: 'xlsx', rows: 1_000_000, columns: 32,
    bytes: 297635309, sha256: '2bd1c4f20c7e2aef256ea9e35e534e56d4ddfe3f6dd214337d08acfdcc89c5c7', sheets: ['Data'] },
  { name: 'XM', path: '.cache/large-workflows/XM.xlsx', format: 'xlsx', rows: 500_000, columns: 32,
    bytes: 446621255, sha256: '571e784ddcefe8e811eac6652b1bb18be8f06f4873527c05a4b86de94653df64', sheets: ['North', 'Central', 'South'] },
];

const workbookHeaders = ['id', 'segment', 'date', 'amount', 'name', 'precision', 'flag', 'marker', 'cached', 'note', 'status', 'blank'];
const dates = Array.from({ length: 365 }, (_, day) => new Date(Date.UTC(2026, 0, day + 1)).toISOString().slice(0, 10));
const pad = (value, length) => String(value).padStart(length, '0');
const mask = (1n << 64n) - 1n;

function shared(index) {
  let value = (BigInt(index + 31) * 0x9e3779b97f4a7c15n) & mask;
  value = ((value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n) & mask;
  value = ((value ^ (value >> 27n)) * 0x94d049bb133111ebn) & mask;
  return `name-${pad(index, 7)}-${(value ^ (value >> 31n)).toString(16).padStart(16, '0')}`;
}

export const workbookID = (row, count) => ((row - 1) * 104729 + 31) % count + 1;

export function compositionRow(spec, row, sheet = 0) {
  if (spec.format === 'csv') return Array.from({ length: spec.columns }, (_, column) => {
    if (row === 0) return column ? `field_${pad(column, 2)}` : 'id';
    if (!column) return String(row);
    switch (column % 4) {
      case 0: return (row * (column + 3) / 7).toFixed(2);
      case 1: return `segment_${(row - 1) % 12}`;
      case 2: return `2026-05-${pad((row - 1) % 28 + 1, 2)}`;
      default: return `note row ${row} col ${column + 1}`;
    }
  });
  if (!row) return Array.from({ length: spec.columns }, (_, column) => workbookHeaders[column] ?? `field_${pad(column, 2)}`);
  const id = workbookID(row, spec.rows);
  const marker = row === 1 ? 'prefix-hit' : row === spec.rows / 2 ? 'middle-hit' : row === spec.rows ? 'tail-hit' : row % 5 ? 'ordinary' : 'many-hit';
  const result = [String(id), `group_${pad((row - 1) % 100, 2)}`, dates[(row - 1) % 365],
    `${id % 100000}.${pad(row % 100, 2)}`, shared(sheet * spec.rows + row - 1),
    `9007199254740993.${pad(row, 6)}`, row % 2 ? 'FALSE' : 'TRUE', marker,
    String(id + 1), `sheet ${sheet + 1} row ${row}: \u4e2d\u6587 & <value>\nnext`,
    row % 10000 ? 'ok' : '#N/A', row % 2 ? 'present' : ''];
  for (let column = 12; column < spec.columns; column++) {
    result.push(column % 3 === 0 ? String(id * (column + 3) % 10000019)
      : column % 3 === 1 ? shared(sheet * spec.rows + (row - 1 + column * 7919) % spec.rows)
        : `s${sheet + 1}-r${row}-c${column + 1}`);
  }
  return result;
}

export const compositionKeys = [
  { column: 1, mode: 'text', descending: false },
  { column: 2, mode: 'date', descending: true },
  { column: 0, mode: 'number', descending: true },
];

export function compositionFilter(spec, replacement = false) {
  return spec.format === 'csv'
    ? `where CAST(c1 AS number) ${replacement ? '<=' : '>'} ${replacement ? spec.rows / 100 : spec.rows * 99 / 100}`
    : `where c2 = 'group_${replacement ? '98' : '99'}'`;
}

export function compositionSources(spec, replacement = false, keyCount = 0) {
  const sources = Array.from({ length: spec.rows / 100 }, (_, index) => spec.format === 'csv'
    ? index + 1 + (replacement ? 0 : spec.rows * 99 / 100) : (index + 1) * 100 - (replacement ? 1 : 0));
  if (!keyCount) return sources;
  return sources.sort((left, right) => {
    if (spec.format === 'csv') {
      const a = `segment_${(left - 1) % 12}`, b = `segment_${(right - 1) % 12}`;
      if (a !== b) return a < b ? -1 : 1;
    }
    if (keyCount >= 2) {
      const period = spec.format === 'csv' ? 28 : 365;
      const date = (right - 1) % period - (left - 1) % period;
      if (date) return date;
    }
    if (keyCount >= 3) return spec.format === 'csv' ? right - left : workbookID(right, spec.rows) - workbookID(left, spec.rows);
    return left - right;
  });
}

export function compositionCSV(cells) {
  return cells.map(value => /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value).join(',');
}
