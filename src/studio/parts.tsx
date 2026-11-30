// Pieces shared by the studio tabs: parameter inputs, badges, and the outcome
// of a run (what the AI would get, and the values that stay on this device).
import { useEffect, useState } from "react";
import { Check, CircleSlash, Clock, Eye, FileOutput, Hand, NotebookPen, PauseCircle, Pencil, Plus, Search, Sigma } from "lucide-react";
import { useWritingTarget } from "../panels";
import { insertIntoNote } from "../notes/insert";
import { useNotes } from "../notes/NotesContext";
import { useSources } from "../sources/SourcesContext";
import { toast } from "../ui/toast";
import { resultRows, type Decision, type Effect, type Executed, type Outcome, type ParamSpec, type TraceStep } from "./api";

export const rowsText = (n: number) => `${n.toLocaleString()} row${n === 1 ? "" : "s"}`;

export function EffectBadge({ effect }: { effect: Effect }) {
  const Icon = effect === "read" ? Eye : effect === "compute" ? Sigma : Pencil;
  return <span className={`fx fx-${effect}`} title={{ read: "Reads only", compute: "Makes a new result", write: "Changes something kept" }[effect]}><Icon size={11} aria-hidden />{effect}</span>;
}

export function DecisionBadge({ d, compact = false }: { d: Decision; compact?: boolean }) {
  const Icon = d.decision === "allow" ? Check : d.decision === "deny" ? CircleSlash : d.decision === "plan" ? PauseCircle : Hand;
  const label = { allow: "runs", ask: "asks", deny: "denied", plan: "planned" }[d.decision];
  return (
    <span className={`dec dec-${d.decision}`} title={d.reason}>
      <Icon size={11} aria-hidden />{label}{!compact && d.rule ? <code>{d.rule.raw}</code> : null}
    </span>
  );
}

// ── inputs ───────────────────────────────────────────────────────────────────
export function useTableNames(): { names: string[]; columnsOf(table: unknown): string[] } {
  const { files } = useSources();
  const ready = files.filter((f) => f.status === "ready");
  const names = ready.flatMap((f) => (f.tables.length > 1 ? f.tables.map((_, i) => `${f.name}#${i + 1}`) : [f.name]));
  return {
    names,
    columnsOf(table) {
      if (typeof table !== "string") return [];
      const [file, n] = table.split("#");
      const f = ready.find((x) => x.name === file || x.name.replace(/\.\w+$/, "") === file);
      return f?.tables[n ? Number(n) - 1 : 0]?.columns.map((c) => c.name) ?? [];
    },
  };
}

export function ParamInput({ spec, value, onChange, all }: { spec: ParamSpec; value: unknown; onChange(v: unknown): void; all: Record<string, unknown> }) {
  const { names, columnsOf } = useTableNames();
  const { notes } = useNotes();
  const id = `p-${spec.name}`;
  const text = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  let field;
  switch (spec.type) {
    case "table":
      field = (
        <>
          <input id={id} list={`${id}-list`} value={text(value)} placeholder="sales.csv, r_3, a saved name" onChange={(e) => onChange(e.target.value)} />
          <datalist id={`${id}-list`}>{names.map((n) => <option key={n} value={n} />)}</datalist>
        </>
      );
      break;
    case "column": case "columns": {
      const cols = columnsOf(all[spec.of ?? "table"]);
      field = spec.type === "column" && cols.length
        ? <select id={id} value={text(value)} onChange={(e) => onChange(e.target.value)}><option value="">Choose…</option>{cols.map((c) => <option key={c}>{c}</option>)}</select>
        : <input id={id} value={Array.isArray(value) ? value.join(", ") : text(value)} placeholder={cols.length ? cols.join(", ") : "column names, comma-separated"}
            onChange={(e) => onChange(spec.type === "columns" ? e.target.value.split(",").map((s) => s.trim()).filter(Boolean) : e.target.value)} />;
      break;
    }
    case "number":
      field = <input id={id} type="number" value={text(value)} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />;
      break;
    case "note":
      field = <select id={id} value={text(value)} onChange={(e) => onChange(e.target.value)}><option value="">Choose a note…</option>{notes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}</option>)}</select>;
      break;
    case "filter": case "sort":
      field = <textarea id={id} rows={2} value={text(value)} placeholder='{"column":"region","op":"eq","value":"North"}'
        onChange={(e) => { try { onChange(e.target.value ? JSON.parse(e.target.value) : undefined); } catch { onChange(e.target.value); } }} />;
      break;
    default:
      field = spec.values
        ? <select id={id} value={text(value)} onChange={(e) => onChange(e.target.value || undefined)}><option value="">{spec.required ? "Choose…" : "(default)"}</option>{spec.values.map((v) => <option key={v}>{v}</option>)}</select>
        : <input id={id} value={text(value)} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <label className="pf" htmlFor={id}>
      <span className="pf-name">{spec.name}{spec.required ? <b aria-label="required"> *</b> : null}<span className="pf-type">{spec.type}</span></span>
      {field}
      <span className="pf-help">{spec.description}</span>
    </label>
  );
}

