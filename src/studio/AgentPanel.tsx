// D4.12 · Testing a function = asking the agent. You write a request as you would
// ask it ("which row of sales.csv has the highest revenue?"); the agent works with
// the functions (this one's draft, when there is one) and every call shows as it
// happens: the function, its inputs, the result's shape, its time and the SQL. A
// cell where the agent got it done with this function can be kept as a test.
// The agent sees names, types and counts only, never a value.
import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, CircleX, Send, Square, X } from "lucide-react";
import { toast } from "../ui/toast";
import { askAgent, getAgent, runSkillTests, runTests, type AgentRun, type AgentStep, type Manifest, type TestCase, type TestResult } from "./api";
import { downloadUrl } from "../workbench/api";
import { WhatRan } from "./parts";

interface Cell { request: string; steps: AgentStep[]; texts: string[]; answer: string | null; error?: string; running: boolean; model?: string }

/** A test in words: the request, then what must happen. */
export function describeTest(t: TestCase, fn: string): string {
  const e = t.expect, parts = [`uses ${fn}`];
  if (e.stop) parts.push(`stops: “${e.stop}”`);
  if (e.rows !== undefined) parts.push(`${e.rows} row${e.rows === 1 ? "" : "s"}`);
  if (e.columns) parts.push(`columns ${e.columns.join(", ")}`);
  return parts.join("; ");
}

/** For a skill: did it get done with the skill's functions only? (`used` here: it went outside them.) */
function verdictSkill(c: Cell, functions: string[]): { used: boolean; ok?: AgentStep; stopped?: AgentStep } {
  const outside = c.steps.some((s) => !functions.includes(s.fn));
  const ok = [...c.steps].reverse().find((s) => s.status === "ok" && s.shape?.columns.length) ?? c.steps.find((s) => s.status === "ok");
  return outside ? { used: true } : { used: false, ok };
}

/** Did the agent use `fn`, and how did it go: for the cell's verdict and "Keep as a test". */
function verdict(c: Cell, fn: string): { used: boolean; ok?: AgentStep; stopped?: AgentStep } {
  const mine = c.steps.filter((s) => s.fn === fn);
  return { used: mine.length > 0, ok: [...mine].reverse().find((s) => s.status === "ok"), stopped: mine.find((s) => s.status === "stopped") };
}

const argText = (p: Record<string, unknown>) => Object.entries(p).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");

export function StepRow({ s, fn }: { s: AgentStep; fn: string }) {
  return (
    <li className={`ag-step ${s.status} ${s.fn === fn ? "mine" : ""}`}>
      <div className="ag-step-head">
        <span className="ag-step-id">{s.id}</span>
        <code className="ag-fn">{s.fn}</code>
        {s.draft && <span className="tag draft">v{s.version} being tested</span>}
        <span className="ag-args">({argText(s.params)})</span>
      </div>
      <div className="ag-step-out">
        {s.status === "running" ? <span className="pf-help">running…</span>
          : s.status === "ok" && s.shape ? (
            <span>→ <code>{s.shape.ref}</code> · {s.shape.rows} row{s.shape.rows === 1 ? "" : "s"}{s.shape.columns.length ? ` · ${s.shape.columns.map((c) => c.split(":")[0]).join(", ")}` : ""}
              {s.shape.meta && Object.keys(s.shape.meta).length > 0 && <span className="pf-help"> · {JSON.stringify(s.shape.meta)}</span>}
              {typeof s.shape.meta?.test === "string" && <span className="ag-bad"> {s.shape.meta.test}</span>}
              {s.fn === "export_result" && typeof s.shape.meta?.file === "string" && !s.shape.meta.test && <> · <a className="link-btn" href={downloadUrl(s.shape.meta.file)} download>Download</a></>}
              {s.ms !== undefined && <span className="pf-help"> · {s.ms} ms</span>}</span>
          ) : <span className="ag-bad">{s.status === "stopped" ? "stopped" : s.status}: {s.message}</span>}
      </div>
      {s.executed && s.executed.length > 0 && <WhatRan executed={s.executed} label="SQL" />}
    </li>
  );
}

