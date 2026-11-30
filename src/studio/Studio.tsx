// Settings (formerly the Function Studio tab): opened over the whole window, so the panes
// hold only the job. A left menu: AI (Functions RISC and CISC, Skills, AI model) and
// Access (Permissions, Call log). Each function section keeps P4's shape: read or write on
// the left, test with the agent on the right. Esc or "‹ Workspace" goes back.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Search, Settings as Gear } from "lucide-react";
import { toast } from "../ui/toast";
import { getAgent, listFunctions, listSkills, type Entry, type SkillEntry } from "./api";
import { CodeTab } from "./CodeTab";
import { SkillsTab } from "./SkillsTab";
import { CallsTab, PermissionsTab } from "./PermissionsTab";
import { useSettings, type SettingsSection } from "./SettingsContext";

export function useEntries() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const refresh = useCallback(() => listFunctions().then(setEntries, (e: Error) => toast({ text: e.message, tone: "error" })), []);
  useEffect(() => { void refresh(); }, [refresh]);
  return { entries, refresh };
}

const NAV: [string, [SettingsSection, string][]][] = [
  ["AI", [["risc", "Functions · RISC"], ["cisc", "Functions · CISC"], ["skills", "Skills"], ["model", "AI model"]]],
  ["Access", [["permissions", "Permissions"], ["calls", "Call log"]]],
];
const LABEL = Object.fromEntries(NAV.flatMap(([, xs]) => xs)) as Record<SettingsSection, string>;

interface Hit { section: SettingsSection; select?: string; label: string; detail: string }

/** The settings, over the window. Rendered once; shows only while open. */
export function Settings() {
  const settings = useSettings();
  const { entries, refresh } = useEntries();
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!settings.isOpen) return;
    void refresh();
    listSkills().then(setSkills, () => {});
    window.setTimeout(() => root.current?.focus({ preventScroll: true }), 0);
  }, [settings.isOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const hits = useMemo<Hit[]>(() => {
    const t = q.trim().toLowerCase();
    if (!t) return [];
    const out: Hit[] = [];
    for (const [s, label] of Object.entries(LABEL) as [SettingsSection, string][]) if (label.toLowerCase().includes(t)) out.push({ section: s, label, detail: "section" });
    for (const e of entries ?? []) {
      const m = e.active ?? e.draft;
      if (m && `${e.id} ${m.description}`.toLowerCase().includes(t)) out.push({ section: e.tier, select: e.id, label: e.id, detail: `${e.tier.toUpperCase()} function` });
    }
    for (const s of skills) if (s.id.includes(t)) out.push({ section: "skills", select: s.id, label: `/${s.id}`, detail: "skill" });
    return out.slice(0, 12);
  }, [q, entries, skills]);
  useEffect(() => { setAt(0); }, [q]);
  const go = (h: Hit) => { settings.open(h.section, h.select); setQ(""); };

  if (!settings.isOpen) return null;
  const sec = settings.section;
  return (
    <div className="settings" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} ref={root}
      onKeyDown={(e) => {
        // Esc goes back to the workspace, unless a field or an editor is using it.
        if (e.key !== "Escape" || e.defaultPrevented) return;
        const el = e.target as HTMLElement;
        if (el.closest("textarea, select, [contenteditable=true]") || (el.tagName === "INPUT" && (el as HTMLInputElement).value)) return;
        e.preventDefault();
        settings.close();
      }}>
      <header className="settings-head">
        <button type="button" className="btn small" onClick={settings.close}><ChevronLeft size={14} aria-hidden /> Workspace <kbd>Esc</kbd></button>
        <Gear size={16} aria-hidden />
        <strong>Settings</strong>
        <span className="ws-spacer" />
        <div className="settings-search">
          <label><Search size={13} aria-hidden /><input value={q} placeholder="Search functions, skills, sections" aria-label="Search settings"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setAt((x) => Math.min(hits.length - 1, x + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setAt((x) => Math.max(0, x - 1)); }
              else if (e.key === "Enter" && hits[at]) { e.preventDefault(); go(hits[at]); }
              else if (e.key === "Escape" && q) { e.preventDefault(); setQ(""); }
            }} /></label>
          {hits.length > 0 && (
            <ul className="settings-hits" role="listbox">
              {hits.map((h, i) => (
                <li key={`${h.section}:${h.label}`} role="option" aria-selected={i === at} className={i === at ? "on" : ""} onMouseDown={(e) => { e.preventDefault(); go(h); }} onMouseEnter={() => setAt(i)}>
                  <code>{h.label}</code><span className="pf-help">{h.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </header>
      <div className="settings-body">
        <nav className="settings-nav" aria-label="Settings sections">
          {NAV.map(([group, xs]) => (
            <div key={group}>
              <div className="settings-group">{group}</div>
              {xs.map(([s, label]) => (
                <button key={s} type="button" className={s === sec ? "on" : ""} aria-current={s === sec ? "page" : undefined} onClick={() => settings.open(s)}>{label}</button>
              ))}
            </div>
          ))}
        </nav>
        <div className="settings-main studio">
          {sec === "risc" && <CodeTab key="risc" tier="risc" entries={entries} refresh={refresh} select={settings.select} />}
          {sec === "cisc" && <CodeTab key="cisc" tier="cisc" entries={entries} refresh={refresh} select={settings.select} />}
          {sec === "skills" && <SkillsTab entries={entries} select={settings.select} />}
          {sec === "model" && <ModelSection />}
          {sec === "permissions" && <PermissionsTab onChange={refresh} />}
          {sec === "calls" && <CallsTab />}
        </div>
      </div>
    </div>
  );
}

function ModelSection() {
  const [m, setM] = useState<{ model: string | null; ready: boolean } | null>(null);
  useEffect(() => { getAgent().then(setM, () => setM(null)); }, []);
  return (
    <section className="settings-page">
      <h2>AI model</h2>
      <p className="pf-help">The model plans with your functions. It sees table names, column names and types, row counts and the shapes of results, never a value.</p>
      <dl className="src-facts">
        <div><dt>Model</dt><dd>{m ? m.model ?? "none" : "…"}</dd></div>
        <div><dt>Ready</dt><dd>{m ? (m.ready ? "yes" : "no") : "…"}</dd></div>
      </dl>
      <p className="pf-help">It is set in the project's <code>.env</code> file: <code>DJARI_MODEL_KEY=…</code> (the provider's key), <code>DJARI_MODEL_URL=…</code> (its address) and <code>DJARI_MODEL=…</code> (the model name). Restart the app after a change.</p>
    </section>
  );
}
