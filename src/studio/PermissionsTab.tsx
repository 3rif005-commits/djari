// D4.15 · The permissions screen: the merged allow/ask/deny rules with the file
// each comes from, adding and removing rules, the default mode, and each file's
// disclosure level (P1). Raising a level is a protected action: it asks here.
// D4.8 · The call log.
import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, Save, Trash2 } from "lucide-react";
import { toast } from "../ui/toast";
import { rowsText, WhatRan } from "./parts";
import { addRule, getPermissions, getSettingsFiles, putSettingsFile, type SettingsFileText, listCalls, MODE_LABEL, removeRule, setDefaultMode, setDisclosure, type CallEntry, type Mode, type Permissions } from "./api";

const SCOPE_LABEL: Record<string, string> = { user: "~/.djari/settings.json (you, every workspace)", shared: ".djari/settings.json (this workspace, shared)", local: ".djari/settings.local.json (you, this workspace)" };
const LEVELS = ["0 · names and types only", "1 · + category values and totals", "2 · + up to 20 sample rows"];

export function PermissionsTab({ onChange }: { onChange(): void }) {
  const [p, setP] = useState<Permissions | null>(null);
  const [draft, setDraft] = useState({ list: "allow", rule: "", scope: "local" });
  const [raising, setRaising] = useState<{ file: string; level: number } | null>(null);
  const load = useCallback(() => getPermissions().then(setP, (e: Error) => toast({ text: e.message, tone: "error" })), []);
  useEffect(() => { void load(); }, [load]);
  const after = async (f: () => Promise<unknown>) => { try { await f(); await load(); onChange(); } catch (e) { toast({ text: (e as Error).message, tone: "error" }); } };
  if (!p) return <div className="studio-empty">Loading…</div>;

  return (
    <div className="perm">
      {p.problems.length > 0 && <ul className="perm-problems">{p.problems.map((x) => <li key={x}>{x}</li>)}</ul>}

      <section>
        <h3>Default mode</h3>
        <div className="row">
          <select value={p.defaultMode} onChange={(e) => void after(() => setDefaultMode(e.target.value as Mode, "local"))}>
            {(["default", "acceptEdits", "plan", "dontAsk"] as Mode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
            {p.defaultMode === "bypassPermissions" && <option value="bypassPermissions">{MODE_LABEL.bypassPermissions}</option>}
          </select>
          <span className="pf-help">From {p.modeFrom === "built-in" ? "the built-in default" : SCOPE_LABEL[p.modeFrom]}. Bypass permissions can only be the default from your user file.</span>
        </div>
      </section>

      <section>
        <h3>Rules</h3>
        <p className="pf-help">Checked deny, then ask, then allow; the first match decides, however specific the others are. Lists from the three files are combined.</p>
        {(["deny", "ask", "allow"] as const).map((list) => (
          <div key={list} className={`perm-list perm-${list}`}>
            <h4>{list}</h4>
            {p.rules.filter((r) => r.list === list).length === 0 && <p className="pf-help">None.</p>}
            <ul>
              {p.rules.filter((r) => r.list === list).map((r) => (
                <li key={`${r.scope}:${r.rule}`}>
                  <code>{r.rule}</code>
                  <span className="pf-help">{SCOPE_LABEL[r.scope]}</span>
                  <button type="button" className="icon-btn" aria-label={`Remove ${r.rule}`} onClick={() => void after(() => removeRule(list, r.rule, r.scope))}><Trash2 size={13} /></button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <form className="row perm-add" onSubmit={(e) => { e.preventDefault(); if (draft.rule.trim()) void after(async () => { await addRule(draft.list, draft.rule.trim(), draft.scope); setDraft({ ...draft, rule: "" }); }); }}>
          <select aria-label="List" value={draft.list} onChange={(e) => setDraft({ ...draft, list: e.target.value })}><option>allow</option><option>ask</option><option>deny</option></select>
          <input aria-label="Rule" className="grow" placeholder="save_table(name:report_*)  ·  read_columns(file:files/hr/**)" value={draft.rule} onChange={(e) => setDraft({ ...draft, rule: e.target.value })} />
          <select aria-label="File" value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value })}>
            <option value="local">.djari/settings.local.json</option><option value="shared">.djari/settings.json</option><option value="user">~/.djari/settings.json</option>
          </select>
          <button type="submit" className="btn primary"><Plus size={13} aria-hidden /> Add rule</button>
        </form>
      </section>

      <section>
        <h3>What the AI may see, per file</h3>
        <p className="pf-help">Level 0 for every file unless you raise it. Raising always asks; the AI never sees a cell value at level 0.</p>
        <table className="ptable">
          <thead><tr><th>File</th><th>Level</th></tr></thead>
          <tbody>
            {p.disclosure.map((d) => (
              <tr key={d.file}>
                <td>{d.file}</td>
                <td>
                  <select aria-label={`Level for ${d.file}`} value={d.level} onChange={(e) => {
                    const level = Number(e.target.value);
                    if (level > d.level) setRaising({ file: d.file, level });
                    else void after(() => setDisclosure(d.file, level));
                  }}>
                    {LEVELS.map((l, i) => <option key={i} value={i}>{l}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {raising && (
          <div className="approve" role="alertdialog" aria-label="Raise the disclosure level">
            <span>Let the AI see <b>{LEVELS[raising.level].slice(4)}</b> of <b>{raising.file}</b>? This is saved as a rule in .djari/settings.local.json.</span>
            <button type="button" className="btn primary" onClick={() => { const r = raising; setRaising(null); void after(() => setDisclosure(r.file, r.level)); }}>Raise it</button>
            <button type="button" className="btn" onClick={() => setRaising(null)}>Cancel</button>
          </div>
        )}
      </section>

      <SettingsFiles onSaved={async () => { await load(); onChange(); }} />
    </div>
  );
}

const FILE_LABEL = { user: "You, every workspace", shared: "Everyone who opens this workspace", local: "You, this workspace only" } as const;

/** The three settings files as written: read-only, with Edit → Save / Cancel. */
function SettingsFiles({ onSaved }: { onSaved(): Promise<void> }) {
  const [files, setFiles] = useState<SettingsFileText[] | null>(null);
  const [editing, setEditing] = useState<{ scope: string; text: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getSettingsFiles().then(setFiles, (e: Error) => toast({ text: e.message, tone: "error" })), []);
  useEffect(() => { void load(); }, [load]);
  if (!files) return null;
  async function save() {
    if (!editing) return;
    setBusy(true);
    try {
      await putSettingsFile(editing.scope, editing.text);
      setEditing(null); setProblem(null);
      await load(); await onSaved();
      toast({ text: "Saved. The rules apply now." });
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <section>
      <h3>Settings files</h3>
      <p className="pf-help">The rules above come from these three files. Edits here and in any text editor apply right away.</p>
      {files.map((f) => {
        const on = editing?.scope === f.scope;
        const text = on ? editing!.text : f.text;
        return (
          <div key={f.scope} className="code-main settings-file">
            <div className="code-head">
              <span className="pf-name">{FILE_LABEL[f.scope]} <code className="pf-help">{f.path}</code></span>
              <span className="ws-spacer" />
              {!on ? (
                <button type="button" className="btn small" disabled={!!editing} onClick={() => { setProblem(null); setEditing({ scope: f.scope, text: f.exists ? f.text : '{\n  "permissions": {\n    "allow": [],\n    "ask": [],\n    "deny": []\n  }\n}\n' }); }}>
                  <Pencil size={12} aria-hidden /> {f.exists ? "Edit" : "Create"}
                </button>
              ) : (
                <>
                  <button type="button" className="btn small primary" disabled={busy || text === f.text} onClick={() => void save()}><Save size={12} aria-hidden /> Save</button>
                  <button type="button" className="btn small ghost" disabled={busy} onClick={() => { setEditing(null); setProblem(null); }}>Cancel</button>
                </>
              )}
            </div>
            {on ? (
              <textarea className="code-area settings-area" spellCheck={false} autoFocus value={text} rows={Math.max(6, text.split("\n").length + 1)}
                aria-label={`${f.path}`}
                onKeyDown={(e) => { if (e.key === "Escape") { setEditing(null); setProblem(null); } }}
                onChange={(e) => { setEditing({ scope: f.scope, text: e.target.value }); setProblem(null); }} />
            ) : f.exists ? <pre className="code-static settings-static">{f.text}</pre>
              : <p className="pf-help">No file yet.</p>}
            {on && problem && <ul className="problems"><li>{problem} Nothing was saved.</li></ul>}
          </div>
        );
      })}
    </section>
  );
}

export function CallsTab() {
  const [calls, setCalls] = useState<CallEntry[] | null>(null);
  useEffect(() => { listCalls().then(setCalls, () => setCalls([])); }, []);
  if (!calls) return <div className="studio-empty">Loading…</div>;
  if (!calls.length) return <div className="studio-empty">No calls yet. Runs from the RISC and CISC tabs are logged here.</div>;
  return (
    <div className="calls">
      <table className="ptable">
        <thead><tr><th>When</th><th>Function</th><th>Mode</th><th>Outcome</th><th>Approved by</th><th>Time</th><th>Result</th></tr></thead>
        <tbody>
          {calls.map((c, i) => (
            <tr key={i} className={`call-${c.status}`}>
              <td>{new Date(c.at).toLocaleTimeString()}</td>
              <td><code>{c.fn}</code> v{c.version}<div className="pf-help">{Object.entries(c.params).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" ")}</div></td>
              <td>{MODE_LABEL[c.mode as Mode] ?? c.mode}</td>
              <td>{c.status}{c.message ? <div className="pf-help">{c.message}</div> : null}</td>
              <td>{c.approvedBy ?? "—"}</td>
              <td>{c.ms} ms</td>
              <td>
                {c.result ? `${c.result.ref} · ${rowsText(c.result.rows)}` : ""}
                {c.executed && <details className="call-sql"><summary>What ran ({c.executed.length})</summary><WhatRan executed={c.executed} label="SQL" /></details>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