// ── outcome ──────────────────────────────────────────────────────────────────
const STATUS: Record<Outcome["status"], string> = { ok: "Done", stopped: "Stopped by a guard", needs_approval: "Asks first", denied: "Denied", planned: "Planned, not run", error: "Failed" };

/** SQL laid out one clause per line (display only; the statement that ran is unchanged). */
export function formatSql(sql: string): string {
  return sql
    .replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|OFFSET|UNION ALL BY NAME|INNER JOIN|LEFT JOIN|ON)\s+/g, "\n$1 ")
    .replace(/ AS SELECT /, " AS\nSELECT ");
}

const show = (v: unknown) => (typeof v === "string" ? `'${v}'` : JSON.stringify(v));

/** The exact statements a run executed, with the values bound to each `?`. */
export function WhatRan({ executed, label = "What ran" }: { executed: Executed[]; label?: string }) {
  return (
    <div className="what-ran">
      <span className="shape-label"><Sigma size={12} aria-hidden /> {label}</span>
      {executed.length === 0
        ? <p className="pf-help">No SQL: it read the tables' names, types and counts only.</p>
        : executed.map((x, i) => (
          <pre key={i} className="sql">{formatSql(x.sql)}{x.params.length ? `\n-- ${x.params.map((v, j) => `?${j + 1} = ${show(v)}`).join(", ")}` : ""}</pre>
        ))}
    </div>
  );
}

export function Trace({ steps }: { steps: TraceStep[] }) {
  return (
    <ol className="trace">
      {steps.map((s) => (
        <li key={s.id} className={`trace-step ${s.status}`}>
          <details>
            <summary>
              <span className="trace-id">{s.id}</span>
              <code>{s.fn}</code>
              <span className="trace-shape">
                {s.status === "ok" && s.result ? (s.result.kind === "data" || s.result.kind === "grouped" ? `${rowsText(s.result.rows)} · ${s.result.columns.map((c) => c.name).join(", ")}` : s.result.kind) : s.message}
              </span>
              <span className="trace-ms"><Clock size={11} aria-hidden />{s.ms} ms</span>
            </summary>
            {s.args && <p className="trace-args"><b>Got:</b> {Object.entries(s.args).map(([k, v]) => `${k} = ${show(v)}`).join(" · ")}</p>}
            {s.sql && <WhatRan executed={s.sql} label="Ran" />}
          </details>
        </li>
      ))}
    </ol>
  );
}

