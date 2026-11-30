// K7 · Run mode in the AI panel: a line typed after "!" runs functions on this device,
// without the AI (shared/command.ts reads the line). This file has the panel's side:
// what completion knows (functions, tables, columns), the completion list and the hint
// line, a command's output as text, help, and the review of close matches.
import { useEffect, useMemo, useRef, useState } from "react";
import { useSources } from "../sources/SourcesContext";
import { listFunctions, type Entry } from "../studio/api";
import { WhatRan } from "../studio/parts";
import { getResult, getReview, resultPage, saveReview, type Decision } from "../workbench/api";
import { useOpenResults } from "../workbench/openResults";
import { expandPattern, isPattern, usage, type CmdFn, type CmdTable, type Completion, type CompletionContext } from "../../shared/command";
import type { Conversation, Turn } from "./api";

// ── what completion knows ─────────────────────────────────────────────────────

export interface Recent { ref: string; fn: string; rows: number; columns: { name: string; type: string }[] }
const splitCol = (c: string) => { const i = c.lastIndexOf(":"); return { name: c.slice(0, i), type: c.slice(i + 1) }; };
const stem = (n: string) => n.replace(/\.(csv|tsv|txt|xlsx|xlsm)(?=$| ·)/i, "");

/** Table results made in a conversation, oldest first ($ is the last). */
export function recentResults(conv: Conversation | null): Recent[] {
  return (conv?.turns ?? []).flatMap((t) => t.steps.filter((s) => s.status === "ok" && s.shape && s.shape.columns.length)
    .map((s) => ({ ref: s.shape!.ref, fn: s.fn, rows: s.shape!.rows, columns: s.shape!.columns.map(splitCol) })));
}

/** $ / $2 / r_12 / a name → a result ref when it is one. */
export function resolveRef(v: string, recent: Recent[]): string | null {
  const m = /^\$(\d*)$/.exec(v.trim());
  if (m) return recent[recent.length - Number(m[1] || 1)]?.ref ?? null;
  return /^r_\d+$/.test(v.trim()) ? v.trim() : null;
}

export function useRunContext(conv: Conversation | null): CompletionContext | null {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const { files } = useSources();
  const { kept } = useOpenResults();
  const [cols, setCols] = useState<Record<string, { name: string; type: string }[]>>({});
  const asked = useRef(new Set<string>());
  useEffect(() => { listFunctions().then(setEntries, () => setEntries([])); }, []);
  const recent = useMemo(() => recentResults(conv), [conv]);
  return useMemo(() => {
    if (!entries) return null;
    // In the order of the jobs they are for (help's order), each under its job.
    const all: CmdFn[] = entries.filter((e) => e.active).map((e) => ({ id: e.id, description: e.active!.description, result: e.active!.result, params: e.active!.params }));
    const fns: CmdFn[] = grouped(all).flatMap(([g, xs]) => xs.map((f) => ({ ...f, group: g })));
    const tables: CmdTable[] = [
      ...files.filter((f) => f.status === "ready").flatMap((f) => f.tables.map((t) => ({ name: t.name, detail: `${t.rowCount.toLocaleString()} rows · ${t.columns.length} cols`, kind: "file" as const, columns: t.columns }))),
      ...kept.map((k) => ({ name: k.name, detail: `kept · ${k.rows.toLocaleString()} rows`, kind: "kept" as const, columns: k.columns })),
      ...[...recent].reverse().map((r) => ({ name: r.ref, detail: `${r.fn} · ${r.rows.toLocaleString()} rows`, kind: "result" as const, columns: r.columns })),
    ];
    const columnsOf = (name: string): { name: string; type: string }[] | null => {
      let n = name.trim();
      const ref = resolveRef(n, recent);
      if (ref) n = ref;
      if (isPattern(n)) { const hit = expandPattern(n, tables.filter((t) => t.kind === "file").map((t) => t.name))[0]; if (!hit) return null; n = hit; }
      const lower = n.toLowerCase();
      const t = tables.find((x) => x.name.toLowerCase() === lower || stem(x.name).toLowerCase() === lower);
      if (t?.columns.length) return t.columns;
      if (/^r_\d+$/.test(n)) {
        if (cols[n]) return cols[n];
        if (!asked.current.has(n)) {
          asked.current.add(n);
          // Not while rendering: fetched, then completion runs again.
          window.setTimeout(() => { getResult(n).then((r) => setCols((m) => ({ ...m, [n]: r.columns })), () => {}); }, 0);
        }
      }
      return null;
    };
    return { fns, tables, columnsOf };
  }, [entries, files, kept, recent, cols]);
}

