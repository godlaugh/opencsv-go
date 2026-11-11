// Each stable re-sort keeps earlier rules as tie breakers, not source row IDs.
export function replaySortOrder(keys, previous = []) {
  if (!Array.isArray(previous)) return null;
  const seen = new Set(), order = [];
  for (const key of [...keys, ...previous]) {
    const mode = key.mode || (key.numeric ? "number" : "auto");
    const identity = `${key.column}:${mode}`;
    if (seen.has(identity)) continue;
    if (order.length === 64) return null;
    seen.add(identity);
    order.push({ ...key, mode });
  }
  return order;
}