export function OutcomeView({ out }: { out: Outcome }) {
  const [rows, setRows] = useState<{ columns: { name: string }[]; rows: (string | null)[][] } | null>(null);
  const writing = useWritingTarget();
  useEffect(() => {
    setRows(null);
    if (out.status === "ok" && out.result.kind === "data") resultRows(out.result.ref, 50).then(setRows, () => {});
  }, [out]);

  async function insertAction() {
    if (out.status !== "ok" || !out.result.action) return;
    try {
      await insertIntoNote(out.result.action.noteId, [{ type: "tableEmbed", spec: { result: out.result.action.result } }], { reveal: writing?.noteId === out.result.action.noteId ? writing.reveal : undefined });
      toast({ text: "Inserted into the note." });
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }

  return (
    <div className={`outcome st-${out.status}`}>
      <div className="outcome-head">
        <strong>{STATUS[out.status]}</strong>
        {"ms" in out && <span className="outcome-ms">{out.ms} ms</span>}
        {"decision" in out && <span className="outcome-why">{out.decision.reason}</span>}
        {out.status === "error" && <span className="outcome-why">{out.message}</span>}
        {out.status === "stopped" && <span className="outcome-why">{out.stopped.message}</span>}
      </div>
      {"trace" in out && out.trace && out.trace.length > 0 && <Trace steps={out.trace} />}
      {"executed" in out && out.executed && !("trace" in out && out.trace?.length) && <WhatRan executed={out.executed} />}
      {out.status === "ok" && (
        <>
          <div className="shape">
            <span className="shape-label"><FileOutput size={12} aria-hidden /> What the AI gets</span>
            <pre>{JSON.stringify(out.shape, null, 1).replace(/\n\s*/g, " ")}</pre>
          </div>
          {out.result.action && (
            <button type="button" className="btn" onClick={() => void insertAction()}><NotebookPen size={13} aria-hidden /> Insert into the note</button>
          )}
          {rows && (
            <div className="preview">
              <span className="shape-label"><Eye size={12} aria-hidden /> The values: on this device only</span>
              <div className="preview-scroll">
                <table>
                  <thead><tr>{rows.columns.map((c) => <th key={c.name}>{c.name}</th>)}</tr></thead>
                  <tbody>{rows.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
                </table>
              </div>
              {out.result.rows > rows.rows.length && <span className="pf-help">First {rows.rows.length} of {out.result.rows.toLocaleString()} rows.</span>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── the left list of RISC, CISC and Skills: the same on all three ────────────
/** "+ New …", a search, and filter chips; the list follows. */
export function ListHead<F extends string>({ newLabel, onNew, q, onQ, placeholder, filters, filter, onFilter }: {
  newLabel: string; onNew(): void; q: string; onQ(v: string): void; placeholder: string;
  filters: [F, string][]; filter: F; onFilter(f: F): void;
}) {
  return (
    <>
      <button type="button" className="btn" onClick={onNew}><Plus size={13} aria-hidden /> {newLabel}</button>
      <label className="fn-search"><Search size={13} aria-hidden /><input placeholder={placeholder} aria-label={placeholder} value={q} onChange={(e) => onQ(e.target.value)} /></label>
      <div className="fx-filter" role="group" aria-label="Filter">
        {filters.map(([k, label]) => <button key={k} type="button" className={filter === k ? "on" : ""} aria-pressed={filter === k} onClick={() => onFilter(k)}>{label}</button>)}
      </div>
    </>
  );
}

// ── the three columns of RISC, CISC and Skills, resizable ─────────────────────
const SPLIT_KEY = "djari:settings:split";
const DEFAULT_SPLIT = { left: 230, right: 400 };
function readSplit(): { left: number; right: number } {
  try { const v = JSON.parse(localStorage.getItem(SPLIT_KEY) ?? "null"); if (v && Number.isFinite(v.left) && Number.isFinite(v.right)) return v; } catch { /* storage off */ }
  return DEFAULT_SPLIT;
}

/** List | main | test chat, with a handle between each to drag (double-click resets). Kept per browser. */
export function Split({ left, main, right }: { left: React.ReactNode; main: React.ReactNode; right: React.ReactNode }) {
  const [w, setW] = useState(readSplit);
  useEffect(() => { try { localStorage.setItem(SPLIT_KEY, JSON.stringify(w)); } catch { /* storage off */ } }, [w]);
  const drag = (side: "left" | "right") => (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX, w0 = w[side];
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const next = side === "left" ? w0 + dx : w0 - dx;
      setW((cur) => ({ ...cur, [side]: Math.round(Math.min(side === "left" ? 480 : 820, Math.max(side === "left" ? 150 : 260, next))) }));
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); document.body.classList.remove("dragging", "col-resize"); };
    document.body.classList.add("dragging", "col-resize");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const handle = (side: "left" | "right") => (
    <div className="split-handle" role="separator" aria-orientation="vertical" aria-label={side === "left" ? "Resize the list" : "Resize the test chat"} tabIndex={0}
      onPointerDown={drag(side)} onDoubleClick={() => setW((cur) => ({ ...cur, [side]: DEFAULT_SPLIT[side] }))}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const d = (e.key === "ArrowRight" ? 20 : -20) * (side === "left" ? 1 : -1);
        setW((cur) => ({ ...cur, [side]: Math.min(side === "left" ? 480 : 820, Math.max(side === "left" ? 150 : 260, cur[side] + d)) }));
      }} />
  );
  return (
    <div className="studio-split" style={{ gridTemplateColumns: `${w.left}px 6px minmax(0, 1fr) 6px ${w.right}px` }}>
      {left}{handle("left")}{main}{handle("right")}{right}
    </div>
  );
}
