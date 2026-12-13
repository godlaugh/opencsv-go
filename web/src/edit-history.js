// Replay only sparse changes. A splice moves earlier cell edits into the new
// coordinate space. Undo can therefore restore deleted edits without row copies.
export function project(history) {
  const { ops, cursor } = history;
  if (!Array.isArray(ops) || !Number.isInteger(cursor) || cursor < 0 || cursor > ops.length || ops.length > 1000) {
    throw new Error("Invalid draft history");
  }
  const shape = [];
  let cells = new Map();
  for (const op of ops.slice(0, cursor)) {
    if (op.axis) {
      const { axis, at, remove } = op;
      if (!["row", "column"].includes(axis) || !Number.isSafeInteger(at) || at < 0 || typeof remove !== "boolean") {
        throw new Error("Invalid draft structure");
      }
      shape.push({ axis, at, remove });
      const next = new Map();
      for (const previous of cells.values()) {
        if (remove && previous[axis] === at) continue;
        const cell = { ...previous };
        if (cell[axis] >= at) cell[axis] += remove ? -1 : 1;
        next.set(cell.row + ":" + cell.column, cell);
      }
      cells = next;
    } else {
      for (const { row, column, value } of op.batch ?? [op]) {
        if (![row, column].every(n => Number.isSafeInteger(n) && n >= 0) || typeof value !== "string" || /[\r\0]/.test(value)) {
          throw new Error("Invalid draft cell");
        }
        cells.set(row + ":" + column, { row, column, value });
      }
    }
    if (cells.size > 10000 || shape.length > 128) throw new Error("Draft exceeds 10,000 cells or 128 structural changes");
  }
  return { shape, changes: [...cells.values()] };
}

export function append(history, op, replaceLast = false) {
  const ops = history.ops.slice(0, history.cursor - (replaceLast ? 1 : 0));
  ops.push(op);
  return { ops, cursor: ops.length };
}

export function rectangle(row, column, matrix, total, width) {
  const batch = [];
  for (const [y, line] of matrix.entries()) {
    if (row + y >= total || column + line.length > width || batch.length + line.length > 10000) {
      throw new Error("Range exceeds the table or 10,000 cells");
    }
    line.forEach((value, x) => batch.push({ row: row + y, column: column + x, value }));
  }
  if (!batch.length) throw new Error("Empty range");
  return { batch };
}
