// K7 · Run mode: a line typed after "!" in the AI panel runs functions on this device,
// without the AI. Shared by the panel (completion, hints, asking for what's missing) and
// the server (which reads the line again before running it), so both read it the same way.
//
//   lookup clients_prod Nom,Ville clients_formation Name,City Segment duplicates=flag
//   stack_tables livres_* | filter_month "Expédié le" 2026-10 | export_result csv
//
// - Words fill the function's inputs in the order it declares them; name=value sets any.
// - A list is comma-separated, no spaces (Nom,Ville). "Double quotes" for spaces.
// - A table: a file name (with or without its extension), a kept name, r_12, or $ (the
//   last result; $2 the one before). Several tables may be a pattern: livres_*.
// - | hands each result to the next function: as its first table input not given.
// - help, open and review are the panel's own words, not functions.

export interface CmdParam { name: string; type: string; description: string; required?: boolean; of?: string; values?: string[] }
export interface CmdFn { id: string; description: string; result?: string; params: CmdParam[]; /** The job it is listed under. */ group?: string }
export interface CmdTable { name: string; detail: string; kind: "file" | "kept" | "result"; columns: { name: string; type: string }[] }

export const BUILTINS: Record<string, string> = {
  help: "help on a function: help lookup",
  open: "open a result as a table tab: open $",
  review: "accept or reject close matches: review $",
};

// ── tokens ────────────────────────────────────────────────────────────────────

export interface Token {
  /** The text as typed, quotes included. */
  raw: string;
  start: number;
  end: number;
  /** name= when the word sets an input by name. */
  key?: string;
  /** The value: quotes removed. */
  value: string;
  /** Where the value starts in the line. */
  valueStart: number;
  /** The value split at commas outside quotes, quotes removed. */
  items: string[];
  /** Where the last item starts (for completing it). */
  lastItemStart: number;
  /** A quote was opened and not closed. */
  open?: boolean;
}

export interface Stage { start: number; end: number; tokens: Token[] }

/** Split a line (without the "!") into stages at | and words at spaces, outside quotes. */
export function tokenize(line: string): Stage[] {
  const stages: Stage[] = [];
  let tokens: Token[] = [];
  let stageStart = 0;
  let i = 0;
  const n = line.length;
  while (i <= n) {
    while (i < n && /\s/.test(line[i])) i++;
    if (i >= n) break;
    if (line[i] === "|") {
      stages.push({ start: stageStart, end: i, tokens });
      tokens = [];
      stageStart = i + 1;
      i++;
      continue;
    }
    const start = i;
    let quoted = false;
    let cur = "";
    const items: string[] = [];
    let itemStart = start;
    let key: string | undefined;
    let valueStart = start;
    let value = "";
    while (i < n) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"') { quoted = false; i++; continue; }
        cur += ch; value += ch; i++; continue;
      }
      if (/\s/.test(ch) || ch === "|") break;
      if (ch === '"') { quoted = true; i++; continue; }
      if (ch === "=" && key === undefined && /^[a-z_][a-z0-9_]*$/i.test(cur) && items.length === 0) {
        key = cur; cur = ""; value = ""; i++; valueStart = i; itemStart = i; continue;
      }
      if (ch === ",") { items.push(cur); cur = ""; value += ch; i++; itemStart = i; continue; }
      cur += ch; value += ch; i++;
    }
    items.push(cur);
    tokens.push({ raw: line.slice(start, i), start, end: i, key, value, valueStart, items, lastItemStart: itemStart, ...(quoted ? { open: true } : {}) });
  }
  stages.push({ start: stageStart, end: n, tokens });
  return stages;
}

