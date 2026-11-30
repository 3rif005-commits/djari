// D4.1 · The function registry: built-in RISC (read-only), built-in CISC, and
// the RISC and CISC functions added in the studio (both run in the sandbox). Every function has numbered versions; a draft
// becomes a new validated version only when its tests pass (D4.12), the old
// versions stay and can be restored, and only a validated version is offered
// to the AI or run by a call.
//
// Studio functions live in <workspace>/.djari/functions/<id>.json.
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../workspace";
import { readHeader } from "../../shared/ciscCode";
import { CISC_BUILTIN } from "./cisc";
import { FunctionError } from "./results";
import { RISC } from "./risc";
import type { FunctionManifest, TestCase } from "./types";

export interface VersionInfo { version: number; status: "draft" | "validated"; at: string }
export interface Entry {
  id: string;
  tier: "risc" | "cisc";
  builtIn: boolean;
  /** The validated version in use. */
  active: FunctionManifest | null;
  draft: FunctionManifest | null;
  versions: VersionInfo[];
}

interface Stored { id: string; tier?: "risc" | "cisc"; active: number; versions: (FunctionManifest & { at: string })[] }

export interface DraftInput { code: string; tests: TestCase[]; /** For a new function; an existing one keeps its tier. */ tier?: "risc" | "cisc" }

/** What a RISC function added in the studio must meet to be used (also checked when its tests run). */
export const RISC_TEST_MS = 1000;

export const isFnId = (s: unknown): s is string => typeof s === "string" && /^[a-z][a-z0-9_]{1,40}$/.test(s);

export class Registry {
  private stored = new Map<string, Stored>();

  constructor(private readonly dir: string) {}

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const f of await readdir(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const s = JSON.parse(await readFile(join(this.dir, f), "utf8")) as Stored;
        // Versions saved when a CISC was a chain of steps have no code: they are dropped.
        s.versions = s.versions.filter((v) => typeof v.code === "string");
        if (s.active && !s.versions.some((v) => v.version === s.active)) s.active = 0;
        if (isFnId(s.id)) this.stored.set(s.id, s);
      } catch { /* a broken file is skipped; it stays on disk for the user to fix */ }
    }
  }

  private async persist(s: Stored) {
    this.stored.set(s.id, s);
    await writeAtomic(join(this.dir, `${s.id}.json`), JSON.stringify(s, null, 2));
  }

  private builtInCisc(id: string) { return CISC_BUILTIN.find((m) => m.id === id); }

  entry(id: string): Entry | undefined {
    const risc = RISC.find((r) => r.manifest.id === id);
    if (risc) return { id, tier: "risc", builtIn: true, active: risc.manifest, draft: null, versions: [{ version: 1, status: "validated", at: "built in" }] };
    const base = this.builtInCisc(id);
    const s = this.stored.get(id);
    if (!base && !s) return undefined;
    const versions: (FunctionManifest & { at: string })[] = [...(base ? [{ ...base, at: "built in" }] : []), ...(s?.versions ?? [])];
    // 0 means "none chosen": the built-in version, if there is one.
    const activeV = s?.active || base?.version;
    const active = versions.find((v) => v.version === activeV && v.status === "validated") ?? null;
    const draft = versions.find((v) => v.status === "draft") ?? null;
    return {
      id, tier: s?.tier ?? "cisc", builtIn: !!base, active, draft,
      versions: versions.map((v) => ({ version: v.version, status: v.status, at: v.at })),
    };
  }

  list(): Entry[] {
    const ids = [...RISC.map((r) => r.manifest.id), ...CISC_BUILTIN.map((m) => m.id), ...this.stored.keys()];
    // A function left with no version at all (its old versions were dropped) isn't listed.
    return [...new Set(ids)].map((id) => this.entry(id)).filter((e): e is Entry => !!e && (!!e.active || !!e.draft));
  }

  /** The version a call runs: the active validated one. */
  active(id: string): FunctionManifest | undefined { return this.entry(id)?.active ?? undefined; }

  /** Save the studio's code as the draft (a new draft version, or the current draft updated). */
  async saveDraft(id: string, input: DraftInput): Promise<FunctionManifest> {
    if (!isFnId(id)) throw new FunctionError("A function name is lowercase letters, digits and _, starting with a letter.");
    if (RISC.some((r) => r.manifest.id === id)) throw new FunctionError(`${id} is a built-in RISC function; give the function another name.`);
    if (typeof input.code !== "string") throw new FunctionError("The draft needs its code.");
    const { header, problems } = readHeader(input.code);
    if (!header) throw new FunctionError(problems.map((p) => `Line ${p.line}: ${p.message}`).join(" "));
    if (header.id !== id) throw new FunctionError(`The code's function is called ${header.id}, not ${id}.`);
    try { new Function(input.code); } catch (e) { throw new FunctionError(`The code doesn't read: ${(e as Error).message}`); }
    const e = this.entry(id);
    const tier = e?.tier ?? (input.tier === "risc" ? "risc" : "cisc");
    if (e && input.tier && input.tier !== e.tier) throw new FunctionError(`${id} is already a ${e.tier.toUpperCase()} function; give this one another name.`);
    if (tier === "risc" && header.effect === "write") throw new FunctionError("A RISC function added here reads or computes (@effect read or compute); writing stays with the built-in functions.");
    const s: Stored = this.stored.get(id) ?? { id, tier, active: e?.active?.version ?? 0, versions: [] };
    const top = Math.max(0, ...(e?.versions ?? []).map((v) => v.version));
    const draftVersion = e?.draft?.version ?? top + 1;
    const manifest: FunctionManifest & { at: string } = {
      ...header, tier, builtIn: false, version: draftVersion, status: "draft", code: input.code, tests: input.tests ?? [], at: new Date().toISOString(),
    };
    s.versions = [...s.versions.filter((v) => v.version !== draftVersion), manifest];
    await this.persist(s);
    return manifest;
  }

  /** Make the draft a validated version. `passed` is the result of running its tests. */
  async validate(id: string, passed: boolean, why = "Validate is possible only when every test passes."): Promise<FunctionManifest> {
    const s = this.stored.get(id);
    const d = s?.versions.find((v) => v.status === "draft");
    if (!s || !d) throw new FunctionError("There is no draft to validate.");
    if (!d.tests.length) throw new FunctionError("Add at least one test before validating.");
    if (!passed) throw new FunctionError(why);
    d.status = "validated";
    d.at = new Date().toISOString();
    s.active = d.version;
    await this.persist(s);
    return d;
  }

  /** Use an older validated version again. */
  async restore(id: string, version: number): Promise<void> {
    const e = this.entry(id);
    if (!e || (e.builtIn && e.tier === "risc")) throw new FunctionError("A built-in RISC function has one version.");
    if (!e.versions.some((v) => v.version === version && v.status === "validated")) throw new FunctionError("Only a validated version can be restored.");
    const s = this.stored.get(id) ?? { id, active: version, versions: [] };
    s.active = version;
    await this.persist(s);
  }

  async dropDraft(id: string): Promise<void> {
    const s = this.stored.get(id);
    if (!s) return;
    s.versions = s.versions.filter((v) => v.status !== "draft");
    await this.persist(s);
  }

  /** The draft, or the active version, as a manifest to run. */
  manifest(id: string, which: "active" | "draft"): FunctionManifest | undefined {
    const e = this.entry(id);
    return which === "draft" ? e?.draft ?? undefined : e?.active ?? undefined;
  }
}
