const keys = ["opencsv-saved-filters", "opencsv-recent-filters", "opencsv-saved-sorts"];
const collection = value => Array.isArray(value) ? value : [];

// IndexedDB is authoritative once a collection is written. Small legacy mirrors
// remain readable by older builds; oversized conditions never enter localStorage.
export async function openPresetStore({ indexedDB = globalThis.indexedDB, storage = globalThis.localStorage } = {}) {
  const cache = new Map(keys.map(key => {
    try { return [key, collection(JSON.parse(storage.getItem(key) || "[]"))]; } catch { return [key, []]; }
  }));
  let database, failure;
  try {
    database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("opencsv-saved-views", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("collections");
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Saved views database is blocked by another window"));
      request.onsuccess = () => resolve(request.result);
    });
    database.onversionchange = () => database.close();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction("collections", "readonly");
      for (const key of keys) {
        const request = transaction.objectStore("collections").get(key);
        request.onsuccess = () => { if (request.result !== undefined) cache.set(key, collection(request.result)); };
      }
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error);
    });
  } catch (error) { failure = error; }
  let tail = Promise.resolve();
  return {
    read: key => cache.get(key) || [],
    write(key, value) {
      const pending = tail.catch(() => {}).then(async () => {
        if (failure) throw failure;
        if (!keys.includes(key)) throw new Error("Unknown saved-view collection");
        let next;
        await new Promise((resolve, reject) => {
          const transaction = database.transaction("collections", "readwrite");
          const store = transaction.objectStore("collections");
          let changeError;
          const previous = store.get(key);
          previous.onsuccess = () => {
            try {
              next = typeof value === "function" ? value(collection(previous.result ?? cache.get(key))) : value;
              store.put(next, key);
            } catch (error) { changeError = error; transaction.abort(); }
          };
          transaction.oncomplete = resolve;
          transaction.onabort = () => reject(changeError || transaction.error || new Error("Saved views transaction aborted"));
        });
        cache.set(key, next);
        try {
          const text = JSON.stringify(next);
          if (text.length <= 128 << 10) storage.setItem(key, text);
          else storage.removeItem(key);
        } catch { /* The durable IndexedDB transaction already succeeded. */ }
      });
      tail = pending;
      return pending;
    },
  };
}
