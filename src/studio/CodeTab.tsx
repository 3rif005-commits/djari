// D4.10 / D4.11 · The RISC and CISC tabs: each function's code, shown read-only
// with Edit → Save / Cancel. Every function added here is raw JavaScript run in the
// sandbox; its doc comment says what it does, its inputs and what it gives back (the
// AI reads it); problems show live with their line.
// RISC and CISC have the same page: New, search and effect filter on the left; the code
// with Edit, the rules it must meet, its versions; the test chat on the right.
// - RISC: the built-in steps are Djari's own code (shown, not editable: Edit is off).
//   New RISC functions are accepted only if they meet RISC_RULES.
// - CISC: written by you or by the AI agent (Save as CISC, K5); CISC_RULES.
// D4.12 · Save stores a new version and runs its tests: it is used only if they pass.
// Old versions stay and can be used again.
import { useEffect, useMemo, useRef, useState } from "react";
import { History, Pencil, Play, Save } from "lucide-react";
import { useAIPanel } from "../ai/AIPanel";
import { useSettings } from "./SettingsContext";
import { readHeader, type CodeProblem } from "../../shared/ciscCode";
import { toast } from "../ui/toast";
import { dropDraft, getSources, restore, saveDraft, validate, type Entry, type Mode, type TestCase, type TestResult } from "./api";
import { DecisionBadge, EffectBadge, ListHead, Split } from "./parts";
import { AgentPanel } from "./AgentPanel";

/** What a RISC function added here must meet to be used (checked on the server). */
const RISC_RULES = [
  "Its doc comment says what it does, its inputs (@param), what it returns (@returns), and @effect read or compute.",
  "It is one step: at most one lib.result, no other functions (lib.risc), no saving.",
  "It returns a result handle, never values.",
  "It has at least one test (a request to the agent), and the agent gets every one done using this function.",
  "Each of its calls runs in under 1 second.",
  "Its name isn't used by another function.",
];

const FX_FILTERS: ["" | "read" | "compute" | "write", string][] = [["", "all"], ["read", "read"], ["compute", "compute"], ["write", "write"]];

/** What a CISC function must meet to be used (checked on the server). */
const CISC_RULES = [
  "Its doc comment says what it does, its inputs (@param), what it returns (@returns), and its @effect.",
  "It does a whole job: as many queries (lib.result, lib.read) and steps (lib.risc.name) as it needs.",
  "It returns a result handle, never values; lib.stop says why when a check fails.",
  "It has at least one test (a request to the agent), and the agent gets every one done using this function.",
  "Its name isn't used by another function.",
];

const NEW_CISC = `/**
 * What this function does, in one sentence (the AI reads it).
 * @param {table} table The table.
 * @param {column of table} group The column to group by.
 * @param {column of table} value A number column to add up.
 * @returns One row per group, largest first.
 * @effect compute
 */
function my_job(input, lib) {
  const t = lib.table(input.table);
  const g = lib.column(t, input.group), v = lib.column(t, input.value);
  if (v.type !== "integer" && v.type !== "decimal") lib.stop("The value column must hold numbers.");
  return lib.result(\`SELECT \${lib.q(g.name)}, sum(\${lib.q(v.name)}) AS \${lib.q(v.name)} FROM \${t.name} GROUP BY 1 ORDER BY 2 DESC\`);
}
`;

const NEW_RISC = `/**
 * What this function does, in one sentence (the AI reads it).
 * @param {table} table The table.
 * @param {column of table} column A column of it.
 * @returns What it gives back.
 * @effect compute
 */
function my_step(input, lib) {
  const t = lib.table(input.table);
  const c = lib.column(t, input.column);
  return lib.result(\`SELECT * FROM \${t.name} WHERE \${lib.q(c.name)} IS NOT NULL\`);
}
`;

/** The live reading of the code: its doc comment, then whether the JavaScript parses. */
function check(code: string): { problems: CodeProblem[]; header?: ReturnType<typeof readHeader>["header"] } {
  const { header, problems } = readHeader(code);
  if (problems.length) return { problems };
  try { new Function(code); } catch (e) { return { problems: [{ line: 0, message: `The JavaScript doesn't read: ${(e as Error).message}` }] }; }
  return { problems: [], header };
}

