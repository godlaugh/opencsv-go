// Drafts contain operations only. Coordinates always refer to original records,
// even when the user selected a cell in a sorted or filtered view.
export function setupCopyEditor({ t, tf, selection }) {
  const button = document.querySelector("#editLargeCopy");
  const dialog = document.querySelector("#copyEditor");
  const el = name => dialog.querySelector("#copy" + name);
  const fields = dialog.querySelector("fieldset");
  const value = el("Value");
  const message = el("Message");
  const encoder = new TextEncoder();
  const draftKey = version => "opencsv.copy.v1." + version;
  let control, key, stored, history, cell, changes, busy = false;
  const sync = () => {
    const version = selection()?.version;
    button.hidden = !version;
    if (!version) return;
    button.textContent = t("copyEdit.title");
    try {
      if (localStorage.getItem(draftKey(version))) button.textContent = t("copyEdit.draft");
    } catch { /* Opening the dialog reports storage errors. */ }
  };
  async function request(body) {
    const response = await fetch("/api/large/edit-copy", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...control, ...body }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data.value;
  }
  function checkDraft() {
    if (localStorage.getItem(key) !== stored) throw new Error(t("copyEdit.changed"));
  }
  function commit(next) {
    const text = next.ops.length ? JSON.stringify(next) : null;
    if (next.ops.length > 1000 || (text && encoder.encode(text).length > 1048576)) throw new Error(t("copyEdit.limit"));
    checkDraft();
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
    stored = text;
    history = next;
    sync();
  }
  function current() {
    return changes.get(cell.row + ":" + cell.column)?.value ?? cell.original;
  }
  const pending = () => cell && value.value !== current();
  function render() {
    changes = new Map();
    for (const op of history.ops.slice(0, history.cursor)) {
      changes.set(op.row + ":" + op.column, op);
    }
    el("Count").textContent = tf("copyEdit.count", { n: changes.size });
    el("List").replaceChildren(...Array.from(changes, ([id, op]) =>
      new Option(`R${op.row + 1} C${op.column + 1}   ${op.value.slice(0, 80)}`, id)));
    el("Undo").disabled = !history.cursor;
    el("Redo").disabled = history.cursor === history.ops.length;
    el("Save").disabled = !changes.size;
    el("Discard").disabled = !history.ops.length;
    el("Apply").disabled = value.disabled = !cell;
    el("Address").textContent = cell ? tf("copyEdit.address", { row: cell.row + 1, col: cell.column + 1 }) : "";
    value.value = cell ? current() : "";
  }
  async function load(row, column) {
    cell = null;
    render();
    if (![row, column].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error(t("copyEdit.invalid"));
    const original = await request({ cell: { row, col: column } });
    cell = { row, column, original };
    el("Row").value = row + 1;
    el("Col").value = column + 1;
    render();
  }
  async function run(action, allowPending = false) {
    if (busy) return;
    if (!allowPending && pending()) { message.textContent = t("copyEdit.pending"); return; }
    busy = fields.disabled = el("Close").disabled = true;
    message.textContent = "";
    try { await action(); }
    catch (error) { message.textContent = error.message; }
    finally { busy = fields.disabled = el("Close").disabled = false; }
  }
  button.onclick = () => run(async () => {
    const target = selection();
    if (!target) return;
    const { row, column, ...source } = target;
    control = source;
    cell = null;
    key = draftKey(control.version);
    history = { ops: [], cursor: 0 };
    el("Path").value = "";
    render();
    dialog.showModal();
    stored = localStorage.getItem(key);
    if (stored) {
      history = JSON.parse(stored);
      render();
      message.textContent = t("copyEdit.restored");
    }
    await load(row, column);
  }, true);
  for (const name of ["Row", "Col"]) {
    el(name).oninput = () => {
      if (pending()) {
        el("Row").value = cell.row + 1;
        el("Col").value = cell.column + 1;
        message.textContent = t("copyEdit.pending");
        return;
      }
      cell = null;
      render();
    };
  }
  el("Load").onclick = () => run(() => load(el("Row").valueAsNumber - 1, el("Col").valueAsNumber - 1));
  el("List").onchange = () => run(() => {
    const op = changes.get(el("List").value);
    return load(op.row, op.column);
  });
  el("Apply").onclick = () => run(() => {
    if (!pending()) return;
    if (encoder.encode(value.value).length > 65536) throw new Error(t("copyEdit.limit"));
    const ops = history.ops.slice(0, history.cursor);
    ops.push({ row: cell.row, column: cell.column, value: value.value });
    commit({ ops, cursor: ops.length });
    render();
  }, true);
  for (const [name, delta] of [["Undo", -1], ["Redo", 1]]) {
    el(name).onclick = () => run(() => {
      commit({ ...history, cursor: history.cursor + delta });
      render();
    });
  }
  el("Discard").onclick = () => run(() => {
    if (!confirm(t("copyEdit.confirm"))) return;
    commit({ ops: [], cursor: 0 });
    render();
  });
  el("Save").onclick = () => run(async () => {
    checkDraft();
    message.textContent = t("copyEdit.saving");
    const path = await request({ path: el("Path").value, changes: [...changes.values()] });
    message.textContent = tf("copyEdit.saved", { path });
    try {
      commit({ ops: [], cursor: 0 });
      render();
    } catch (error) {
      // The copy is already on disk. Never clear a newer draft from another tab.
      message.textContent += " " + error.message;
    }
  });
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (busy || !(event.ctrlKey || event.metaKey)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      el("Apply").click();
    } else if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      el("Save").click();
    }
  };
  dialog.onclose = () => {
    cell = stored = control = null;
    history = { ops: [], cursor: 0 };
    el("Path").value = message.textContent = "";
    render();
  };
  dialog.oncancel = event => {
    if (busy || (pending() && !confirm(t("copyEdit.leave")))) event.preventDefault();
  };
  el("Close").onclick = () => {
    if (!pending() || confirm(t("copyEdit.leave"))) dialog.close();
  };
  return sync;
}
