import { stageQueryOptions } from "./query-transport.js";

const identityKeys = ["documentId", "generation", "worksheet", "viewVersion", "jobId"];

export const queryIdentity = status => Object.fromEntries(identityKeys.map(key => [key, status?.[key]]));
export const sameQueryIdentity = (left, right) => Boolean(left && right) &&
  identityKeys.every(key => (left[key] ?? "") === (right[key] ?? ""));

const searchPhases = { queued: 1, "scanning-source": 2, ordering: 3, complete: 4 };

// A match page can carry an older snapshot than the latest status poll. The
// physical source cursor advances while the published view prefix stays fixed.
export function acceptLargeSearchProgress(previous, next) {
  if (!previous) return true;
  if (previous.state !== "running" && next.state === "running") return false;
  if (next.matches < previous.matches || next.processedRows < previous.processedRows) return false;
  if (next.state === "running" && (next.sourceRowsScanned || 0) < (previous.sourceRowsScanned || 0)) return false;
  return previous.state !== "running" || next.state !== "running" ||
    (searchPhases[next.phase] || 0) >= (searchPhases[previous.phase] || 0);
}

// Starts are serialized per document and consumed even after a tab closes, so a
// late response always has an owner that can join its server-side worker.
export function createLargeViews({ onChange, onPending, onError, request = fetch, pollDelay = 200, sortFailureMessage = message => message }) {
  const jobs = new Map();
  const sorts = new Map();
  const changes = new Map();
  const tails = new Map();
  const lifetimes = new Map();
  const statusWaitMs = Math.min(pollDelay, 1000);

  async function post(path, body, signal) {
    const response = await request(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal });
    const payload = await response.json();
    if (!response.ok) {
      const error = new Error(payload.error || "view request failed");
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function stop(job) {
    clearTimeout(job?.timer);
    job?.controller.abort();
  }

  function reportError(id, generation, error) {
    const job = jobs.get(id);
    if (job?.status.generation === generation) job.error = error.message;
    onError(id, generation, error);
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
    const waitForMs = job.statusObserved ? statusWaitMs : 0;
    job.statusObserved = true;
    try {
      const next = await post("/api/view/status", { ...queryIdentity(job.status), waitForMs }, job.controller.signal);
      if (jobs.get(id) === job) publish(job, next);
    } catch (error) {
      if (jobs.get(id) === job && error.name !== "AbortError") {
        publish(job, { ...job.status, state: "failed", totalFinal: false, error: error.message });
        void post("/api/filter/cancel", queryIdentity(job.status)).catch(() => {});
      }
    } finally {
      job.polling = false;
      if (jobs.get(id) === job && job.status.state === "running" && !job.cancelRequested) {
        // Seed the first prefix immediately, then spend the progress interval server-side.
        job.timer = setTimeout(() => void poll(job), pollDelay - statusWaitMs);
      }
    }
  }

  function remember(status, descriptor = null, preserveCol = 0) {
    const previous = jobs.get(status.documentId);
    stop(previous);
    const job = { status, descriptor, preserveCol, error: "", controller: new AbortController(), timer: 0, polling: false };
    jobs.set(status.documentId, job);
    return job;
  }

  function retireSort(id) {
    stop(sorts.get(id));
    sorts.delete(id);
  }

  function acceptSort(job, next) {
    if (sorts.get(next.documentId) !== job) return;
    if (!sameQueryIdentity(job.status, next)) throw new Error("sort identity changed");
    job.status = next;
    if (next.result) {
      const result = next.result;
      if (result.documentId !== next.documentId || result.generation !== next.generation ||
        (result.worksheet || "") !== (next.worksheet || "") || result.viewVersion < next.viewVersion ||
        !result.totalFinal || result.state !== "ready") throw new Error("invalid sorted view");
      retireSort(next.documentId);
      const known = jobs.get(next.documentId);
      if (!known || known.status.viewVersion <= result.viewVersion) {
        const accepted = remember(result, job.descriptor, job.preserveCol);
        if (!changes.has(next.documentId)) onChange(accepted);
      }
    } else if (["failed", "cancelled"].includes(next.state)) {
      retireSort(next.documentId);
      const accepted = jobs.get(next.documentId);
      if (next.error) reportError(next.documentId, next.generation, new Error(sortFailureMessage(next.error)));
      else if (accepted) accepted.error = "";
      if (accepted && !changes.has(next.documentId)) onChange(accepted);
    }
    onPending(next.documentId);
  }

  // Status polling can publish a backend map. Starts/cancels wait for an already
  // issued poll, so its result is consumed before replacing the candidate.
  function pollSort(job) {
    const id = job?.status.documentId;
    if (!job || sorts.get(id) !== job || job.polling || job.cancelRequested || changes.has(id)) return;
    job.polling = (async () => {
      try {
        const next = await post("/api/sort/status", queryIdentity(job.status), job.controller.signal);
        acceptSort(job, next);
      } catch (error) {
        if (sorts.get(id) === job && error.name !== "AbortError") {
          if ([400, 404].includes(error.status)) {
            retireSort(id);
            onPending(id);
          }
          reportError(id, job.status.generation, error);
        }
      } finally {
        job.polling = null;
        if (sorts.get(id) === job && !job.cancelRequested && !changes.has(id)) {
          job.timer = setTimeout(() => void pollSort(job), pollDelay);
        }
      }
    })();
    return job.polling;
  }

  function rememberSort(status, descriptor, preserveCol) {
    retireSort(status.documentId);
    const job = { status, descriptor, preserveCol, controller: new AbortController(), timer: 0, polling: null };
    sorts.set(status.documentId, job);
    acceptSort(job, status);
    return job;
  }

  async function cancelSort(job) {
    job.cancelRequested = true;
    clearTimeout(job.timer);
    onPending(job.status.documentId);
    await job.polling;
    if (sorts.get(job.status.documentId) !== job) return;
    try {
      acceptSort(job, await post("/api/sort/cancel", queryIdentity(job.status), job.controller.signal));
    } catch (error) {
      job.cancelRequested = false;
      if (sorts.get(job.status.documentId) === job && error.name !== "AbortError") {
        reportError(job.status.documentId, job.status.generation, error);
        job.timer = setTimeout(() => void pollSort(job), pollDelay);
      }
    }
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
        reportError(job.status.documentId, job.status.generation, error);
        job.timer = setTimeout(() => void poll(job), pollDelay);
      }
    }
  }

  function change({ documentId, generation, options, sortKeys, descriptor, resolveDescriptor, preserveCol = 0 }) {
    const previous = tails.get(documentId);
    if (!lifetimes.has(documentId)) lifetimes.set(documentId, {});
    const lifetime = lifetimes.get(documentId);
    const live = () => lifetimes.get(documentId) === lifetime;
    const token = { generation, kind: sortKeys ? "sort" : options ? "filter" : "clear", cancelled: false, controller: new AbortController() };
    changes.get(documentId)?.controller.abort();
    const accepted = jobs.get(documentId);
    if (accepted?.status.generation === generation) accepted.error = "";
    changes.set(documentId, token);
    onPending(documentId);
    const pending = (async () => {
      await previous?.catch(() => {});
      await sorts.get(documentId)?.polling;
      if (changes.get(documentId) !== token || token.cancelled || !live()) return false;
      try {
        const path = sortKeys ? "/api/sort/start" : options ? "/api/filter/start" : "/api/view/clear";
        const staged = await stageQueryOptions(sortKeys ? { keys: sortKeys, ...(options ? { filter: options } : {}) } : options,
          { request, signal: token.controller.signal });
        let next;
        try {
          if (!live() || changes.get(documentId) !== token || token.cancelled) return false;
          next = await post(path, { documentId, generation, ...(staged.optionsSource ? { optionsSource: staged.optionsSource } : { options: staged.options }) });
        } finally { await staged.release().catch(() => {}); }
        if (!live()) {
          if (sortKeys || next.pendingSort) {
            await post("/api/sort/cancel", queryIdentity(next.pendingSort || next)).catch(() => {});
          } else if (next.active) await post("/api/filter/cancel", queryIdentity(next)).catch(() => {});
          return false;
        }
        let descriptorError;
        if (resolveDescriptor && changes.get(documentId) === token && !token.cancelled) {
          try { descriptor = await resolveDescriptor(next, token.controller.signal); }
          catch (error) { descriptorError = error; }
        }
        if (!live()) {
          if (sortKeys || next.pendingSort) await post("/api/sort/cancel", queryIdentity(next.pendingSort || next)).catch(() => {});
          else if (next.active) await post("/api/filter/cancel", queryIdentity(next)).catch(() => {});
          return false;
        }
        const known = jobs.get(documentId);
        if (sortKeys) {
          rememberSort(next, descriptor === undefined ? known?.descriptor : descriptor, preserveCol);
        } else if (next.pendingSort) {
          remember({ ...next, pendingSort: undefined }, known?.descriptor, preserveCol);
          rememberSort({ ...next.pendingSort, state: "running", phase: "queued", rows: 0, processedRows: 0 }, descriptor, preserveCol);
        } else {
          retireSort(documentId);
          remember(next, descriptor, preserveCol);
        }
        if (descriptorError && changes.get(documentId) === token && !token.cancelled) reportError(documentId, generation, descriptorError);
        if (token.cancelled) {
          const sort = sorts.get(documentId);
          if (sort) await cancelSort(sort);
          else await cancelJob(jobs.get(documentId));
        }
        return changes.get(documentId) === token;
      } catch (error) {
        if (live() && changes.get(documentId) === token && error.name !== "AbortError") reportError(documentId, generation, error);
        return false;
      } finally {
        if (changes.get(documentId) === token) changes.delete(documentId);
        const job = jobs.get(documentId);
        if (live() && !changes.has(documentId) && job) {
          onChange(job);
          void poll(job);
        }
        if (live()) void pollSort(sorts.get(documentId));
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
        void pollSort(sorts.get(documentId));
        onPending(documentId);
      }
    });
    return pending;
  }

  function forget(id, cancel = false) {
    lifetimes.delete(id);
    changes.get(id)?.controller.abort();
    changes.delete(id);
    const job = jobs.get(id);
    const sort = sorts.get(id);
    retireSort(id);
    jobs.delete(id);
    stop(job);
    if (cancel && job?.status.active && job.status.state === "running") {
      void post("/api/filter/cancel", queryIdentity(job.status)).catch(() => {});
    }
    if (cancel && sort) void post("/api/sort/cancel", queryIdentity(sort.status)).catch(() => {});
  }

  return {
    change,
    get: id => jobs.get(id),
    sorting: id => sorts.get(id),
    pending: id => changes.get(id),
    forget,
    restore(status) {
      if (!status) return null;
      const known = jobs.get(status.documentId);
      const sort = sorts.get(status.documentId);
      if (sort && status.generation === sort.status.generation && status.jobId === sort.status.jobId &&
        status.viewVersion > sort.status.viewVersion && status.totalFinal) {
        retireSort(status.documentId);
        return remember(status, sort.descriptor, sort.preserveCol);
      }
      if (known?.status.generation === status.generation && known.status.viewVersion >= status.viewVersion) {
        if (sameQueryIdentity(known.status, status) && status.rows >= known.status.rows &&
          (known.status.state === "running" || status.state !== "running")) known.status = status;
        return known;
      }
      if (known && known.status.generation !== status.generation) forget(status.documentId);
      const job = remember(status);
      if ((!known || known.status.generation !== status.generation) && status.pendingSort) {
        rememberSort({ ...status.pendingSort, state: "running", phase: "queued", rows: 0, processedRows: 0 }, null, 0);
        void pollSort(sorts.get(status.documentId));
      }
      void poll(job);
      return job;
    },
    async cancel(id) {
      const token = changes.get(id);
      if (token) {
        token.cancelled = true;
        token.controller.abort();
        onPending(id);
        await token.promise;
      }
      const sort = sorts.get(id);
      if (sort) await cancelSort(sort);
      else await cancelJob(jobs.get(id));
    },
    close() {
      for (const id of new Set([...jobs.keys(), ...sorts.keys(), ...changes.keys()])) forget(id, true);
    },
  };
}
