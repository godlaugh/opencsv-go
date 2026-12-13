import { append, project, rectangle } from "./edit-history.js";

export function setupCopyEditor({ t, tf, selection, parseTSV, openQuery, replaced }) {
  const button = document.querySelector("#editLargeCopy");
  const dialog = document.querySelector("#copyEditor");
  const el = name => dialog.querySelector("#copy" + name);
  const fields = dialog.querySelector("fieldset");
  const value = el("Value");
  const message = el("Message");
  const encoder = new TextEncoder();
  const draftKey = version => "opencsv.copy.v1." + version;
  const empty = () => ({ ops: [], cursor: 0 });
  let control, key, stored, history, cell, page, busy = false;
  let draft, changes, restoreFailed = false;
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
      body: JSON.stringify({ ...control, ...draft, ...body }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
  function checkDraft() {
    if (localStorage.getItem(key) !== stored) throw new Error(t("copyEdit.changed"));
  }
  function install(next, persist = true, checkpoint = true) {
    const text = next.ops.length ? JSON.stringify(next) : null;
    if (next.ops.length > 1000 || (text && encoder.encode(text).length > 1048576)) throw new Error(t("copyEdit.limit"));
    const view = project(next);
    if (persist) {
      checkDraft();
      if (text) {
        if (checkpoint && stored) localStorage.setItem(key + ".previous", stored);
        localStorage.setItem(key, text);
      } else {
        localStorage.removeItem(key + ".previous");
        localStorage.removeItem(key);
      }
      stored = text;
      sync();
    }
    history = next;
    draft = view;
    changes = new Map(view.changes.map(c => [c.row + ":" + c.column, c]));
  }
  function restore() {
    stored = localStorage.getItem(key);
    if (!stored) return;
    try { install(JSON.parse(stored), false); }
    catch (error) {
      const previous = localStorage.getItem(key + ".previous");
      if (!previous || !confirm(t("copyEdit.recover"))) throw error;
      install(JSON.parse(previous), true, false);
    }
    message.textContent = t("copyEdit.restored");
  }
  function render() {
    el("Count").textContent = tf("copyEdit.count", { n: changes.size, k: draft.shape.length });
    el("List").replaceChildren(...Array.from(changes).slice(-100).map(([id, op]) =>
      new Option(`R${op.row + 1} C${op.column + 1}   ${op.value.slice(0, 80)}`, id)));
    el("Undo").disabled = !history.cursor;
    el("Redo").disabled = history.cursor === history.ops.length;
    el("Save").disabled = el("Query").disabled = el("Replace").disabled = !changes.size && !draft.shape.length;
    el("Discard").disabled = !history.ops.length;
    for (const name of ["Apply", "Fill", "InsertRow", "DeleteRow", "InsertColumn", "DeleteColumn"]) el(name).disabled = !cell;
    value.disabled = !cell;
    el("Address").textContent = cell ? tf("copyEdit.address", { row: cell.row + 1, col: cell.column + 1 }) : "";
    value.value = cell?.value ?? "";
  }
  const pending = () => cell && value.value !== cell.value;
  function select(row, column, text) {
    cell = { row, column, value: text };
    el("Row").value = row + 1;
    el("Col").value = column + 1;
    render();
  }
  function report(error) { message.textContent = error.message; }
  async function run(action, allowPending = false) {
    if (busy) return;
    if (!allowPending && pending()) { message.textContent = t("copyEdit.pending"); return; }
    const fromGrid = el("Grid").contains(document.activeElement);
    busy = fields.disabled = el("Close").disabled = true;
    message.textContent = "";
    try { await action(); }
    catch (error) { report(error); }
    finally {
      busy = el("Close").disabled = false;
      fields.disabled = restoreFailed;
      if (fromGrid && dialog.open && cell && !pending()) {
        el("Grid").querySelector(`[aria-label="R${cell.row + 1}C${cell.column + 1}"]`)?.focus();
      }
    }
  }
  function validate(text) {
    if (encoder.encode(text).length > 65536 || /[\r\0]/.test(text)) throw new Error(t("copyEdit.limit"));
  }
  function gridCell(row, column, text) {
    const input = document.createElement("textarea");
    input.rows = 1;
    input.value = text;
    input.setAttribute("aria-label", `R${row + 1}C${column + 1}`);
    input.classList.toggle("changed", changes.has(row + ":" + column));
    let coalesce = false;
    input.onfocus = () => {
      if (pending()) { value.focus(); message.textContent = t("copyEdit.pending"); return; }
      coalesce = false;
      select(row, column, input.value);
    };
    input.oninput = () => {
      try {
        validate(input.value);
        install(append(history, { row, column, value: input.value }, coalesce), true, !coalesce);
        coalesce = true;
        text = input.value;
        input.classList.add("changed");
        select(row, column, text);
        message.textContent = "";
      } catch (error) { input.value = text; report(error); }
    };
    input.onpaste = event => {
      const raw = event.clipboardData.getData("text/plain");
      if (!/[\t\n\r]/.test(raw)) return;
      event.preventDefault();
      run(() => {
        if (raw.length > 1048576) throw new Error(t("copyEdit.limit"));
        return batch(row, column, parseTSV(raw));
      });
    };
    return input;
  }
  function drawPage(row, column) {
    const table = el("Grid");
    table.replaceChildren();
    const header = table.insertRow();
    const end = Math.min(page.col + 6, page.width);
    for (const name of ["#", ...Array.from({ length: end - page.col }, (_, i) => page.col + i + 1)]) {
      header.appendChild(document.createElement("th")).textContent = name;
    }
    page.rows.forEach((line, i) => {
      const tr = table.insertRow();
      tr.appendChild(document.createElement("th")).textContent = page.row + i + 1;
      for (let c = page.col; c < end; c++) {
        tr.insertCell().append(gridCell(page.row + i, c, line[c - page.col] ?? ""));
      }
    });
    el("Size").textContent = `${page.row + 1}–${page.row + page.rows.length} / ${page.total} × ${page.width}`;
    el("Prev").disabled = page.row === 0;
    el("Next").disabled = page.row + page.rows.length >= page.total;
    el("Replace").hidden = !page.replaceable;
    el("Format").textContent = t(page.workbook ? "copyEdit.workbook" : page.valuesOnly ? "copyEdit.values" : "copyEdit.csv");
    select(row, column, page.rows[row - page.row][column - page.col] ?? "");
  }
  async function load(row, column) {
    cell = null;
    render();
    el("Grid").replaceChildren();
    if (![row, column].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error(t("copyEdit.invalid"));
    const start = { row: row - row % 10, col: column - column % 6 };
    page = { ...await request({ page: start }), ...start };
    if (row >= page.total || column >= page.width) throw new Error(t("copyEdit.invalid"));
    drawPage(row, column);
  }
  async function batch(row, column, matrix) {
    const op = rectangle(row, column, matrix, page.total, page.width);
    for (const item of op.batch) validate(item.value);
    install(append(history, op));
    await load(row, column);
  }
  button.onclick = () => run(async () => {
    const target = selection();
    if (!target) return;
    const { row, column, ...source } = target;
    control = source;
    cell = page = null;
    key = draftKey(control.version);
    install(empty(), false);
    el("Path").value = "";
    el("Height").value = el("Width").value = 1;
    el("Replace").hidden = true;
    el("Prev").disabled = el("Next").disabled = true;
    el("Size").textContent = el("Format").textContent = "";
    render();
    dialog.showModal();
    // A failed or declined recovery must not let an empty editor
    // overwrite the unreadable draft or its previous checkpoint.
    restoreFailed = true;
    restore();
    restoreFailed = false;
    await load(draft.shape.length ? 0 : Math.max(row, 0), draft.shape.length ? 0 : Math.max(column, 0));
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
  el("Prev").onclick = () => run(() => load(Math.max(0, page.row - 10), page.col));
  el("Next").onclick = () => run(() => load(page.row + 10, page.col));
  el("List").onchange = () => run(() => {
    const op = changes.get(el("List").value);
    return load(op.row, op.column);
  });
  el("Apply").onclick = () => run(() => pending() && batch(cell.row, cell.column, [[value.value]]), true);
  el("Fill").onclick = () => run(() => {
    const h = el("Height").valueAsNumber, w = el("Width").valueAsNumber;
    if (![h, w].every(n => Number.isInteger(n) && n > 0) || h * w > 10000) throw new Error(t("copyEdit.limit"));
    return batch(cell.row, cell.column, Array(h).fill(Array(w).fill(value.value)));
  }, true);
  for (const axis of ["Row", "Column"]) {
    for (const verb of ["Insert", "Delete"]) {
      el(verb + axis).onclick = () => run(async () => {
        const remove = verb === "Delete";
        if (remove && (axis === "Row" ? page.total : page.width) === 1) throw new Error(t("copyEdit.invalid"));
        const key = axis.toLowerCase();
        install(append(history, { axis: key, at: cell[key], remove }));
        await load(Math.min(cell.row, page.total - (remove && axis === "Row" ? 2 : 1)),
          Math.min(cell.column, page.width - (remove && axis === "Column" ? 2 : 1)));
      });
    }
  }
  for (const [name, delta] of [["Undo", -1], ["Redo", 1]]) {
    el(name).onclick = () => run(async () => {
      const op = history.ops[history.cursor + (delta < 0 ? -1 : 0)];
      install({ ...history, cursor: history.cursor + delta });
      await load(op.axis ? 0 : cell?.row ?? 0, op.axis ? 0 : cell?.column ?? 0);
    });
  }
  el("Discard").onclick = () => run(async () => {
    if (!confirm(t("copyEdit.confirm"))) return;
    install(empty());
    await load(0, 0);
  });
  el("Query").onclick = () => run(async () => {
    checkDraft();
    message.textContent = t("copyEdit.queryName") + "…";
    const payload = await request({ mode: "query" });
    dialog.close();
    openQuery(payload);
  });
  async function save(replace) {
    checkDraft();
    if (replace && !confirm(tf("copyEdit.warning", { path: page.replacePath }))) return;
    const xlsx = /\.xlsx$/i.test(el("Path").value);
    const exportValues = !replace && xlsx && (!page.workbook || draft.shape.length > 0);
    if (!replace && page.workbook && (!xlsx || exportValues) && !confirm(t("copyEdit.confirmValues"))) return;
    message.textContent = t("copyEdit.saving");
    const saved = await request(replace ? { mode: "replace" } : { path: el("Path").value, exportValues });
    const notice = replace ? tf("copyEdit.backup", { path: saved.backup }) : tf("copyEdit.saved", { path: saved.value });
    message.textContent = notice;
    try { install(empty()); }
    catch (error) { message.textContent += " " + error.message; if (!replace) return; }
    if (replace) { dialog.close(); replaced(message.textContent); }
    else { await load(0, 0); }
  }
  el("Save").onclick = () => run(() => save(false));
  el("Replace").onclick = () => run(() => save(true));
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (busy || !(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === "z" && event.target.closest("#copyGrid")) {
      event.preventDefault();
      el(event.shiftKey ? "Redo" : "Undo").click();
    } else if (event.key === "Enter") {
      event.preventDefault();
      el("Apply").click();
    } else if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      el("Save").click();
    }
  };
  dialog.onclose = () => {
    cell = page = stored = control = null;
    install(empty(), false);
    el("Path").value = message.textContent = "";
    el("Grid").replaceChildren();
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