/** The jobs the functions are for, in help's order. */
export const GROUPS: [string, string[]][] = [
  ["compare lists", ["compare_values", "lookup", "match_candidates", "normalize", "make_key"]],
  ["consolidate", ["stack_tables", "filter_month", "select", "profile_columns", "merge_files", "dedupe"]],
  ["totals", ["totals_by", "find_highest", "compare_periods", "aggregate", "group_by", "distinct_count"]],
  ["keep and share", ["export_result", "save_table", "insert_result_into_note"]],
];
export function grouped(fns: CmdFn[]): [string, CmdFn[]][] {
  const placed = new Set(GROUPS.flatMap(([, ids]) => ids));
  const out: [string, CmdFn[]][] = GROUPS.map(([g, ids]) => [g, ids.map((id) => fns.find((f) => f.id === id)).filter((f): f is CmdFn => !!f)]);
  out.push(["other", fns.filter((f) => !placed.has(f.id))]);
  return out.filter(([, xs]) => xs.length);
}
const firstSentence = (s: string) => (/^[^.]*\./.exec(s)?.[0] ?? s).replace(/\.$/, "");

// ── the list and the hint above the line ──────────────────────────────────────

export function CompletionList({ c, sel, onPick }: { c: Completion; sel: number; onPick(i: number): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector(".rm-item.on")?.scrollIntoView({ block: "nearest" }); }, [sel]);
  if (!c.items.length) return null;
  let group = "";
  return (
    <div className="rm-list" ref={ref} role="listbox" aria-label="Completions">
      {c.items.slice(0, 60).map((it, i) => {
        const head = it.group !== group ? (group = it.group) : null;
        return (
          <div key={`${it.group}:${it.label}`}>
            {head && <div className="rm-group">{head}</div>}
            <div role="option" aria-selected={i === sel} className={`rm-item${i === sel ? " on" : ""}`} onMouseDown={(e) => { e.preventDefault(); onPick(i); }}>
              <span className="rm-label">{i === sel ? "› " : "  "}{it.label}</span>
              <span className="rm-detail">{it.detail.length > 70 ? firstSentence(it.detail) : it.detail}</span>
            </div>
          </div>
        );
      })}
      <div className="rm-keys">Tab completes · ↑ ↓ choose · Esc closes</div>
    </div>
  );
}

export function HintLine({ c }: { c: Completion }) {
  const h = c.hint;
  if (!h) return c.help ? <div className="rm-hint"><div className="rm-help">{c.help}</div></div> : null;
  return (
    <div className="rm-hint">
      <div className="rm-sig">
        <b>{h.fn.id}</b>{" "}
        {h.fn.params.map((p) => {
          const cls = p.name === h.current ? "cur" : p.name in h.given ? "done" : p.required ? "need" : "opt";
          return <span key={p.name} className={`rm-p ${cls}`}>{p.required ? p.name : `[${p.name}]`} </span>;
        })}
      </div>
      {c.help && <div className="rm-help">{c.help}</div>}
      {Object.keys(h.given).length > 0 && (
        <div className="rm-given">{Object.entries(h.given).map(([k, v]) => <div key={k}><span className="rm-k">{k.padEnd(12)}</span> = {v} <span className="rm-ok">✓</span></div>)}</div>
      )}
    </div>
  );
}

// ── a command's output, as text ───────────────────────────────────────────────

/** Rows as aligned text: as many columns as fit, the rest named. */
export function textTable(cols: string[], rows: (string | null)[][], max = 62): { widths: number[]; shown: number[]; hidden: string[] } {
  const w = cols.map((c, i) => Math.min(22, Math.max(c.length, ...rows.map((r) => (r[i] ?? "").length), 1)));
  const shown: number[] = [];
  let total = 0;
  for (let i = 0; i < cols.length; i++) {
    const need = w[i] + (shown.length ? 2 : 0);
    if (shown.length && total + need > max) continue;
    shown.push(i); total += need;
  }
  return { widths: w, shown, hidden: cols.filter((_, i) => !shown.includes(i)) };
}
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
const statusTone = (col: string, v: string) => (!/^(status|statut)$/i.test(col) ? "" : /^not found|^empty|absent|^only in/i.test(v) ? " bad" : /^duplicate|^in some/i.test(v) ? " wait" : /^found|^in all/i.test(v) ? " ok" : "");

