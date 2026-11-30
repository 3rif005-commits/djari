// The views of the custom blocks in schema.tsx.
import { useEffect, useMemo, useState } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { AlertTriangle, ExternalLink, FileCode2, Info, Lightbulb, Link2, MessageSquareWarning, OctagonAlert, Table2 } from "lucide-react";
import type { FileRecord, RowsResult } from "../../shared/types";
import { usePanels } from "../panels";
import { getRows } from "../sources/api";
import { getResult, resultRows } from "../studio/api";
import { openSourceRef } from "../sources/anchors";
import { tableTitle } from "../sources/catalog";
import { useSources } from "../sources/SourcesContext";
import { buildRef, parseRef, rangeText } from "../sources/sourceRef";
import { StatusChip } from "../sources/StatusChip";
import { CALLOUT_KINDS, type CalloutKind, type EmbedSpec } from "./blocks";

// ── callout ──────────────────────────────────────────────────────────────────
const CALLOUT: Record<CalloutKind, { label: string; Icon: typeof Info }> = {
  NOTE: { label: "Note", Icon: Info },
  TIP: { label: "Tip", Icon: Lightbulb },
  IMPORTANT: { label: "Important", Icon: MessageSquareWarning },
  WARNING: { label: "Warning", Icon: AlertTriangle },
  CAUTION: { label: "Caution", Icon: OctagonAlert },
};

export function CalloutIcon({ kind, onChange }: { kind: CalloutKind; onChange(k: CalloutKind): void }) {
  const { label, Icon } = CALLOUT[kind] ?? CALLOUT.NOTE;
  const next = CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(kind) + 1) % CALLOUT_KINDS.length];
  return (
    <button type="button" contentEditable={false} className="callout-kind" title={`${label}: click for ${CALLOUT[next].label}`} onClick={() => onChange(next)}>
      <Icon size={15} aria-hidden /> <span>{label}</span>
    </button>
  );
}

// ── equation ─────────────────────────────────────────────────────────────────
export function EquationView({ tex, onChange }: { tex: string; onChange(t: string): void }) {
  const [editing, setEditing] = useState(!tex);
  const [draft, setDraft] = useState(tex);
  useEffect(() => setDraft(tex), [tex]);
  const html = useMemo(() => katex.renderToString(tex || "\\text{Empty equation}", { displayMode: true, throwOnError: false }), [tex]);
  return (
    <div className="equation" contentEditable={false}>
      {editing ? (
        <textarea className="equation-edit" autoFocus value={draft} rows={Math.max(2, draft.split("\n").length)} placeholder="LaTeX, e.g. \sum_{i=1}^{n} x_i"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { setEditing(false); if (draft !== tex) onChange(draft); }}
          onKeyDown={(e) => { if (e.key === "Escape") { setDraft(tex); setEditing(false); } e.stopPropagation(); }} />
      ) : (
        <button type="button" className="equation-view" title="Click to edit" onClick={() => setEditing(true)} dangerouslySetInnerHTML={{ __html: html }} />
      )}
    </div>
  );
}

// ── opaque ───────────────────────────────────────────────────────────────────
export function OpaqueView({ markdown }: { markdown: string }) {
  return (
    <div className="opaque" contentEditable={false} title="Djari keeps this exactly as written in the file">
      <span className="opaque-label"><FileCode2 size={12} aria-hidden /> Kept as written</span>
      <pre>{markdown}</pre>
    </div>
  );
}

// ── source link (D3.7) ───────────────────────────────────────────────────────
export function SourcePill({ label, sref }: { label: string; sref: string }) {
  const panels = usePanels();
  const { file } = useSources();
  const r = parseRef(sref);
  const f = r ? file(r.fileId) : undefined;
  const where = r?.range ? ` · ${rangeText(r.range)}${r.sort || r.filter ? " (in a sorted or filtered view)" : ""}` : "";
  return (
    <button type="button" contentEditable={false} className={`source-pill${f ? "" : " missing"}`}
      title={f ? `${f.name}${where}: click to open` : "This file is no longer in the workspace"}
      onClick={(e) => { e.preventDefault(); if (f) openSourceRef(sref, panels); }}>
      <Link2 size={11} aria-hidden />{label || "source"}
    </button>
  );
}