export function CodeTab({ tier, entries, refresh, select }: { tier: "risc" | "cisc"; entries: Entry[] | null; refresh(): Promise<unknown>; mode?: Mode; select?: string }) {
  const all = useMemo(() => (entries ?? []).filter((e) => e.tier === tier), [entries, tier]);
  const [q, setQ] = useState("");
  const [fx, setFx] = useState<"" | "read" | "compute" | "write">("");
  const list = all.filter((e) => { const m = e.active ?? e.draft; return !!m && (!fx || m.effect === fx) && (!q || `${e.id} ${m.description}`.toLowerCase().includes(q.toLowerCase())); });
  const [sel, setSel] = useState<string>(select ?? (tier === "cisc" ? "find_highest" : "list_tables"));
  // Opened on a function (Settings search, "open in Settings").
  useEffect(() => { if (select) setSel(select); }, [select]);
  const isNew = sel === "";
  const cur = all.find((e) => e.id === sel);
  const shown = cur ? (cur.draft ?? cur.active) : null;
  const readOnly = !!cur && cur.builtIn && tier === "risc";
  const [sources, setSources] = useState<Record<string, string> | null>(null);
  useEffect(() => { if (tier === "risc") getSources().then((x) => setSources(x.risc), () => {}); }, [tier]);
  /** The code being edited; null when the code is shown read-only. */
  const [edit, setEdit] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState<TestResult[] | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  useEffect(() => { setEdit(sel === "" ? (tier === "risc" ? NEW_RISC : NEW_CISC) : null); setValidation(null); }, [sel, tier]);
  const home = tier === "cisc" ? "find_highest" : "list_tables";
  const rules = tier === "risc" ? RISC_RULES : CISC_RULES;

  const code = edit ?? (readOnly ? sources?.[sel] ?? shown?.implementation ?? "" : shown?.code ?? "");
  // Built-in RISC steps are Djari's own source, not the sandbox format: only code you can edit is checked.
  const { problems, header } = useMemo(() => (readOnly ? { problems: [] as CodeProblem[], header: undefined } : check(code)), [code, readOnly]);
  if (!entries) return <div className="studio-empty">Loading…</div>;

  /** Save code and tests as a new version: it is used only if its tests pass. */
  async function commit(nextCode: string, tests: TestCase[]) {
    const id = cur?.id ?? readHeader(nextCode).header?.id;
    if (!id) return;
    setBusy(true);
    try {
      await saveDraft(id, { code: nextCode, tests, tier });
      if (!tests.length) {
        await refresh();
        setSel(id);
        toast({ text: "Saved, but not in use yet: ask the agent (on the right) to do something with it, and keep a cell where it got it done as a test." });
        return true;
      }
      try {
        const r = await validate(id);
        setValidation(r.tests);
        toast({ text: `${id} v${r.manifest.version} passed its tests and is in use.` });
      } catch (e) {
        const tests = (e as { body?: { tests?: TestResult[] } }).body?.tests;
        if (tests) setValidation(tests);
        const why = tests?.find((x) => !x.pass)?.message ?? (e as Error).message;
        toast({ text: `Saved, but a test fails (${why}): the version in use doesn't change.`, tone: "error" });
      }
      await refresh();
      return true;
    } catch (e) {
      toast({ text: (e as Error).message, tone: "error" });
      return false;
    } finally { setBusy(false); }
  }
  function goTo(line: number) {
    const el = area.current;
    if (!el || line < 1) return;
    const starts = [0, ...[...code.matchAll(/\n/g)].map((m) => m.index! + 1)];
    el.focus();
    el.setSelectionRange(starts[line - 1] ?? 0, (starts[line] ?? code.length + 1) - 1);
  }
  const draft = cur?.draft ?? null;
  const lines = code.split("\n");
  const badLines = new Set(problems.map((p) => p.line));
  const tests = shown?.tests ?? [];

  return (
    <Split
      left={<aside className="fn-list">
        <ListHead<"" | "read" | "compute" | "write"> newLabel={`New ${tier.toUpperCase()} function`} onNew={() => setSel("")} q={q} onQ={setQ} placeholder="Search functions"
          filters={FX_FILTERS} filter={fx} onFilter={setFx} />
        <ul>
          {isNew && <li><button type="button" className="on"><code>{header?.id ?? "new function"}</code><span className="fn-badges"><span className="tag draft">not saved</span></span></button></li>}
          {list.map((e) => (
            <li key={e.id}>
              <button type="button" className={e.id === sel ? "on" : ""} onClick={() => setSel(e.id)}>
                <code>{e.id}</code>
                <span className="fn-badges">
                  <EffectBadge effect={(e.active ?? e.draft)!.effect} />
                  {e.active ? <span className="tag">v{e.active.version}</span> : <span className="tag">not in use</span>}
                  {e.draft && <span className="tag draft">v{e.draft.version} {e.draft.tests.length ? "failing" : "untested"}</span>}
                  <span className="tag">{e.builtIn ? "built in" : "added"}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>}

      main={<section className="fn-detail recipe" aria-label={`${tier.toUpperCase()} function`}>
        <h2><code>{isNew ? header?.id ?? `New ${tier.toUpperCase()} function` : sel}</code> {(header ?? shown) && <EffectBadge effect={(header ?? shown!).effect} />}
          {cur && <span className="tag">{cur.builtIn ? "built in" : "added"}</span>}
          {cur?.active && <RunItButton id={cur.id} />}</h2>
        {shown && <p>{shown.description}</p>}
        {cur && <p className="fn-perm"><b>Now:</b> <DecisionBadge d={cur.now} /> <span className="pf-help">{cur.now.reason}</span></p>}
        <p className="pf-help">
          {readOnly ? "A built-in step: part of Djari (server/functions/risc.ts), so its code can't be edited here. To do something else, add a RISC function of your own."
            : tier === "cisc" ? "A whole job in one function, run in the sandbox. Write one with New, or ask the AI: Save as CISC on an answer whose plan worked."
            : "One step, run in the sandbox."}
        </p>
        <details className="rules" open={isNew}>
          <summary>Accepted when</summary>
          <ol>{rules.map((r) => <li key={r}>{r}</li>)}</ol>
        </details>

        {draft && edit === null && (
          <div className="draft-note">
            <span>
              {draft.tests.length === 0 ? `v${draft.version} is saved but has no test yet, so it can't be checked. Ask the agent on the right to use it, and keep a cell where it got it done.`
                : validation ? `v${draft.version} was saved but a test fails.` : `v${draft.version} isn't in use yet: its tests haven't been run.`}
              {" "}{cur?.active ? `v${cur.active.version} stays in use.` : "Nothing is in use yet."}
            </span>
            {draft.tests.length > 0 && (
              <button type="button" className="btn small" disabled={busy} onClick={() => void commit(draft.code ?? "", draft.tests)}>{busy ? "Running…" : "Run its tests and use it"}</button>
            )}
            <button type="button" className="btn small ghost" onClick={async () => { await dropDraft(cur!.id); setValidation(null); await refresh(); }}>Drop v{draft.version}</button>
          </div>
        )}

        <div className="code-main">
          <div className="code-head">
            <span className="pf-name">The code <span className="pf-help">JavaScript, run in a sandbox: no files, no network; data only through lib</span></span>
            <span className="ws-spacer" />
            {readOnly ? (
              <button type="button" className="btn small" disabled title="A built-in step is part of Djari: add a RISC function of your own instead"><Pencil size={12} aria-hidden /> Edit</button>
            ) : edit === null ? (
              <button type="button" className="btn small" onClick={() => setEdit(shown?.code ?? "")}><Pencil size={12} aria-hidden /> Edit</button>
            ) : (
              <>
                <button type="button" className="btn small primary" disabled={!header || busy || (!isNew && edit === shown?.code)}
                  title={header ? "Saves a new version; it is used only if its tests pass" : "Fix the problems first"}
                  onClick={async () => { if (await commit(edit, tests)) setEdit(null); }}>
                  <Save size={12} aria-hidden /> {busy ? "Checking…" : "Save"}
                </button>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => (isNew ? setSel(home) : setEdit(null))}>Cancel</button>
              </>
            )}
          </div>
          {edit === null ? (
            <div className="editor static">
              <div className="gutter" aria-hidden>{lines.map((_, i) => <div key={i}>{i + 1}</div>)}</div>
              <pre className="code-static">{code}</pre>
            </div>
          ) : (
            <div className="editor">
              <div className="gutter" ref={gutter} aria-hidden>
                {lines.map((_, i) => <div key={i} className={badLines.has(i + 1) ? "bad" : ""}>{i + 1}</div>)}
              </div>
              <textarea ref={area} className="code-area" spellCheck={false} value={edit} rows={Math.max(12, lines.length + 1)} autoFocus
                aria-label="Function code"
                onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { if (isNew) setSel(home); else setEdit(null); return; }
                  if (e.key === "Tab" && !e.shiftKey) {
                    e.preventDefault();
                    const el = e.currentTarget, st = el.selectionStart;
                    setEdit(edit.slice(0, st) + "  " + edit.slice(el.selectionEnd));
                    requestAnimationFrame(() => el.setSelectionRange(st + 2, st + 2));
                  }
                }}
                onChange={(e) => setEdit(e.target.value)} />
            </div>
          )}
          {problems.length > 0 ? (
            <ul className="problems" aria-live="polite">
              {problems.map((p, i) => <li key={i}>{p.line > 0 && edit !== null ? <button type="button" onClick={() => goTo(p.line)}>Line {p.line}</button> : null} {p.message}</li>)}
            </ul>
          ) : header && (
            <div className="header-read">
              <span><b>{header.id}</b>({header.params.map((p) => `${p.name}: ${p.type === "string" ? "text" : p.type}${p.of ? ` of ${p.of}` : ""}`).join(", ")})</span>
              <span className="pf-help">gives back: {header.result} · {header.effect}</span>
            </div>
          )}
        </div>

        {cur && (
          <>
            <h3><History size={14} aria-hidden /> Versions</h3>
            <ul className="versions">
              {cur.versions.map((v) => (
                <li key={v.version}>
                  <span className="tag">v{v.version}</span> {v.status === "draft" ? (draft?.tests.length ? "a test fails" : "no test yet") : "passed its tests"}{cur.active?.version === v.version ? <b> · in use</b> : null}
                  <span className="pf-help">{v.at === "built in" ? "built in" : new Date(v.at).toLocaleString()}</span>
                  {v.status === "validated" && cur.active?.version !== v.version && (
                    <button type="button" className="btn small" onClick={async () => { try { await restore(cur.id, v.version); await refresh(); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } }}>Use this one</button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>}

      right={shown ? (
        <div className="runner-wrap">
          <AgentPanel m={shown} draft={!!draft && shown === draft} tests={tests} results={validation}
            onKeepTest={readOnly ? undefined : (t) => void commit(shown.code ?? "", [...tests, t])}
            onRemoveTest={readOnly ? undefined : (i) => void commit(shown.code ?? "", tests.filter((_, j) => j !== i))} />
        </div>
      ) : <section className="runner"><h3>Test with the agent</h3><p className="pf-help">Save it first; then ask the agent to use it.</p></section>} />
  );
}

/** K7 · Run it yourself: "!name " typed into the AI panel (run mode, no AI). */
function RunItButton({ id }: { id: string }) {
  const ai = useAIPanel();
  const settings = useSettings();
  return (
    <button type="button" className="btn small run-it" title={`Type !${id} in the AI panel: run it yourself, with completion`} onClick={() => { settings.close(); ai?.type(`!${id} `); }}>
      <Play size={12} aria-hidden /> Run it yourself
    </button>
  );
}
