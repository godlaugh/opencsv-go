export async function createRangeUpload(file, onError) {
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("invalid browser file size");
  const created = await fetch("/api/sources", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name, size: file.size }),
  });
  const source = await created.json();
  if (!created.ok) throw new Error(source.error || "file source creation failed");
  const url = `/api/sources/${encodeURIComponent(source.id)}`;
  const controller = new AbortController();
  let closed = false;
  let failure = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    controller.abort();
    await fetch(url, { method: "DELETE", keepalive: true }).catch(() => {});
  };
  const done = (async () => {
    try {
      while (!closed) {
        const response = await fetch(`${url}/requests`, { signal: controller.signal });
        const pending = await response.json();
        if (!response.ok) throw new Error(pending.error || "file range request failed");
        if (pending.source.id !== source.id || pending.source.size !== file.size) throw new Error("file source identity changed");
        if (pending.source.sealed) return;
        const requests = pending.requests || [];
        if (requests.length > 4) throw new Error("too many concurrent file ranges");
        await Promise.all(requests.map(async range => {
          if (!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(range.length) || !Number.isSafeInteger(range.block)
              || range.block < 0 || range.offset !== range.block * 4 * 1024 * 1024
              || range.length !== Math.min(4 * 1024 * 1024, file.size - range.offset)
              || range.offset < 0 || range.length <= 0 || range.length > 4 * 1024 * 1024 || range.offset + range.length > file.size) {
            throw new Error("invalid file range");
          }
          const result = await fetch(`${url}/blocks/${range.block}`, {
            method: "PUT", signal: controller.signal,
            body: file.slice(range.offset, range.offset + range.length),
          });
          if (!result.ok) {
            const error = await result.json();
            throw new Error(error.error || "file range upload failed");
          }
        }));
      }
    } catch (error) {
      if (!closed) {
        failure = error;
        await close();
        onError?.(error);
      }
    }
  })();
  return { id: source.id, openURL: `${url}/open`, signal: controller.signal, close, done, get failure() { return failure; } };
}
