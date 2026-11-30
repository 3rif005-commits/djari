// D7.2 · The `r:` tab: a result (r_12) as a full table: the same grid as a workspace
// table (sort, filters, drag to sum), with Export, Keep under a name, and, for
// match_candidates, Review. The values are on this device only.
import { useEffect, useMemo, useState } from "react";
import { Bookmark, ListChecks } from "lucide-react";
import { type ViewerProps } from "../panels";
import { useAIPanel } from "../ai/AIPanel";
import { Grid, type GridSource } from "../sources/TableView";
import { toast } from "../ui/toast";
import { getResult, keepResult, resultPage, resultSum, type ResultDetail } from "./api";
import { ExportMenu } from "./ExportMenu";
import { refreshKept, rememberOpen, resultTitle } from "./openResults";

export const isCandidates = (r: { columns: { name: string }[] }) => ["pair", "value", "candidate", "score", "key", "candidate_key"].every((n) => r.columns.some((c) => c.name === n));

export function ResultTab({ id: ref, tabKey }: ViewerProps) {
  const [r, setR] = useState<ResultDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const ai = useAIPanel();
  useEffect(() => { getResult(ref).then(setR, (e: Error) => setError(e.message)); }, [ref]);

  const source = useMemo<GridSource | null>(() => (r && r.kind === "data" ? {
    key: ref, title: resultTitle(ref, r.made?.fn ?? r.fn, r.savedAs), columns: r.columns, rowCount: r.rows,
    rows: (q, signal) => resultPage(ref, q, signal), sum: (q, signal) => resultSum(ref, q, signal),
    actions: (
      <>
        {isCandidates(r) && (
          <button type="button" className="g-action" title="Accept or reject each proposed pair, in the AI panel"
            onClick={() => ai?.type(`!review ${ref}`)}>
            <ListChecks size={13} aria-hidden /> Review
          </button>
        )}
        <button type="button" className="g-action" title="Keep this table under a name: functions and the AI can use it by that name" onClick={() => setNaming(r.savedAs ?? "")}>
          <Bookmark size={13} aria-hidden /> {r.savedAs ? `Kept as ${r.savedAs}` : "Keep"}
        </button>
        <ExportMenu table={ref} name={r.savedAs ?? ref} compact />
      </>
    ),
  } : null), [r, ref]); // eslint-disable-line react-hooks/exhaustive-deps

  async function keep(name: string) {
    try {
      const k = await keepResult(ref, name);
      setR((x) => (x ? { ...x, savedAs: k.savedAs } : x));
      rememberOpen({ kind: "result", ref, title: name });
      void refreshKept();
      toast({ text: `Kept as ${name}: use that name as a table.` });
      setNaming(null);
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); }
  }

  if (error) return <div className="src-empty">{error}</div>;
  if (!r) return <div className="src-empty">Loading…</div>;
  if (!source) return <div className="src-empty">{ref} isn't a table of rows.</div>;
  return (
    <div className="result-tab">
      <p className="result-about">
        <b>{ref}</b>{r.made ? <> · made by <code>{r.made.fn}</code>{r.made.by ? ` (${r.made.by})` : ""}</> : <> · <code>{r.fn}</code></>}
        {r.sources?.length ? <> · from {r.sources.map((s) => s.replace(/^files\//, "")).join(", ")}</> : null}
        <span className="pf-help"> · on this device only</span>
      </p>
      {naming !== null && (
        <form className="keep-form" onSubmit={(e) => { e.preventDefault(); if (naming.trim()) void keep(naming.trim()); }}>
          <label>Keep as <input autoFocus value={naming} placeholder="a name, like Clients reconciled" onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setNaming(null); }} /></label>
          <button type="submit" className="btn small primary" disabled={!naming.trim()}>Keep</button>
          <button type="button" className="btn small ghost" onClick={() => setNaming(null)}>Cancel</button>
        </form>
      )}
      <Grid key={ref} source={source} tabKey={tabKey} />
    </div>
  );
}