/** A value as it must be typed: quoted when it holds a space, a comma, a quote or |. */
export const quote = (v: string) => (/[\s,"|=]/.test(v) || v === "" ? `"${v.replace(/"/g, "")}"` : v);

// ── reading a line ─────────────────────────────────────────────────────────────

export interface ParsedStage {
  fn: string;
  known: boolean;
  /** Values as the function takes them. */
  params: Record<string, unknown>;
  /** The input filled by the previous stage's result (|). */
  piped?: string;
  /** Required inputs not given. */
  missing: string[];
  errors: string[];
}
export interface Parsed { builtin?: { name: string; args: string[] }; stages: ParsedStage[]; errors: string[] }

const TABLE_TYPES = ["table", "tables"];

/** Close words, for "did you mean". */
function near(word: string, options: string[]): string | undefined {
  const w = word.toLowerCase();
  let best: string | undefined, score = Infinity;
  for (const o of options) {
    const d = distance(w, o.toLowerCase());
    if (d < score) { score = d; best = o; }
  }
  return best && score <= Math.max(2, Math.floor(w.length / 3)) ? best : undefined;
}
function distance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return dp[b.length];
}

/** One word's value for an input of this type, or why it doesn't fit. */
export function convert(p: CmdParam, t: Pick<Token, "value" | "items">): { value?: unknown; error?: string } {
  const v = t.value;
  switch (p.type) {
    case "tables": case "columns": {
      const items = t.items.map((x) => x.trim()).filter(Boolean);
      return items.length ? { value: items } : { error: `${p.name} needs at least one name.` };
    }
    case "number": {
      const x = Number(v.replace(",", "."));
      return v.trim() !== "" && Number.isFinite(x) ? { value: x } : { error: `${p.name} is a number, not "${v}".` };
    }
    case "boolean": {
      const s = v.toLowerCase();
      if (["yes", "y", "true", "1", "on"].includes(s)) return { value: true };
      if (["no", "n", "false", "0", "off"].includes(s)) return { value: false };
      return { error: `${p.name} is yes or no.` };
    }
    case "month":
      return /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? { value: v } : { error: `${p.name} is a month written YYYY-MM, like 2026-10.` };
    case "filter": case "sort":
      try { return { value: JSON.parse(v) }; } catch { return { error: `${p.name} is written as JSON.` }; }
    default:
      if (p.values && !p.values.includes(v)) return { error: `${p.name} is ${p.values.slice(0, -1).join(", ")}${p.values.length > 1 ? " or " : ""}${p.values.at(-1)}.` };
      return { value: v };
  }
}

/** Read a line (without "!") against the functions. Tables stay as typed; the server resolves them. */
export function parse(line: string, fns: CmdFn[]): Parsed {
  const stages = tokenize(line);
  const out: Parsed = { stages: [], errors: [] };
  const first = stages[0]?.tokens[0];
  if (!first) { out.errors.push("Type a function's name, or help."); return out; }
  if (stages.length === 1 && !first.key && BUILTINS[first.value]) {
    out.builtin = { name: first.value, args: stages[0].tokens.slice(1).map((t) => t.value) };
    return out;
  }
  const byId = new Map(fns.map((f) => [f.id, f]));
  stages.forEach((st, si) => {
    const [head, ...args] = st.tokens;
    if (!head) { out.errors.push(si === 0 ? "Type a function's name." : `Nothing after | (step ${si + 1}).`); return; }
    const f = byId.get(head.value);
    const ps: ParsedStage = { fn: head.value, known: !!f, params: {}, missing: [], errors: [] };
    out.stages.push(ps);
    if (!f) {
      const m = BUILTINS[head.value] ? ` ${head.value} works alone, not in a pipeline.` : (() => { const s = near(head.value, fns.map((x) => x.id)); return s ? ` Did you mean ${s}?` : ""; })();
      ps.errors.push(`There is no function ${head.value}.${m}`);
      return;
    }
    // The previous result goes to the first table input this step doesn't set by name.
    if (si > 0) {
      const named = new Set(args.filter((a) => a.key).map((a) => a.key!));
      const tp = f.params.find((p) => TABLE_TYPES.includes(p.type) && !named.has(p.name));
      if (tp) { ps.piped = tp.name; ps.params[tp.name] = tp.type === "tables" ? ["$"] : "$"; }
      else ps.errors.push(`${f.id} has no table input left for the result of step ${si}.`);
    }
    const order = f.params.filter((p) => p.name !== ps.piped);
    let pos = 0;
    const named = new Set(args.filter((a) => a.key).map((a) => a.key!));
    for (const a of args) {
      let p: CmdParam | undefined;
      if (a.key) {
        p = f.params.find((x) => x.name === a.key);
        if (!p) { const s = near(a.key, f.params.map((x) => x.name)); ps.errors.push(`${f.id} has no input ${a.key}.${s ? ` Did you mean ${s}?` : ""}`); continue; }
      } else {
        while (pos < order.length && (named.has(order[pos].name) || order[pos].name in ps.params)) pos++;
        p = order[pos++];
        if (!p) { ps.errors.push(`${f.id} takes ${f.params.length} input${f.params.length === 1 ? "" : "s"}; "${a.value}" is one too many.`); continue; }
      }
      if (a.open) { ps.errors.push(`A quote isn't closed in ${p.name}.`); continue; }
      const c = convert(p, a);
      if (c.error) ps.errors.push(c.error); else ps.params[p.name] = c.value;
    }
    ps.missing = f.params.filter((p) => p.required && !(p.name in ps.params)).map((p) => p.name);
  });
  for (const s of out.stages) out.errors.push(...s.errors);
  return out;
}

