export const preparedWindowSeed = 0x50c05;
export const preparedWindowRows = 160;
export const preparedWindowCount = 200;

export function preparedWindowStarts(rows) {
  if (!Number.isSafeInteger(rows) || rows < 1000) throw new RangeError('prepared view needs at least 1000 rows');
  const starts = [0, rows - preparedWindowRows], seen = new Set(starts);
  let seed = preparedWindowSeed;
  for (let attempt = 0; starts.length < preparedWindowCount && attempt < 100000; attempt++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const start = Math.floor(seed / 2 ** 32 * (rows - preparedWindowRows + 1));
    if (seen.has(start) || Math.abs(start - starts.at(-1)) < preparedWindowRows) continue;
    seen.add(start);
    starts.push(start);
  }
  if (starts.length !== preparedWindowCount) throw new Error('prepared window sampling exhausted');
  return starts;
}

export function preparedWindowP95(timings) {
  if (timings.length !== preparedWindowCount || timings.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('prepared window timings must contain 200 finite nonnegative observations');
  }
  return [...timings].sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1];
}