export function TextTable({ refName, limit = 8 }: { refName: string; limit?: number }) {
  const [page, setPage] = useState<{ cols: string[]; rows: (string | null)[][]; total: number } | null>(null);
  useEffect(() => {
    Promise.all([getResult(refName), resultPage(refName, { limit })]).then(([r, p]) => setPage({ cols: r.columns.map((c) => c.name), rows: p.rows, total: p.total }), () => setPage(null));
  }, [refName, limit]);
  if (!page) return null;
  const t = textTable(page.cols, page.rows);
  return (
    <div className="rm-table" aria-label={`The first rows of ${refName}`}>
      <div className="rm-th">{t.shown.map((i) => cut(page.cols[i], t.widths[i])).join("  ").trimEnd()}</div>
      <div className="rm-rule">{t.shown.map((i) => "─".repeat(t.widths[i])).join("  ")}</div>
      {page.rows.map((r, ri) => (
        <div key={ri}>{t.shown.map((i, k) => <span key={i} className={`rm-cell${statusTone(page.cols[i], r[i] ?? "")}`}>{k ? "  " : ""}{cut(r[i] ?? "", t.widths[i])}</span>)}</div>
      ))}
      {page.total > page.rows.length && <div className="rm-dim">+ {(page.total - page.rows.length).toLocaleString()} more rows</div>}
      {t.hidden.length > 0 && <div className="rm-dim">+ {t.hidden.length} column{t.hidden.length === 1 ? "" : "s"} not shown: {t.hidden.join(", ")}</div>}
    </div>
  );
}

export interface CommandActions {
  open(ref: string): void;
  exportAs(ref: string, format: "xlsx" | "csv"): void;
  keep(ref: string): void;
  insert?(ref: string): void;
  insertTarget?: string;
  review(ref: string): void;
  download(file: string): void;
}

const isCandidates = (cols: { name: string }[] | string[]) => ["pair", "value", "candidate", "score", "key", "candidate_key"].every((n) => cols.some((c) => (typeof c === "string" ? c.split(":")[0] : c.name) === n));

export function CommandView({ t, last, actions }: { t: Turn; last: boolean; actions: CommandActions }) {
  const [open, setOpen] = useState(last);
  const [sql, setSql] = useState(false);
  useEffect(() => { setOpen(last); }, [last]);
  const cmd = t.command!;
  const dataSteps = t.steps.filter((s) => s.status === "ok" && s.shape && s.shape.columns.length);
  const lastData = dataSteps.at(-1)?.shape;
  const many = t.steps.length > 1;
  const executed = t.steps.flatMap((s) => s.executed ?? []);

  return (
    <div className="rm-turn">
      <div className="rm-line"><b className="rm-bang">!</b> {cmd.line}</div>
      {open && cmd.expanded.map((x) => <div key={x} className="rm-dim">{x}</div>)}
      {open && cmd.read.map((x, i) => <div key={i} className="rm-dim rm-read">{many ? `${i + 1} ` : "read as "}{x}</div>)}
      {t.steps.map((s, i) => {
        const meta = s.shape?.meta as { file?: string; rows?: number; format?: string } | undefined;
        return (
          <div key={s.id} className="rm-status">
            {many && <span className="rm-n">{i + 1}  {s.fn.padEnd(14)} </span>}
            {s.status === "running" ? <span className="rm-dim">running…</span>
              : s.status === "ok" && s.shape ? (
                s.fn === "export_result" && meta?.file
                  ? <span><span className="rm-ok">✓</span> exports/{meta.file} · {meta.rows} rows <button type="button" className="rm-act" onClick={() => actions.download(meta.file!)}>download</button></span>
                  : s.shape.columns.length
                    ? <span><span className="rm-ok">✓</span> <b className="rm-ref">{s.shape.ref}</b> · {s.shape.rows.toLocaleString()} row{s.shape.rows === 1 ? "" : "s"} × {s.shape.columns.length} column{s.shape.columns.length === 1 ? "" : "s"}{s.ms !== undefined ? ` · ${s.ms} ms` : ""}</span>
                    : <span><span className="rm-ok">✓</span> {s.fn}{s.shape.meta ? `: ${JSON.stringify(s.shape.meta)}` : ""}</span>
              ) : <span className="rm-bad">✗ {s.message ?? s.status}</span>}
          </div>
        );
      })}
      {t.error && <div className="rm-bad">✗ {t.error}</div>}
      {open && lastData && <TextTable refName={lastData.ref} />}
      {lastData && !open && <div className="rm-actions"><button type="button" className="rm-act" onClick={() => setOpen(true)}>show</button></div>}
      {lastData && open && (
        <div className="rm-actions">
          {!last && <button type="button" className="rm-act" onClick={() => setOpen(false)}>hide</button>}
          <button type="button" className="rm-act" onClick={() => actions.open(lastData.ref)}>open</button>
          <button type="button" className="rm-act" onClick={() => actions.exportAs(lastData.ref, "xlsx")}>export xlsx</button>
          <button type="button" className="rm-act" onClick={() => actions.exportAs(lastData.ref, "csv")}>export csv</button>
          <button type="button" className="rm-act" onClick={() => actions.keep(lastData.ref)}>keep as…</button>
          {isCandidates(lastData.columns) && <button type="button" className="rm-act" onClick={() => actions.review(lastData.ref)}>review</button>}
          {actions.insert && actions.insertTarget && <button type="button" className="rm-act" onClick={() => actions.insert!(lastData.ref)}>insert into {actions.insertTarget}</button>}
          {executed.length > 0 && <button type="button" className="rm-act" onClick={() => setSql((x) => !x)}>{sql ? "▾" : "▸"} SQL</button>}
        </div>
      )}
      {sql && <WhatRan executed={executed} label="SQL" />}
    </div>
  );
}