/** How a step reads, all inputs named: lookup(source clients_prod, source_keys [Nom, Ville]). */
export function readAs(s: Pick<ParsedStage, "fn" | "params">): string {
  const v = (x: unknown): string => (Array.isArray(x) ? `[${x.map(v).join(", ")}]` : typeof x === "string" ? (/[\s,]/.test(x) || x === "" ? `"${x}"` : x) : typeof x === "boolean" ? (x ? "yes" : "no") : JSON.stringify(x));
  return `${s.fn}(${Object.entries(s.params).map(([k, x]) => `${k} ${v(x)}`).join(", ")})`;
}

// ── patterns of tables ─────────────────────────────────────────────────────────

export const isPattern = (s: string) => /[*?]/.test(s);
/** livres_* → the tables whose name (or name without extension) matches, in name order. */
export function expandPattern(pattern: string, names: string[]): string[] {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  const stem = (n: string) => n.replace(/\.(csv|tsv|txt|xlsx|xlsm)(?=$| ·)/i, "");
  return names.filter((n) => re.test(n) || re.test(stem(n))).sort((a, b) => a.localeCompare(b));
}

// ── completion and the hint line ───────────────────────────────────────────────

export interface Suggestion { label: string; detail: string; insert: string; group: string }
export interface Hint {
  fn: CmdFn;
  /** The input the cursor is on (null: none left, or on the function's name). */
  current: string | null;
  /** Inputs already given (with what was typed). */
  given: Record<string, string>;
  missing: string[];
}
export interface Completion {
  items: Suggestion[];
  /** What a suggestion replaces: from, to (the cursor). */
  from: number;
  to: number;
  hint?: Hint;
  /** One line of help on what to type here. */
  help?: string;
}

export interface CompletionContext {
  fns: CmdFn[];
  tables: CmdTable[];
  /** Columns of a table as typed (a file, a kept name, r_12, $), or null if not known yet. */
  columnsOf(table: string): { name: string; type: string }[] | null;
}

function matchFirst<T>(xs: T[], key: (x: T) => string, prefix: string): T[] {
  const p = prefix.toLowerCase();
  const starts = xs.filter((x) => key(x).toLowerCase().startsWith(p));
  const has = xs.filter((x) => !key(x).toLowerCase().startsWith(p) && key(x).toLowerCase().includes(p));
  return [...starts, ...has];
}

