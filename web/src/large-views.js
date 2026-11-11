const identityKeys = ["documentId", "generation", "worksheet", "viewVersion", "jobId"];

export const queryIdentity = status => Object.fromEntries(identityKeys.map(key => [key, status?.[key]]));
export const sameQueryIdentity = (left, right) => Boolean(left && right) &&
  identityKeys.every(key => (left[key] ?? "") === (right[key] ?? ""));

// Starts are serialized per document and consumed even after a tab closes, so a
// late response always has an owner that can join its server-side worker.
export function createLargeViews({ onChange, onPending, onError, request = fetch, pollDelay = 200 }) {
  const jobs = new Map();
  const changes = new Map();
  const tails = new Map();
  const lifetimes = new Map();

  async function post(path, body, signal) {
    const response = await request(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "view request failed");
    return payload;
  }

  function stop(job) {
    clearTimeout(job?.timer);
    job?.controller.abort();
  }

  function publish(job, next) {
    if (!sameQueryIdentity(job.status, next)) throw new Error("view identity changed");
    if (next.rows < job.status.rows || next.processedRows < job.status.processedRows ||
      (job.status.state !== "running" && next.state === "running")) return;
    job.status = next;
    if (!changes.has(next.documentId)) onChange(job);
  }

  async function poll(job) {
    const id = job.status.documentId;
    if (jobs.get(id) !== job || job.polling || job.status.state !== "running" || !job.status.active) return;
    job.polling = true;
    try {
      const next = await post("/api/view/status", queryIdentity(job.status), job.controller.signal);
      if (jobs.get(id) === job) publish(job, next);
    } catch (error) {
      if (jobs.get(id) === job && error.name !== "AbortError") {
        publish(job, { ...job.status, state: "failed", totalFinal: false, error: error.message });
        void post("/api/filter/cancel", queryIdentity(job.status)).catch(() => {});
      }
    } finally {
      job.polling = false;
      if (jobs.get(id) === job && job.status.state === "running" && !job.cancelRequested) {
        job.timer = setTimeout(() => void poll(job), pollDelay);
      }
    }
  }

  function remember(status, descriptor = null, preserveCol = 0) {
    const previous = jobs.get(status.documentId);
    stop(previous);
    const job = { status, descriptor, preserveCol, controller: new AbortController(), timer: 0, polling: false };
    jobs.set(status.documentId, job);
    return job;
  }

  async function cancelJob(job) {
    if (!job?.status.active || job.status.state !== "running") return;
    job.cancelRequested = true;
    clearTimeout(job.timer);
    try {
      const next = await post("/api/filter/cancel", queryIdentity(job.status), job.controller.signal);
      if (jobs.get(next.documentId) === job) publish(job, next);
    } catch (error) {
      job.cancelRequested = false;
      if (jobs.get(job.status.documentId) === job && error.name !== "AbortError") {
        onError(job.status.documentId, job.status.generation, error);
        job.timer = setTimeout(() => void poll(job), pollDelay);
      }
    }
  }

  function change({ documentId, generation, options, descriptor, preserveCol = 0 }) {
    const previous = tails.get(documentId);
    if (!lifetimes.has(documentId)) lifetimes.set(documentId, {});
    const lifetime = lifetimes.get(documentId);
    const live = () => lifetimes.get(documentId) === lifetime;
    const token = { generation, cancelled: false };
    changes.set(documentId, token);
    onPending(documentId);
    const pending = (async () => {
      await previous?.catch(() => {});
      if (changes.get(documentId) !== token || token.cancelled || !live()) return false;
      try {
        const next = await post(options ? "/api/filter/start" : "/api/view/clear", { documentId, generation, options });
        if (!live()) {
          if (next.active) await post("/api/filter/cancel", queryIdentity(next)).catch(() => {});
          return false;
        }
        const job = remember(next, descriptor, preserveCol);
        if (token.cancelled) await cancelJob(job);
        return changes.get(documentId) === token;
      } catch (error) {
        if (live() && changes.get(documentId) === token) onError(documentId, generation, error);
        return false;
      } finally {
        if (changes.get(documentId) === token) changes.delete(documentId);
        const job = jobs.get(documentId);
        if (live() && !changes.has(documentId) && job) {
          onChange(job);
          void poll(job);
        }
        onPending(documentId);
      }
    })();
    token.promise = pending;
    tails.set(documentId, pending);
    void pending.finally(() => {
      if (tails.get(documentId) === pending) tails.delete(documentId);
      if (changes.get(documentId) === token) {
        changes.delete(documentId);
        const job = jobs.get(documentId);
        if (job) { onChange(job); void poll(job); }
        onPending(documentId);
      }
    });
    return pending;
  }

  function forget(id, cancel = false) {
    lifetimes.delete(id);
    changes.delete(id);
    const job = jobs.get(id);
    jobs.delete(id);
    stop(job);
    if (cancel && job?.status.active && job.status.state === "running") {
      void post("/api/filter/cancel", queryIdentity(job.status)).catch(() => {});
    }
  }

  return {
    change,
    get: id => jobs.get(id),
    pending: id => changes.get(id),
    forget,
    restore(status) {
      if (!status) return null;
      const known = jobs.get(status.documentId);
      if (known?.status.generation === status.generation && known.status.viewVersion >= status.viewVersion) {
        if (sameQueryIdentity(known.status, status) && status.rows >= known.status.rows &&
          (known.status.state === "running" || status.state !== "running")) known.status = status;
        return known;
      }
      if (known && known.status.generation !== status.generation) forget(status.documentId);
      const job = remember(status);
      void poll(job);
      return job;
    },
    async cancel(id) {
      const token = changes.get(id);
      if (token) {
        token.cancelled = true;
        onPending(id);
        await token.promise;
      } else await cancelJob(jobs.get(id));
    },
    close() {
      for (const id of new Set([...jobs.keys(), ...changes.keys()])) forget(id, true);
    },
  };
}
