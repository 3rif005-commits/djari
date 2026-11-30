// D5.10 · The Skills tab: a skill is one text (name, when to use it, the functions
// it may use, then its instructions). Shown read-only with Edit → Save / Cancel;
// Save stores a new version and runs its tests (requests to the agent, which
// follows the skill): it is used only if they pass. On the right, the test chat.
// In the AI panel, /name runs it.
import { useEffect, useMemo, useState } from "react";
import { History, Pencil, Play, Save } from "lucide-react";
import { useAIPanel } from "../ai/AIPanel";
import { ListHead, Split } from "./parts";
import { useSettings } from "./SettingsContext";
import { readSkill } from "../../shared/skill";
import { toast } from "../ui/toast";
import { AgentPanel } from "./AgentPanel";
import { dropSkillDraft, listSkills, restoreSkill, saveSkillDraft, validateSkill, type Entry, type SkillEntry, type TestCase, type TestResult } from "./api";

type SkillFilter = "all" | "inuse" | "notinuse";
const SKILL_FILTERS: [SkillFilter, string][] = [["all", "all"], ["inuse", "in use"], ["notinuse", "not in use"]];
/** What a skill must meet to be used (checked on the server). */
const SKILL_RULES = [
  "Its header says its name (its trigger, /name), when to use it, and the functions it may use, each one that exists.",
  "Its instructions follow the header, in plain words.",
  "It has at least one test (a request to the agent), and the agent gets every one done with the skill's functions only.",
];

const NEW_SKILL = `---
name: region_report
when: When the person asks how one region is doing.
functions: filter, totals_by, find_highest
---
Find the region's rows with filter, then its best row with find_highest.
Answer in two sentences, with the values as holes.
`;