// ── help ──────────────────────────────────────────────────────────────────────

export function HelpView({ fn, fns, onUse }: { fn?: CmdFn; fns: CmdFn[]; onUse(line: string): void }) {
  if (fn) {
    const [head, ...opts] = usage(fn);
    return (
      <div className="rm-box">
        <p className="rm-prose"><b className="rm-mono">{fn.id}</b>: {fn.description}</p>
        <div className="rm-cap">usage</div>
        <pre className="rm-pre">{head}{opts.length ? `\n  ${opts.join("\n  ")}` : ""}</pre>
        <div className="rm-cap">inputs</div>
        {fn.params.map((p) => <div key={p.name} className="rm-input"><span className="rm-mono">{p.name}</span>{p.required ? "" : " (optional)"}: {p.description}</div>)}
        <div className="rm-actions"><button type="button" className="rm-act" onClick={() => onUse(`!${fn.id} `)}>put it in the line</button></div>
      </div>
    );
  }
  return (
    <div className="rm-box">
      <p className="rm-prose">Type <b className="rm-mono">!</b> then a function and its inputs. Words fill the inputs in order; <span className="rm-mono">name=value</span> sets any. Lists: <span className="rm-mono">a,b</span>. Spaces: <span className="rm-mono">"Expédié le"</span>. <span className="rm-mono">$</span> is the last result; <span className="rm-mono">|</span> hands a result to the next function; <span className="rm-mono">livres_*</span> stands for several tables.</p>
      {grouped(fns).map(([g, xs]) => (
        <div key={g}>
          <div className="rm-cap">{g}</div>
          {xs.map((f) => <button key={f.id} type="button" className="rm-fnline" onClick={() => onUse(`!${f.id} `)}><span className="rm-mono">{f.id.padEnd(18)}</span> {firstSentence(f.description)}</button>)}
        </div>
      ))}
      <div className="rm-cap">the panel</div>
      <div className="rm-input"><span className="rm-mono">help name</span> · <span className="rm-mono">open $</span> a result as a table tab · <span className="rm-mono">review $</span> close matches</div>
    </div>
  );
}

// ── reviewing close matches (match_candidates) ────────────────────────────────

interface Pair { pair: string; value: string; candidate: string; score: number; key: string }

