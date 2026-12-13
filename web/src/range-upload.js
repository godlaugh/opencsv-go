function sourceError(payload, fallback) {
  const error = new Error(payload.error || fallback);
  if (typeof payload.code === "string") error.code = payload.code;
  return error;
}

// Hash all bytes locally. V2 is SHA-256 of the ordered, raw SHA-256
// digests of 4 MiB blocks (including the final partial block).
async function contentHash(file, signal) {
  const block = 4 * 1024 * 1024;
  const digests = new Uint8Array(Math.ceil(file.size / block) * 32);
  for (let offset = 0; offset < file.size; offset += block) {
    signal.throwIfAborted();
    const end = Math.min(offset + block, file.size);
    const bytes = await file.slice(offset, end).arrayBuffer();
    if (bytes.byteLength !== end - offset) throw new Error("short file read");
    signal.throwIfAborted();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    digests.set(new Uint8Array(digest), offset / block * 32);
  }
  return crypto.subtle.digest("SHA-256", digests);
}

// Slow storage must not hold up preview or expire the pending source.
// Never use a partial digest, even if a read finishes after the deadline.
async function cacheHeaders(file) {
  if (!globalThis.crypto?.subtle || !Number.isSafeInteger(file.lastModified) || file.lastModified <= 0) return {};
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, 2000);
    });
    const hash = await Promise.race([contentHash(file, controller.signal), deadline]);
    if (!hash) return {};
    return {
      "X-OpenCSV-Content-V2": Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join(""),
      "X-OpenCSV-Modified": String(file.lastModified),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function createRangeUpload(file, onError) {
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("invalid browser file size");
  const created = await fetch("/api/sources", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: file.name, size: file.size }),
  });
  const source = await created.json();
  if (!created.ok) throw sourceError(source, "file source creation failed");
  const url = `/api/sources/${encodeURIComponent(source.id)}`;
  const openHeaders = created.headers?.get("X-OpenCSV-Cache") === "content-v2"
    ? await cacheHeaders(file).catch(() => ({})) : {};
  let controller = new AbortController();
  let closed = false;
  let sealed = false;
  let pauses = 0;
  let failure = null;
  let done;
  let deleting;
  let closing;
  let retrying;
  const releaseSource = () => deleting ??= fetch(url, { method: "DELETE", keepalive: true }).catch(() => {});
  const close = () => {
    closed = true;
    controller.abort();
    return closing ??= Promise.all([done, retrying?.catch(() => {}), releaseSource()]).then(() => {});
  };
  const pump = async signal => {
    try {
      while (!closed && !signal.aborted) {
        const response = await fetch(`${url}/requests`, { signal });
        const pending = await response.json();
        signal.throwIfAborted();
        if (!response.ok) throw sourceError(pending, "file range request failed");
        if (pending.source.id !== source.id || pending.source.size !== file.size) throw new Error("file source identity changed");
        if (pending.source.sealed) { sealed = true; return; }
        const requests = pending.requests || [];
        if (requests.length > 4) throw new Error("too many concurrent file ranges");
        const uploads = requests.map(async range => {
          if (!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(range.length) || !Number.isSafeInteger(range.block)
              || range.block < 0 || range.offset !== range.block * 4 * 1024 * 1024
              || range.length !== Math.min(4 * 1024 * 1024, file.size - range.offset)
              || range.offset < 0 || range.length <= 0 || range.length > 4 * 1024 * 1024 || range.offset + range.length > file.size) {
            throw new Error("invalid file range");
          }
          const result = await fetch(`${url}/blocks/${range.block}`, {
            method: "PUT", signal,
            body: file.slice(range.offset, range.offset + range.length),
          });
          signal.throwIfAborted();
          if (!result.ok) {
            const error = await result.json();
            throw sourceError(error, "file range upload failed");
          }
        });
        try {
          await Promise.all(uploads);
        } catch (error) {
          const aborted = signal.aborted;
          controller.abort();
          await Promise.allSettled(uploads);
          if (!aborted) throw error;
          return;
        }
      }
    } catch (error) {
      if (!closed && pauses === 0) {
        failure = error;
        controller.abort();
        if (error.code !== "cache-storage") {
          closed = true;
          await releaseSource();
        }
        onError?.(error);
      }
    }
  };
  // A rejected document close must leave its immutable source usable. Each
  // caller holds a pause until it either closes the transfer or releases it.
  const hold = () => {
    pauses++;
    controller.abort();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--pauses === 0 && !closed && !sealed && !failure) {
        controller = new AbortController();
        done = pump(controller.signal);
      }
    };
  };
  const pause = async () => {
    const resume = hold();
    await Promise.all([done, retrying?.catch(() => {})]);
    return resume;
  };
  const retry = () => {
    if (retrying) return retrying;
    const resume = hold();
    retrying = (async () => {
      try {
        await done;
        if (closed || pauses !== 1) throw new DOMException("Source retry interrupted", "AbortError");
        controller = new AbortController();
        const response = await fetch(`${url}/retry`, { method: "POST", signal: controller.signal });
        const next = await response.json();
        controller.signal.throwIfAborted();
        if (!response.ok) throw sourceError(next, "file source retry failed");
        if (next.id !== source.id || next.size !== file.size) throw new Error("file source identity changed");
        failure = null;
        sealed = Boolean(next.sealed);
      } catch (error) {
        if (error.name !== "AbortError") failure = error;
        throw error;
      } finally { resume(); }
    })().finally(() => { retrying = null; });
    return retrying;
  };
  done = pump(controller.signal);
  return { id: source.id, openURL: `${url}/open`, openHeaders, close, pause, retry,
    get signal() { return controller.signal; }, get done() { return done; }, get failure() { return failure; } };
}