export function SkillsTab({ entries, select }: { entries: Entry[] | null; select?: string }) {
  const [skills, setSkills] = useState<SkillEntry[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [edit, setEdit] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState<TestResult[] | null>(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const refresh = () => listSkills().then((s) => { setSkills(s); return s; });
  useEffect(() => { void refresh().then((s) => setSel((x) => select ?? x ?? s[0]?.id ?? "")); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (select) setSel(select); }, [select]);
  useEffect(() => { setEdit(sel === "" ? NEW_SKILL : null); setValidation(null); }, [sel]);

  const known = useMemo(() => new Set((entries ?? []).filter((e) => e.active).map((e) => e.id)), [entries]);
  const cur = skills?.find((s) => s.id === sel);
  const shown = cur ? (cur.draft ?? cur.active) : null;
  const text = edit ?? shown?.text ?? "";
  const { skill, problems } = useMemo(() => readSkill(text, (f) => known.has(f)), [text, known]);
  if (!skills) return <div className="studio-empty">Loading…</div>;
  const isNew = sel === "";
  const tests = shown?.tests ?? [];

  /** Save a new version, then run its tests: it is used only if they pass. */
  async function commit(nextText: string, nextTests: TestCase[]) {
    const id = cur?.id ?? readSkill(nextText).skill?.id;
    if (!id) return false;
    setBusy(true);
    try {
      await saveSkillDraft(id, { text: nextText, tests: nextTests });
      if (!nextTests.length) {
        await refresh(); setSel(id);
        toast({ text: "Saved, but not in use yet: ask the agent on the right, and keep a cell where it got it done as a test." });
        return true;
      }
      try {
        const r = await validateSkill(id);
        setValidation(r.tests);
        toast({ text: `/${id} v${r.skill.version} passed its tests and is in use.` });
      } catch (e) {
        const t = (e as { body?: { tests?: TestResult[] } }).body?.tests;
        if (t) setValidation(t);
        const why = t?.find((x) => !x.pass)?.message ?? (e as Error).message;
        toast({ text: `Saved, but a test fails (${why}): the version in use doesn't change.`, tone: "error" });
      }
      await refresh();
      return true;
    } catch (e) { toast({ text: (e as Error).message, tone: "error" }); return false; } finally { setBusy(false); }
  }

  const visible = skills.filter((x) => (filter === "all" || (filter === "inuse" ? !!x.active : !x.active || !!x.draft)) && (!q || x.id.includes(q.toLowerCase())));
  const lines = text.split("\n");
  const badLines = new Set(problems.map((p) => p.line));
  const home = () => setSel(skills[0]?.id ?? null);

  // The same page as RISC and CISC: New, search and filter on the left; the text with
  // Edit, the rules, its versions; the test chat on the right.
  return (
    <Split
      left={<aside className="fn-list">
        <ListHead<SkillFilter> newLabel="New skill" onNew={() => setSel("")} q={q} onQ={setQ} placeholder="Search skills"
          filters={SKILL_FILTERS} filter={filter} onFilter={setFilter} />
        <ul>
          {isNew && <li><button type="button" className="on"><code>/{skill?.id ?? "new skill"}</code><span className="fn-badges"><span className="tag draft">not saved</span></span></button></li>}
          {visible.map((x) => (
            <li key={x.id}>
              <button type="button" className={x.id === sel ? "on" : ""} onClick={() => setSel(x.id)}>
                <code>/{x.id}</code>
                <span className="fn-badges">
                  {x.active ? <span className="tag">v{x.active.version}</span> : <span className="tag">not in use</span>}
                  {x.draft && <span className="tag draft">v{x.draft.version} {x.draft.tests.length ? "failing" : "untested"}</span>}
                  <span className="tag">added</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {skills.length === 0 && !isNew && <p className="pf-help">No skills yet. A skill teaches the AI how to do a kind of task, with the functions it may use.</p>}
      </aside>}

      main={<section className="fn-detail recipe" aria-label="Skill">
        <h2><code>/{skill?.id ?? (isNew ? "new skill" : sel ?? "")}</code>
          {cur && <span className="tag">added</span>}
          {cur?.active && <UseItButton id={cur.id} />}</h2>
        {skill && <p>{skill.when}</p>}
        {skill && <p className="pf-help">May use: {skill.functions.map((f) => <code key={f} className="chip">{f}</code>)}</p>}
        <p className="pf-help">In the AI panel, <code>/{skill?.id ?? "name"}</code> runs it: the AI follows these instructions with these functions only.</p>
        <details className="rules" open={isNew}>
          <summary>Accepted when</summary>
          <ol>{SKILL_RULES.map((r) => <li key={r}>{r}</li>)}</ol>
        </details>

        {cur?.draft && edit === null && (
          <div className="draft-note">
            <span>{cur.draft.tests.length ? (validation ? `v${cur.draft.version} was saved but a test fails.` : `v${cur.draft.version} isn't in use yet: its tests haven't been run.`) : `v${cur.draft.version} has no test yet: ask the agent on the right and keep a cell where it got it done.`} {cur.active ? `v${cur.active.version} stays in use.` : "Nothing is in use yet."}</span>
            {cur.draft.tests.length > 0 && <button type="button" className="btn small" disabled={busy} onClick={() => void commit(cur.draft!.text, cur.draft!.tests)}>{busy ? "Running…" : "Run its tests and use it"}</button>}
            <button type="button" className="btn small ghost" onClick={async () => { await dropSkillDraft(cur.id); setValidation(null); await refresh(); }}>Drop v{cur.draft.version}</button>
          </div>
        )}

        <div className="code-main">
          <div className="code-head">
            <span className="pf-name">The skill <span className="pf-help">a header (name, when, functions), then the instructions</span></span>
            <span className="ws-spacer" />
            {edit === null ? (
              <button type="button" className="btn small" onClick={() => setEdit(shown?.text ?? "")}><Pencil size={12} aria-hidden /> Edit</button>
            ) : (
              <>
                <button type="button" className="btn small primary" disabled={!skill || busy || (!isNew && edit === shown?.text)} onClick={async () => { if (await commit(edit, tests)) setEdit(null); }}>
                  <Save size={12} aria-hidden /> {busy ? "Checking…" : "Save"}
                </button>
                <button type="button" className="btn small ghost" disabled={busy} onClick={() => (isNew ? home() : setEdit(null))}>Cancel</button>
              </>
            )}
          </div>
          {edit === null ? (
            <div className="editor static">
              <div className="gutter" aria-hidden>{lines.map((_, i) => <div key={i}>{i + 1}</div>)}</div>
              <pre className="code-static">{text}</pre>
            </div>
          ) : (
            <div className="editor">
              <div className="gutter" aria-hidden>{lines.map((_, i) => <div key={i} className={badLines.has(i + 1) ? "bad" : ""}>{i + 1}</div>)}</div>
              <textarea className="code-area" spellCheck value={edit} rows={Math.max(10, lines.length + 1)} autoFocus aria-label="Skill"
                onKeyDown={(e) => { if (e.key === "Escape") { if (isNew) home(); else setEdit(null); } }}
                onChange={(e) => setEdit(e.target.value)} />
            </div>
          )}
          {problems.length > 0 && <ul className="problems" aria-live="polite">{problems.map((p, i) => <li key={i}>Line {p.line}: {p.message}</li>)}</ul>}
        </div>

        {cur && (
          <>
            <h3><History size={14} aria-hidden /> Versions</h3>
            <ul className="versions">
              {cur.versions.map((v) => (
                <li key={v.version}>
                  <span className="tag">v{v.version}</span> {v.status === "draft" ? "not in use yet" : "passed its tests"}{cur.active?.version === v.version ? <b> · in use</b> : null}
                  <span className="pf-help">{new Date(v.at).toLocaleString()}</span>
                  {v.status === "validated" && cur.active?.version !== v.version && (
                    <button type="button" className="btn small" onClick={async () => { try { await restoreSkill(cur.id, v.version); await refresh(); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } }}>Use this one</button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>}

      right={shown ? (
        <div className="runner-wrap">
          <AgentPanel skill={{ id: shown.id, version: shown.version, functions: shown.functions }} draft={!!cur?.draft && shown === cur.draft} tests={tests} results={validation}
            onKeepTest={(t) => void commit(shown.text, [...tests, t])}
            onRemoveTest={(i) => void commit(shown.text, tests.filter((_, j) => j !== i))} />
        </div>
      ) : <section className="runner"><h3>Test with the agent</h3><p className="pf-help">Save the skill first; then ask the agent with it.</p></section>} />
  );
}

/** Use the skill: "/name " typed into the AI panel. */
function UseItButton({ id }: { id: string }) {
  const ai = useAIPanel();
  const settings = useSettings();
  return (
    <button type="button" className="btn small run-it" title={`Type /${id} in the AI panel`} onClick={() => { settings.close(); ai?.type(`/${id} `); }}>
      <Play size={12} aria-hidden /> Use it in the AI panel
    </button>
  );
}
