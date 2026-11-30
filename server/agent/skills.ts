// D5.9 / D5.10 · Skills: written in the studio's Skills tab, tested by asking the
// agent with the skill on, and used only once a version's tests pass (like
// functions). Kept in <workspace>/.djari/skills/<name>.json with every version.
//
// A skill's test is a request; it passes when the agent, following the skill, gets
// it done using only the skill's functions (and, if given, the last table has
// these rows / columns).
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readSkill, type SkillHeader } from "../../shared/skill";
import { writeAtomic } from "../workspace";
import { FunctionError } from "../functions/results";
import type { Functions, TestResult } from "../functions/service";
import type { TestCase } from "../functions/types";
import type { AgentRun } from "./agent";

export interface SkillVersion extends SkillHeader { version: number; status: "draft" | "validated"; text: string; tests: TestCase[]; at: string }
interface Stored { id: string; active: number; versions: SkillVersion[] }
export interface SkillEntry { id: string; active: SkillVersion | null; draft: SkillVersion | null; versions: { version: number; status: string; at: string }[] }

export class Skills {
  private stored = new Map<string, Stored>();
  constructor(private readonly dir: string, private readonly fns: Functions) {}

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try { const s = JSON.parse(await readFile(join(this.dir, f), "utf8")) as Stored; this.stored.set(s.id, s); } catch { /* left on disk */ }
    }
  }
  private async persist(s: Stored) { this.stored.set(s.id, s); await writeAtomic(join(this.dir, `${s.id}.json`), JSON.stringify(s, null, 2)); }

  entry(id: string): SkillEntry | undefined {
    const s = this.stored.get(id);
    if (!s) return undefined;
    return {
      id, active: s.versions.find((v) => v.version === s.active && v.status === "validated") ?? null, draft: s.versions.find((v) => v.status === "draft") ?? null,
      versions: s.versions.map((v) => ({ version: v.version, status: v.status, at: v.at })),
    };
  }
  list(): SkillEntry[] { return [...this.stored.keys()].sort().map((id) => this.entry(id)!); }
  /** The version in use. */
  active(id: string): SkillVersion | undefined { return this.entry(id)?.active ?? undefined; }

  async saveDraft(id: string, input: { text: string; tests: TestCase[] }): Promise<SkillVersion> {
    if (typeof input.text !== "string") throw new FunctionError("The skill needs its text.");
    const { skill, problems } = readSkill(input.text, (f) => !!this.fns.registry.active(f));
    if (!skill) throw new FunctionError(problems.map((p) => `Line ${p.line}: ${p.message}`).join(" "));
    if (skill.id !== id) throw new FunctionError(`The skill is called ${skill.id}, not ${id}.`);
    const tests = (input.tests ?? []).filter((t) => typeof t?.request === "string" && t.request.trim());
    const s: Stored = this.stored.get(id) ?? { id, active: 0, versions: [] };
    const draft = s.versions.find((v) => v.status === "draft");
    const version = draft?.version ?? Math.max(0, ...s.versions.map((v) => v.version)) + 1;
    const v: SkillVersion = { ...skill, version, status: "draft", text: input.text, tests, at: new Date().toISOString() };
    s.versions = [...s.versions.filter((x) => x.version !== version), v];
    await this.persist(s);
    return v;
  }

  async dropDraft(id: string) { const s = this.stored.get(id); if (s) { s.versions = s.versions.filter((v) => v.status !== "draft"); await this.persist(s); } }

  async restore(id: string, version: number) {
    const s = this.stored.get(id);
    if (!s?.versions.some((v) => v.version === version && v.status === "validated")) throw new FunctionError("Only a version whose tests passed can be used.");
    s.active = version;
    await this.persist(s);
  }

  /** Run a version's tests: each request goes to the agent with the skill on. */
  async tests(id: string, draft: boolean): Promise<TestResult[]> {
    const e = this.entry(id);
    const v = draft ? e?.draft : e?.active;
    if (!v) throw new FunctionError(draft ? `${id} has no draft.` : `There is no skill ${id}.`);
    const out: TestResult[] = [];
    for (const t of v.tests) {
      const run = await this.fns.agent(t.request, { skill: { id: v.id, instructions: v.instructions, functions: v.functions } });
      out.push({ name: t.name, ...judgeSkill(run, v, t), run });
    }
    return out;
  }

  /** Validate the draft: it becomes the version in use only if every test passes. */
  lastValidation: TestResult[] = [];
  async validate(id: string): Promise<{ skill: SkillVersion; tests: TestResult[] }> {
    this.lastValidation = [];
    const s = this.stored.get(id);
    const d = s?.versions.find((v) => v.status === "draft");
    if (!s || !d) throw new FunctionError("There is no draft to validate.");
    if (!d.tests.length) throw new FunctionError("Add at least one test before validating.");
    const tests = await this.tests(id, true);
    this.lastValidation = tests;
    if (!tests.every((t) => t.pass)) throw new FunctionError("Validate is possible only when every test passes.");
    d.status = "validated";
    d.at = new Date().toISOString();
    s.active = d.version;
    await this.persist(s);
    return { skill: d, tests };
  }
}

/** Did the agent, following the skill, get the request done with the skill's functions only? */
export function judgeSkill(run: AgentRun, s: SkillHeader, t: TestCase): { pass: boolean; message: string; ms: number } {
  const ms = run.ms;
  if (run.error) return { pass: false, message: run.error, ms };
  const outside = [...new Set(run.steps.map((x) => x.fn).filter((f) => !s.functions.includes(f)))];
  if (outside.length) return { pass: false, message: `It used ${outside.join(", ")}, which the skill doesn't list.`, ms };
  const ok = run.steps.filter((x) => x.status === "ok");
  if (!ok.length) return { pass: false, message: "No function ran.", ms };
  const last = [...ok].reverse().find((x) => x.shape?.columns.length);
  if (t.expect.rows !== undefined && last?.shape?.rows !== t.expect.rows) return { pass: false, message: `The last table has ${last?.shape?.rows ?? 0} rows, expected ${t.expect.rows}.`, ms };
  const names = last?.shape?.columns.map((c) => c.split(":")[0]) ?? [];
  if (t.expect.columns && names.join(", ") !== t.expect.columns.join(", ")) return { pass: false, message: `The last table has columns ${names.join(", ") || "(none)"}, expected ${t.expect.columns.join(", ")}.`, ms };
  return { pass: true, message: `Done with ${[...new Set(ok.map((x) => x.fn))].join(", ")}${last?.shape ? `: ${last.shape.rows} row${last.shape.rows === 1 ? "" : "s"}` : ""}.`, ms };
}
