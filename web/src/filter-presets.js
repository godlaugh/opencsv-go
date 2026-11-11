// Persist query semantics, never document IDs, row mappings or display SQL.
export function normalizeFilterBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (body.mode !== undefined && typeof body.mode !== "string") return null;
  const mode = body.mode || "contains";
  const column = body.column;
  if (column !== undefined && (!Number.isSafeInteger(column) || column < 0)) return null;
  for (const key of ["caseSensitive", "includeBlank", "excludeValues"]) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") return null;
  }
  if (mode === "sql") {
    if (typeof body.expression !== "string") return null;
    const expression = body.expression.trim().replace(/^where\s+/i, "");
    return expression ? { mode, expression } : null;
  }
  if (mode === "contains") {
    if (typeof body.query !== "string") return null;
    return { mode, query: body.query, ...(column === undefined ? {} : { column }), caseSensitive: Boolean(body.caseSensitive) };
  }
  if (mode === "values") {
    if (column === undefined || !Array.isArray(body.values) || body.values.length > 10000 || body.values.some(value => typeof value !== "string")) return null;
    const values = [...new Set(body.values.filter(value => value !== ""))].sort();
    return { mode, column, values, includeBlank: Boolean(body.includeBlank || body.values.includes("")), excludeValues: Boolean(body.excludeValues) };
  }
  return null;
}

export function storedFilterBody(filter) {
  if (!filter || typeof filter !== "object") return null;
  // Invalid modern data must not silently fall back to approximate legacy SQL.
  if (Object.hasOwn(filter, "body")) return normalizeFilterBody(filter.body);
  return normalizeFilterBody({ mode: "sql", expression: filter.expression });
}

export function filterBodySignature(body) {
  const normalized = normalizeFilterBody(body);
  return normalized ? JSON.stringify(normalized) : "";
}