// ── table embed (D3.8) ───────────────────────────────────────────────────────
export function readSpec(raw: string): EmbedSpec {
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

const LIMITS = [5, 10, 25, 50];

export function TableEmbedView({ spec: raw, onChange }: { spec: string; onChange(spec: string): void }) {
  const spec = readSpec(raw);
  const { files } = useSources();
  const set = (patch: Partial<EmbedSpec>) => onChange(JSON.stringify({ ...spec, ...patch }));

  if (spec.result) return <ResultEmbed key={spec.result} ref_={spec.result} spec={spec} set={set} />;
  if (!spec.file) {
    const tables = files.filter((f) => f.status === "ready").flatMap((f) => f.tables.map((t, n) => ({ f, t, n })));
    return (
      <div className="embed embed-note" contentEditable={false}>
        <Table2 size={14} aria-hidden />
        <label>Show a table here:{" "}
          <select defaultValue="" onChange={(e) => { const x = tables[Number(e.target.value)]; if (x) set({ file: x.f.name, table: x.n, limit: 10 }); }}>
            <option value="" disabled>{tables.length ? "Choose a table…" : "No tables yet: upload a file"}</option>
            {tables.map((x, i) => <option key={x.t.tableId} value={i}>{tableTitle(x.t)}</option>)}
          </select>
        </label>
      </div>
    );
  }
  const f = files.find((x) => x.name === spec.file);
  if (!f) return <div className="embed embed-note" contentEditable={false}><Table2 size={14} aria-hidden /> {spec.file} isn't in this workspace.</div>;
  return <LiveEmbed key={`${f.id}:${f.attempts}`} file={f} spec={spec} set={set} />;
}

function LiveEmbed({ file, spec, set }: { file: FileRecord; spec: EmbedSpec; set(p: Partial<EmbedSpec>): void }) {
  const panels = usePanels();
  const n = spec.table ?? 0;
  const schema = file.tables[n];
  const [data, setData] = useState<RowsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const limit = Math.min(Math.max(spec.limit ?? 10, 1), 50);
  const key = JSON.stringify([schema?.tableId, spec.filter, spec.sort, limit]);
  useEffect(() => {
    if (!schema || file.status !== "ready") return;
    const ctl = new AbortController();
    getRows(schema.tableId, { filter: spec.filter, sort: spec.sort, limit }, ctl.signal)
      .then((r) => { setData(r); setError(null); })
      .catch((e: Error) => { if (e.name !== "AbortError") setError(e.message); });
    return () => ctl.abort();
  }, [key, file.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (file.status !== "ready") return <div className="embed embed-note" contentEditable={false}>{file.name} <StatusChip file={file} /></div>;
  if (!schema) return <div className="embed embed-note" contentEditable={false}>{file.name} has no table {n + 1}.</div>;
  const all = schema.columns.map((c) => c.name);
  const cols = (spec.columns?.length ? spec.columns : all).map((c) => all.indexOf(c)).filter((i) => i >= 0);
  const NUM = new Set(["integer", "decimal"]);

  return (
    <div className="embed" contentEditable={false}>
      <div className="embed-head">
        <Table2 size={14} aria-hidden />
        <strong className="embed-title">{spec.title || tableTitle(schema)}</strong>
        <span className="embed-meta">
          {data ? `${Math.min(limit, data.total).toLocaleString()} of ${data.total.toLocaleString()} rows` : "Loading…"}
          {spec.filter ? " · filtered" : ""}{spec.sort?.length ? ` · by ${spec.sort[0].column}` : ""}
        </span>
        <select aria-label="Rows shown" value={limit} onChange={(e) => set({ limit: Number(e.target.value) })}>
          {LIMITS.map((l) => <option key={l} value={l}>{l} rows</option>)}
        </select>
        <button type="button" className="embed-open" title="Open this view as a table tab"
          onClick={() => openSourceRef(buildRef({ fileId: file.id, table: n, sort: spec.sort, filter: spec.filter }), panels)}>
          <ExternalLink size={13} aria-hidden /> Open
        </button>
      </div>
      {error && <p className="embed-error">{error}</p>}
      <div className="embed-scroll">
        <table>
          <thead><tr>{cols.map((i) => <th key={i} className={NUM.has(schema.columns[i].type) ? "num" : ""}>{schema.columns[i].name}</th>)}</tr></thead>
          <tbody>
            {(data?.rows ?? []).map((r, k) => (
              <tr key={k}>{cols.map((i) => <td key={i} className={NUM.has(schema.columns[i].type) ? "num" : ""}>{r[i]}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** D3.8 · An embed of a function's result (`result: r_12`), read from the local result store. */
function ResultEmbed({ ref_, spec, set }: { ref_: string; spec: EmbedSpec; set(p: Partial<EmbedSpec>): void }) {
  const [info, setInfo] = useState<{ rows: number; columns: { name: string; type: string }[]; savedAs?: string; fn: string } | null>(null);
  const [rows, setRows] = useState<(string | null)[][] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const limit = Math.min(Math.max(spec.limit ?? 10, 1), 50);
  useEffect(() => {
    getResult(ref_).then(setInfo, (e: Error) => setError(e.message));
    resultRows(ref_, limit).then((r) => setRows(r.rows), () => {});
  }, [ref_, limit]);
  if (error) return <div className="embed embed-note" contentEditable={false}><Table2 size={14} aria-hidden /> Result <code>{ref_}</code>: {error}</div>;
  const NUM = new Set(["integer", "decimal"]);
  return (
    <div className="embed" contentEditable={false}>
      <div className="embed-head">
        <Table2 size={14} aria-hidden />
        <strong className="embed-title">{spec.title || info?.savedAs || `Result ${ref_}`}</strong>
        <span className="embed-meta">{info ? `${Math.min(limit, info.rows).toLocaleString()} of ${info.rows.toLocaleString()} rows · from ${info.fn}` : "Loading…"}</span>
        <select aria-label="Rows shown" value={limit} onChange={(e) => set({ limit: Number(e.target.value) })}>
          {LIMITS.map((l) => <option key={l} value={l}>{l} rows</option>)}
        </select>
      </div>
      <div className="embed-scroll">
        <table>
          <thead><tr>{(info?.columns ?? []).map((c) => <th key={c.name} className={NUM.has(c.type) ? "num" : ""}>{c.name}</th>)}</tr></thead>
          <tbody>{(rows ?? []).map((r, k) => <tr key={k}>{r.map((v, i) => <td key={i} className={NUM.has(info?.columns[i]?.type ?? "") ? "num" : ""}>{v}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}
