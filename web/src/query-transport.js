const blockBytes = 4 << 20;

async function json(request, path, options) {
  const response = await request(path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "Query transfer failed");
  return payload;
}

export async function stageQueryOptions(options, { request = fetch, signal } = {}) {
  const body = new Blob([JSON.stringify(options)], { type: "application/json" });
  if (body.size <= 128 << 10) return { options, release: async () => {} };
  const source = await json(request, "/api/sources", { method: "POST", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "query.json", purpose: "query-options", size: body.size }) });
  const release = async () => { await request(`/api/sources/${source.id}`, { method: "DELETE" }); };
  try {
    for (let offset = 0; offset < body.size; offset += blockBytes) {
      await json(request, `/api/sources/${source.id}/blocks/${offset / blockBytes}`, {
        method: "PUT", signal, body: body.slice(offset, offset + blockBytes),
      });
    }
    return { optionsSource: source.id, release };
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
}

export async function readFilterLiteral(identity, sort, { request = fetch, signal } = {}) {
  const parts = [];
  let size, offset = 0;
  do {
    const response = await request("/api/filter/literal", { method: "POST", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...identity, sort, offset, limit: 256 << 10 }) });
    if (!response.ok) throw new Error((await response.json()).error || "Filter condition unavailable");
    const nextSize = Number(response.headers.get("X-Query-Bytes"));
    const part = await response.blob();
    if (!Number.isSafeInteger(nextSize) || nextSize < 1 || (size !== undefined && nextSize !== size) ||
      Number(response.headers.get("X-Query-Offset")) !== offset || part.size < 1 || part.size > 256 << 10 || offset + part.size > nextSize) {
      throw new Error("Invalid filter condition page");
    }
    size = nextSize;
    parts.push(part);
    offset += part.size;
  } while (offset < size);
  if (signal?.aborted) throw new DOMException("Filter condition cancelled", "AbortError");
  return new Blob(parts).text();
}