export function ReviewView({ refName, onDone }: { refName: string; onDone(accepted: number): void }) {
  const [pairs, setPairs] = useState<Pair[] | null>(null);
  const [dec, setDec] = useState<Record<string, Decision>>({});
  const [at, setAt] = useState(0);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const saving = useRef<number>();
  useEffect(() => {
    Promise.all([getResult(refName), resultPage(refName, { limit: 2000 }), getReview(refName)]).then(([r, p, rv]) => {
      const ix = (n: string) => r.columns.findIndex((c) => c.name === n);
      const [ip, iv, ic, is, ik] = ["pair", "value", "candidate", "score", "key"].map(ix);
      setPairs(p.rows.map((x) => ({ pair: x[ip] ?? "", value: x[iv] ?? "", candidate: x[ic] ?? "", score: Number(x[is]), key: x[ik] ?? "" })));
      setDec(rv.decisions);
      window.setTimeout(() => box.current?.focus(), 0);
    }, (e: Error) => setError(e.message));
  }, [refName]);
  const decide = (p: Pair, d: Decision) => setDec((cur) => {
    const next = { ...cur, [p.pair]: d };
    if (d === "accept") for (const o of pairs ?? []) if (o.key === p.key && o.pair !== p.pair) next[o.pair] = "reject";
    window.clearTimeout(saving.current);
    saving.current = window.setTimeout(() => { void saveReview(refName, next); }, 250);
    return next;
  });
  if (error) return <div className="rm-bad">✗ {error}</div>;
  if (!pairs) return <div className="rm-dim">loading {refName}…</div>;
  const accepted = Object.values(dec).filter((d) => d === "accept").length;
  if (!pairs.length) return <div className="rm-dim">{refName} proposes no pair: every value was found exactly, or none scored above the threshold.</div>;
  const finish = async () => { window.clearTimeout(saving.current); await saveReview(refName, dec); setDone(true); onDone(accepted); };
  let i = -1;
  let last = "";
  return (
    <div className={`rm-review${done ? " done" : ""}`} tabIndex={0} ref={box} aria-label={`Review of ${refName}`}
      onKeyDown={(e) => {
        if (done) return;
        const p = pairs[at];
        if (e.key === "ArrowDown") { e.preventDefault(); setAt((x) => Math.min(pairs.length - 1, x + 1)); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setAt((x) => Math.max(0, x - 1)); }
        else if (e.key === "1") { e.preventDefault(); decide(p, "accept"); setAt((x) => Math.min(pairs.length - 1, x + 1)); }
        else if (e.key === "2") { e.preventDefault(); decide(p, "reject"); setAt((x) => Math.min(pairs.length - 1, x + 1)); }
        else if (e.key === "Enter") { e.preventDefault(); void finish(); }
      }}>
      <div className="rm-dim">{refName}: values not found exactly, with their closest matches. Nothing is accepted until you accept it.</div>
      {pairs.map((p) => {
        i++;
        const k = i;
        const head = p.key !== last ? (last = p.key, p.value) : null;
        const d = dec[p.pair];
        return (
          <div key={p.pair}>
            {head && <div className="rm-rv-value">{head}</div>}
            <div className={`rm-rv-pair${k === at && !done ? " at" : ""}${d ? ` ${d}` : ""}`} onClick={() => setAt(k)}>
              <span>{k === at && !done ? "›" : " "}</span>
              <span className="rm-rv-cand">{p.candidate}</span>
              <span className="rm-rv-score">{p.score}</span>
              <span className="rm-rv-bar">{"█".repeat(Math.round(p.score / 10))}{"░".repeat(10 - Math.round(p.score / 10))}</span>
              <span className="rm-rv-dec">{d === "accept" ? "accepted" : d === "reject" ? "rejected" : ""}</span>
            </div>
          </div>
        );
      })}
      {done ? <div className="rm-ok">✓ {accepted} accepted</div>
        : (
          <div className="rm-keys-line">
            <button type="button" className="rm-act" onClick={() => { decide(pairs[at], "accept"); setAt((x) => Math.min(pairs.length - 1, x + 1)); }}><b>1</b> accept</button>
            <button type="button" className="rm-act" onClick={() => { decide(pairs[at], "reject"); setAt((x) => Math.min(pairs.length - 1, x + 1)); }}><b>2</b> reject</button>
            <span><b>↑ ↓</b> move</span>
            <button type="button" className="rm-act" onClick={() => void finish()}><b>Enter</b> done</button>
          </div>
        )}
    </div>
  );
}
