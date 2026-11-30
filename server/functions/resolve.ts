// What a `table` parameter names: a file ("sales-50k.csv", or "sales-50k"), one
// of its tables ("budget.xlsx#2", "budget · Q3 (2)", a table id), a result
// ("r_12") or a saved result's name.
import type { Workspace } from "../workspace";
import { FunctionError, type Results } from "./results";
import type { Column, ResultInfo } from "./types";

export interface Relation {
  /** The SQL name: t_<tableId> or r_<n>. */
  name: string;
  columns: Column[];
  /** Workspace paths of the files it comes from. */
  sources: string[];
  /** How people call it. */
  label: string;
  /** A workspace table (not a result): its file id and table number. */
  table?: { fileId: string; index: number };
  result?: ResultInfo;
}

const EXT = /\.(csv|tsv|txt|xlsx|xlsm)$/i;
const plainName = (s: string) => s.replace(EXT, "").replace(/\.(csv|tsv|txt|xlsx|xlsm)(?= ·)/i, "").trim().toLowerCase();

export function resolveTable(value: unknown, ws: Workspace, results: Results): Relation {
  if (typeof value !== "string" || !value.trim()) throw new FunctionError("A table is needed.");
  const v = value.trim();

  const asResult = (r: ResultInfo): Relation => {
    if (r.kind !== "data") throw new FunctionError(`${r.ref} is not a table of rows.`);
    return { name: r.ref, columns: r.columns, sources: r.sources, label: r.savedAs ?? r.ref, result: r };
  };
  if (/^r_\d+$/.test(v)) {
    const r = results.get(v);
    if (!r) throw new FunctionError(`There is no result ${v}.`);
    return asResult(r);
  }
  const saved = results.saved(v);
  if (saved) return asResult(saved);

  const ready = ws.list().filter((f) => f.status === "ready");
  const pick = (fileId: string, index: number): Relation => {
    const f = ready.find((x) => x.id === fileId)!;
    const t = f.tables[index];
    return { name: `t_${t.tableId}`, columns: t.columns, sources: [`files/${f.name}`], label: t.name, table: { fileId, index } };
  };
  for (const f of ready) {
    for (let i = 0; i < f.tables.length; i++) {
      const t = f.tables[i];
      if (v === t.tableId || v === `t_${t.tableId}`) return pick(f.id, i);
    }
  }
  // "budget.xlsx#2" → the second table of budget.xlsx.
  const hash = /^(.*)#(\d{1,3})$/.exec(v);
  const want = plainName(hash ? hash[1] : v);
  for (const f of ready) {
    if (plainName(f.name) === want || f.name.toLowerCase() === (hash ? hash[1] : v).toLowerCase()) {
      const i = hash ? Number(hash[2]) - 1 : 0;
      if (!f.tables[i]) throw new FunctionError(`${f.name} has no table ${i + 1}.`);
      return pick(f.id, i);
    }
    const i = f.tables.findIndex((t) => plainName(t.name) === want);
    if (i >= 0) return pick(f.id, i);
  }
  throw new FunctionError(`There is no table named ${v}.`);
}

export function column(rel: Relation, name: unknown): Column {
  if (typeof name !== "string") throw new FunctionError("A column name is needed.");
  const c = rel.columns.find((x) => x.name === name) ?? rel.columns.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!c) throw new FunctionError(`${rel.label} has no column ${name}.`);
  return c;
}

/** Every name a table parameter can be matched by in a permission rule: as given, the file, its stem, the table's name. */
export function aliasesOf(value: string, rel: Relation | null): string[] {
  const out = new Set([value]);
  if (rel) {
    out.add(rel.label);
    out.add(plainName(rel.label));
    for (const s of rel.sources) { const file = s.replace(/^files\//, ""); out.add(file); out.add(plainName(file)); }
  }
  return [...out];
}
