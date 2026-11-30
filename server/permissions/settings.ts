// D4.7 · The three settings files, as in Claude Code:
//   ~/.djari/settings.json               the user, every workspace   (DJARI_HOME moves ~/.djari)
//   <workspace>/.djari/settings.json     everyone who opens this workspace
//   <workspace>/.djari/settings.local.json   the user, this workspace only
// allow/ask/deny lists from all three are combined; a single value
// (defaultMode) comes from the most specific file (local > shared > user), and
// bypassPermissions or auto as a default count only from the user file. Edits
// apply live: each read checks the files' modification times.
import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeAtomic } from "../workspace";
import { MODES, type Mode, type Rules } from "./decide";
import { parseRule, type List, type Scope, type SourcedRule } from "./rules";

export interface SettingsFile { permissions?: { allow?: string[]; ask?: string[]; deny?: string[]; defaultMode?: string } & Record<string, unknown> }

export interface Merged extends Rules {
  defaultMode: Mode;
  modeFrom: Scope | "built-in";
  files: Record<Scope, string>;
  problems: string[];
}

export const djariHome = () => process.env.DJARI_HOME || join(homedir(), ".djari");

export class Settings {
  readonly files: Record<Scope, string>;
  private cache = new Map<Scope, { mtime: number; data: SettingsFile; problem?: string }>();

  constructor(root: string) {
    this.files = { user: join(djariHome(), "settings.json"), shared: join(root, ".djari", "settings.json"), local: join(root, ".djari", "settings.local.json") };
  }

  private async read(scope: Scope): Promise<{ data: SettingsFile; problem?: string }> {
    const path = this.files[scope];
    let mtime = -1;
    try { mtime = (await stat(path)).mtimeMs; } catch { /* no file */ }
    const hit = this.cache.get(scope);
    if (hit && hit.mtime === mtime) return hit;
    let entry: { mtime: number; data: SettingsFile; problem?: string } = { mtime, data: {} };
    if (mtime >= 0) {
      try {
        const v = JSON.parse(await readFile(path, "utf8"));
        entry = { mtime, data: v && typeof v === "object" ? v : {} };
      } catch {
        // A file that doesn't parse: keep the last good version, and say so.
        entry = { mtime, data: hit?.data ?? {}, problem: `${path} isn't valid JSON; its last good version is used.` };
      }
    }
    this.cache.set(scope, entry);
    return entry;
  }

  async merged(): Promise<Merged> {
    const out: Merged = { allow: [], ask: [], deny: [], defaultMode: "default", modeFrom: "built-in", files: this.files, problems: [] };
    for (const scope of ["user", "shared", "local"] as Scope[]) {
      const { data, problem } = await this.read(scope);
      if (problem) out.problems.push(problem);
      const p = data.permissions ?? {};
      for (const list of ["allow", "ask", "deny"] as List[]) {
        for (const raw of Array.isArray(p[list]) ? p[list]! : []) {
          const rule = typeof raw === "string" ? parseRule(raw) : null;
          if (!rule) { out.problems.push(`${this.files[scope]}: "${String(raw)}" isn't a rule.`); continue; }
          if (!out[list].some((r) => r.rule.raw === rule.raw && r.source === scope)) out[list].push({ rule, source: scope, list });
        }
      }
      const m = p.defaultMode;
      if (typeof m === "string") {
        if (!MODES.includes(m as Mode)) out.problems.push(`${this.files[scope]}: defaultMode "${m}" isn't a mode.`);
        else if ((m === "bypassPermissions" || m === "auto") && scope !== "user") out.problems.push(`${this.files[scope]}: ${m} as defaultMode counts only from ~/.djari/settings.json.`);
        else { out.defaultMode = m as Mode; out.modeFrom = scope; }
      }
    }
    return out;
  }

  private async edit(scope: Scope, change: (p: NonNullable<SettingsFile["permissions"]>) => void): Promise<void> {
    const { data, problem } = await this.read(scope);
    if (problem) throw new Error(problem);
    const next: SettingsFile = JSON.parse(JSON.stringify(data));
    next.permissions ??= {};
    change(next.permissions);
    await mkdir(dirname(this.files[scope]), { recursive: true });
    await writeAtomic(this.files[scope], JSON.stringify(next, null, 2) + "\n");
  }

  /** The file as written, for the permissions screen. */
  async readText(scope: Scope): Promise<{ path: string; exists: boolean; text: string }> {
    try { return { path: this.files[scope], exists: true, text: await readFile(this.files[scope], "utf8") }; }
    catch { return { path: this.files[scope], exists: false, text: "" }; }
  }

  /**
   * Replace a whole file with text written by hand. Refused, with the reasons, if it isn't
   * JSON or holds something that isn't a rule or a mode; nothing is written then.
   */
  async writeText(scope: Scope, text: string): Promise<void> {
    let v: unknown;
    try { v = text.trim() ? JSON.parse(text) : {}; } catch (e) { throw new Error(`It isn't valid JSON: ${(e as Error).message}`); }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("The file holds one JSON object: { \"permissions\": { … } }.");
    const p = (v as SettingsFile).permissions;
    const problems: string[] = [];
    if (p !== undefined) {
      if (!p || typeof p !== "object" || Array.isArray(p)) problems.push("permissions is an object.");
      else {
        for (const list of ["allow", "ask", "deny"] as List[]) {
          const l = p[list];
          if (l === undefined) continue;
          if (!Array.isArray(l)) { problems.push(`${list} is a list of rules.`); continue; }
          for (const r of l) if (typeof r !== "string" || !parseRule(r)) problems.push(`${list}: "${String(r)}" isn't a rule.`);
        }
        if (p.defaultMode !== undefined && !MODES.includes(p.defaultMode as Mode)) problems.push(`defaultMode "${String(p.defaultMode)}" isn't a mode (${MODES.join(", ")}).`);
      }
    }
    if (problems.length) throw new Error(problems.join(" "));
    await mkdir(dirname(this.files[scope]), { recursive: true });
    await writeAtomic(this.files[scope], text.endsWith("\n") ? text : text + "\n");
  }

  async addRule(list: List, raw: string, scope: Scope = "local"): Promise<void> {
    const rule = parseRule(raw);
    if (!rule) throw new Error(`"${raw}" isn't a rule.`);
    await this.edit(scope, (p) => { const l = (p[list] ??= []); if (!l.includes(rule.raw)) l.push(rule.raw); });
  }

  async removeRule(list: List, raw: string, scope: Scope): Promise<void> {
    await this.edit(scope, (p) => { p[list] = (p[list] ?? []).filter((r) => r !== raw); });
  }

  async setDefaultMode(mode: Mode, scope: Scope): Promise<void> {
    await this.edit(scope, (p) => { p.defaultMode = mode; });
  }
}

export type { SourcedRule };
