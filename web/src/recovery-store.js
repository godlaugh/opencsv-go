const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("opencsv-recovery", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new Error("Recovery database is blocked by another window"));
});

async function transact(change) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("drafts", change ? "readwrite" : "readonly");
    const store = transaction.objectStore("drafts");
    let drafts = [];
    if (change) change(store);
    const request = store.getAll();
    request.onsuccess = () => {
      drafts = request.result.sort((left, right) => right.updatedAt - left.updatedAt);
      if (change) {
        for (const draft of drafts.slice(5)) store.delete(draft.id);
        drafts = drafts.slice(0, 5);
      }
    };
    transaction.oncomplete = () => resolve(drafts);
    transaction.onabort = () => reject(transaction.error || new Error("Recovery transaction aborted"));
    transaction.onerror = () => reject(transaction.error);
  });
}

export const recoveryStore = {
  read: () => transact(),
  put: (draft) => transact((store) => store.put(draft)),
  remove: (id) => transact((store) => store.delete(id)),
};