export function AgentPanel({ m, skill, draft, tests, results, onKeepTest, onRemoveTest }: {
  /** The function under test; or, with `skill`, nothing. */
  m?: Manifest;
  /** D5.10 · A skill under test instead: the agent follows it, with its functions only. */
  skill?: { id: string; version: number; functions: string[] };
  /** Test the draft (the version just saved) rather than the version in use. */
  draft: boolean;
  tests: TestCase[];
  /** Results from Save (its tests run when it saves). */
  results?: TestResult[] | null;
  onKeepTest?(t: TestCase): void;
  onRemoveTest?(i: number): void;
}) {
  const [model, setModel] = useState<{ model: string | null; ready: boolean } | null>(null);
  const [cells, setCells] = useState<Cell[]>([]);
  const [input, setInput] = useState("");
  const [ran, setRan] = useState<TestResult[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { getAgent().then(setModel, () => setModel({ model: null, ready: false })); }, []);
  const subject = skill ? { id: skill.id, version: skill.version, label: `/${skill.id}` } : { id: m!.id, version: m!.version, label: m!.id };
  // For a skill: success is using its functions only; the "function under test" is none.
  const judgeOf = (c: Cell) => (skill ? verdictSkill(c, skill.functions) : verdict(c, subject.id));
  useEffect(() => { setCells([]); setRan(null); setOpen(null); }, [subject.id, subject.version]);
  useEffect(() => { if (results) setRan(results); }, [results]);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [cells]);
  const running = cells.some((c) => c.running);

  async function ask() {
    const request = input.trim();
    if (!request || running) return;
    setInput("");
    const i = cells.length;
    const patch = (f: (c: Cell) => Cell) => setCells((cs) => cs.map((c, j) => (j === i ? f(c) : c)));
    setCells((cs) => [...cs, { request, steps: [], texts: [], answer: null, running: true }]);
    abort.current = new AbortController();
    try {
      await askAgent(request, draft && !skill ? subject.id : undefined, (e) => {
        if (e.type === "start") patch((c) => ({ ...c, model: e.model }));
        else if (e.type === "step") patch((c) => ({ ...c, steps: c.steps.some((s) => s.id === e.step.id) ? c.steps.map((s) => (s.id === e.step.id ? e.step : s)) : [...c.steps, e.step] }));
        else if (e.type === "text") patch((c) => ({ ...c, texts: [...c.texts, e.text] }));
        else if (e.type === "answer") patch((c) => ({ ...c, answer: e.text }));
        else if (e.type === "error") patch((c) => ({ ...c, error: e.message }));
      }, abort.current.signal, skill ? { skill: skill.id, skillDraft: draft } : undefined);
    } catch (e) {
      if ((e as Error).name !== "AbortError") patch((c) => ({ ...c, error: (e as Error).message }));
      else patch((c) => ({ ...c, error: "Stopped." }));
    } finally {
      patch((c) => ({ ...c, running: false })); abort.current = null;
      // The model may have been chosen on this first request: show its name.
      getAgent().then(setModel, () => {});
    }
  }

  function keep(c: Cell) {
    const v = judgeOf(c);
    // A skill's test checks the row count only: the agent may reach the answer with other columns.
    const expect: TestCase["expect"] = v.ok?.shape ? (skill ? { rows: v.ok.shape.rows } : { rows: v.ok.shape.rows, columns: v.ok.shape.columns.map((x) => x.split(":")[0]) }) : v.stopped ? { stop: v.stopped.message } : {};
    onKeepTest?.({ name: c.request.length > 40 ? `${c.request.slice(0, 38)}…` : c.request, request: c.request, expect });
  }

  async function runAll() {
    setTesting(true);
    try { setRan(await (skill ? runSkillTests(skill.id, draft) : runTests(subject.id, draft))); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } finally { setTesting(false); getAgent().then(setModel, () => {}); }
  }

  return (
    <section className="runner agent" aria-label="Test with the agent">
      <h3><Bot size={15} aria-hidden /> Test with the agent {draft && <span className="tag draft">v{subject.version}</span>}</h3>
      <p className="pf-help">
        {model?.ready ? <>Model <code>{model.model}</code>. </> : model ? <b className="ag-bad">No model: put DJARI_MODEL_KEY, DJARI_MODEL_URL and DJARI_MODEL in the project's .env file and restart. </b> : null}
        Ask for something as you would ask the AI; see whether it gets it done with <code>{subject.label}</code>{skill ? ", using only its functions" : ""}. It sees names, types and counts only.
        Calls that would ask are approved for the test; writes keep nothing.
      </p>

      <div className="ag-cells">
        {cells.length === 0 && <p className="pf-help ag-empty">e.g. “{tests[0]?.request ?? `Use ${subject.label} on sales.csv`}”</p>}
        {cells.map((c, i) => {
          const v = judgeOf(c);
          const success = !c.running && !c.error && (v.ok || v.stopped);
          return (
            <div key={i} className="ag-cell">
              <div className="ag-request">{c.request}</div>
              {c.steps.length > 0 && <ol className="ag-steps">{c.steps.map((s) => <StepRow key={s.id} s={s} fn={skill ? "" : subject.id} />)}</ol>}
              {c.texts.map((t, j) => <p key={j} className="ag-text">{t}</p>)}
              {c.running && <p className="pf-help">The agent is working…</p>}
              {c.answer && <div className="ag-answer">{c.answer}</div>}
              {c.error && <p className="ag-bad">{c.error}</p>}
              {!c.running && (
                <div className="ag-verdict">
                  {success ? <span className="ag-good"><CheckCircle2 size={13} aria-hidden /> {skill ? `Done with ${subject.label}` : `Used ${subject.id}`}{v.ok?.shape && v.ok.shape.columns.length ? `: ${v.ok.shape.rows} row${v.ok.shape.rows === 1 ? "" : "s"}` : ""}</span>
                    : <span className="ag-bad"><CircleX size={13} aria-hidden /> {skill ? (v.used ? "It used a function the skill doesn't list" : "Nothing ran") : v.used ? `${subject.id} was used but didn't succeed` : `Didn't use ${subject.id}`}</span>}
                  {onKeepTest && success && <button type="button" className="btn small" onClick={() => keep(c)}>Keep as a test</button>}
                </div>
              )}
            </div>
          );
        })}
        <div ref={end} />
      </div>

      <div className="ag-input">
        <textarea rows={2} value={input} placeholder="Ask the agent…" disabled={!model?.ready}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void ask(); } }} />
        {running ? <button type="button" className="btn" onClick={() => abort.current?.abort()} aria-label="Stop"><Square size={13} aria-hidden /></button>
          : <button type="button" className="btn primary" disabled={!input.trim() || !model?.ready} onClick={() => void ask()} aria-label="Send"><Send size={13} aria-hidden /></button>}
      </div>

      <div className="saved-tests">
        <div className="saved-head">
          <h4>Tests ({tests.length})</h4>
          {tests.length > 0 && <button type="button" className="btn" disabled={testing || !model?.ready} onClick={() => void runAll()}>{testing ? "Running…" : "Run tests"}</button>}
        </div>
        {tests.length === 0 && <p className="pf-help">None yet: ask the agent above, and keep a cell where it got it done.</p>}
        <ul className="test-list">
          {tests.map((t, i) => {
            const r = ran?.[i];
            return (
              <li key={`${i}:${t.name}`} className={r ? (r.pass ? "pass" : "fail") : ""}>
                <span className="test-mark">{r ? (r.pass ? "✓" : "✗") : "·"}</span>
                <span className="test-body">
                  <span className="test-name">“{t.request}”</span>
                  <span className="test-what">{describeTest(t, subject.label)}</span>
                  {r && <span className={r.pass ? "test-what" : "test-why"}>{r.message}</span>}
                  {r?.run && <button type="button" className="link-btn" onClick={() => setOpen(open === i ? null : i)}>{open === i ? "Hide what the agent did" : "What the agent did"}</button>}
                  {open === i && r?.run && <RunView run={r.run} fn={skill ? "" : subject.id} />}
                </span>
                {onRemoveTest && <button type="button" className="icon-btn" aria-label={`Remove ${t.name}`} onClick={() => onRemoveTest(i)}><X size={12} /></button>}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function RunView({ run, fn }: { run: AgentRun; fn: string }) {
  return (
    <div className="ag-cell ag-past">
      {run.steps.length > 0 && <ol className="ag-steps">{run.steps.map((s) => <StepRow key={s.id} s={s} fn={fn} />)}</ol>}
      {run.answer && <div className="ag-answer">{run.answer}</div>}
      {run.error && <p className="ag-bad">{run.error}</p>}
      <p className="pf-help">{run.model} · {(run.ms / 1000).toFixed(1)} s</p>
    </div>
  );
}