/** What to offer at the cursor of a line (without "!"). */
export function complete(line: string, cursor: number, ctx: CompletionContext): Completion {
  const before = line.slice(0, cursor);
  const stages = tokenize(before);
  const st = stages[stages.length - 1];
  const si = stages.length - 1;
  const typingWord = before.length > 0 && !/[\s|]$/.test(before);
  const tok = typingWord ? st.tokens[st.tokens.length - 1] : undefined;
  const argIndex = st.tokens.length - (typingWord ? 1 : 0); // 0: the function's name
  const none: Completion = { items: [], from: cursor, to: cursor };

  // The function's name.
  if (argIndex === 0) {
    const prefix = tok?.value ?? "";
    const items: Suggestion[] = matchFirst(ctx.fns, (f) => f.id, prefix).map((f) => ({ label: f.id, detail: f.description, insert: `${f.id} `, group: prefix ? "functions" : f.group ?? "functions" }));
    if (si === 0) for (const [b, d] of Object.entries(BUILTINS)) if (b.startsWith(prefix.toLowerCase())) items.push({ label: b, detail: d, insert: `${b} `, group: "panel" });
    return { items, from: tok?.start ?? cursor, to: cursor };
  }

  const head = st.tokens[0];
  // The panel's words: help <fn>, open/review <result>.
  if (si === 0 && BUILTINS[head.value]) {
    const prefix = tok?.value ?? "";
    if (argIndex > 1) return none;
    const items = head.value === "help"
      ? matchFirst(ctx.fns, (f) => f.id, prefix).map((f) => ({ label: f.id, detail: f.description, insert: f.id, group: "functions" }))
      : [{ label: "$", detail: "the last result", insert: "$", group: "results" }, ...matchFirst(ctx.tables.filter((t) => t.kind !== "file"), (t) => t.name, prefix).map((t) => ({ label: t.name, detail: t.detail, insert: quote(t.name), group: t.kind === "kept" ? "kept" : "results" }))];
    return { items, from: tok?.start ?? cursor, to: cursor };
  }

  const f = ctx.fns.find((x) => x.id === head.value);
  if (!f) return none;

  // Which inputs are given, and which one the cursor is on.
  const piped = si > 0 ? f.params.find((p) => TABLE_TYPES.includes(p.type) && !st.tokens.some((t) => t.key === p.name))?.name : undefined;
  const given: Record<string, string> = {};
  if (piped) given[piped] = "| result";
  const order = f.params.filter((p) => p.name !== piped);
  const namedKeys = new Set(st.tokens.slice(1).filter((t) => t.key).map((t) => t.key!));
  let pos = 0;
  let current: CmdParam | undefined;
  const args = st.tokens.slice(1);
  args.forEach((a, i) => {
    const isCur = typingWord && i === args.length - 1;
    let p: CmdParam | undefined;
    if (a.key) p = f.params.find((x) => x.name === a.key);
    else {
      while (pos < order.length && (namedKeys.has(order[pos].name) || order[pos].name in given)) pos++;
      p = order[pos++];
    }
    if (!p) return;
    if (isCur) current = p; else given[p.name] = a.value;
  });
  if (!typingWord) {
    while (pos < order.length && (namedKeys.has(order[pos].name) || order[pos].name in given)) pos++;
    current = order[pos];
  }
  const missing = f.params.filter((p) => p.required && !(p.name in given) && p !== current).map((p) => p.name);
  const hint: Hint = { fn: f, current: current?.name ?? null, given, missing };

  // name= while typing a word that could be an input's name.
  const prefix = tok ? (tok.key ? tok.items[tok.items.length - 1] : tok.value) : "";
  const nameItems: Suggestion[] = !tok?.key
    ? f.params.filter((p) => !(p.name in given) && p.name.startsWith(prefix) && (prefix.length > 0 || !p.required)).map((p) => ({ label: `${p.name}=`, detail: p.description, insert: `${p.name}=`, group: "inputs by name" }))
    : [];
  if (!current) return { items: nameItems, from: tok?.start ?? cursor, to: cursor, hint };

  const from = tok ? (current.type === "tables" || current.type === "columns" ? tok.lastItemStart : tok.valueStart) : cursor;
  const item = tok ? tok.items[tok.items.length - 1].replace(/^"/, "") : "";
  const already = tok ? tok.items.slice(0, -1) : [];
  const sp = current.type === "tables" || current.type === "columns" ? "" : " ";
  let items: Suggestion[] = [];
  let help = `${current.name}: ${current.description}`;

  // After |, the result isn't made yet: its columns are (usually) those of the previous step's table.
  const prevTable = si > 0 ? stages[si - 1].tokens[1]?.items[0] : undefined;
  const tableOf = (name: string | undefined) => (name === "| result" ? prevTable ?? "$" : name);
  switch (current.type) {
    case "table": case "tables": {
      const res = ctx.tables.filter((t) => !already.includes(t.name));
      items = [
        ...(item === "" || "$".startsWith(item) ? [{ label: "$", detail: "the last result", insert: `$${sp}`, group: "results" }] : []),
        ...matchFirst(res, (t) => t.name, item).map((t) => ({ label: t.name, detail: t.detail, insert: quote(t.name) + sp, group: t.kind === "file" ? "tables" : t.kind === "kept" ? "kept" : "results" })),
      ];
      if (current.type === "tables") help += " Several: commas, or a pattern like livres_*.";
      break;
    }
    case "column": case "columns": {
      // Columns of: the input named by "of", else (one per table) the matching table of a tables input.
      let table: string | undefined;
      if (current.of) table = tableOf(given[current.of]);
      else {
        const tp = f.params.find((p) => p.type === "tables");
        const ts = tp && given[tp.name] && given[tp.name] !== "| result" ? tokenize(given[tp.name])[0]?.tokens[0]?.items ?? given[tp.name].split(",") : [];
        table = ts[already.length];
        if (ts.length) help = `${current.name}: one column per table, in order. Now: a column of ${table ?? "…"}.`;
      }
      const cols = table ? ctx.columnsOf(table) : null;
      if (!table) help = `${current.name}: choose ${current.of ?? "the tables"} first.`;
      else if (!cols) help = `${current.name}: columns of ${table} (not known yet: type the name).`;
      items = matchFirst((cols ?? []).filter((c) => !already.includes(c.name)), (c) => c.name, item).map((c) => ({ label: c.name, detail: c.type, insert: quote(c.name) + sp, group: `columns of ${table}` }));
      break;
    }
    case "boolean":
      items = ["yes", "no"].filter((x) => x.startsWith(item)).map((x) => ({ label: x, detail: "", insert: x + sp, group: current!.name }));
      break;
    case "month": {
      const d = new Date();
      const months = [0, 1, 2].map((k) => { const x = new Date(d.getFullYear(), d.getMonth() - k, 1); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`; });
      items = months.filter((x) => x.startsWith(item)).map((x) => ({ label: x, detail: "", insert: x + sp, group: "months (YYYY-MM)" }));
      break;
    }
    default:
      if (current.values) items = current.values.filter((x) => x.startsWith(item)).map((x) => ({ label: x, detail: "", insert: quote(x) + sp, group: current!.name }));
  }
  return { items: [...items, ...(tok?.key ? [] : nameItems.filter((n) => n.label !== `${current!.name}=`))], from, to: cursor, hint, help };
}

/** The usage line of a function: lookup <source> <source_keys> … [duplicates=first|last|flag|all]. */
export function usage(f: CmdFn): string[] {
  const req = f.params.filter((p) => p.required).map((p) => `<${p.name}>`);
  const opt = f.params.filter((p) => !p.required).map((p) => `[${p.name}=${p.values ? p.values.join("|") : p.type === "boolean" ? "yes|no" : p.type === "month" ? "YYYY-MM" : p.type === "tables" || p.type === "columns" ? "a,b" : p.type}]`);
  return [`${f.id} ${req.join(" ")}`.trim(), ...opt];
}
