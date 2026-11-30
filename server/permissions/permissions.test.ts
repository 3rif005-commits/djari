// @vitest-environment node
// D4.7b · The rule matcher, against every example in Claude Code's permission
// docs (code.claude.com/docs/en/permissions, read 2026-11-19), rewritten for
// functions: Bash command text → a string parameter; Read/Edit paths → `file:`;
// tool-name globs → function-name globs; compound commands → pipelines.
// D4.7c · modes, protected actions, Shift+Tab. D4.7 · settings files.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decide, decidePipeline, disclosureLevel, nextMode, rulesToSave, type FnFacts, type Mode, type Rules } from "./decide";
import { deniedOutright, firstMatch, parseRule, pathMatches, valueMatches, type Call, type Env, type List, type Scope, type SourcedRule } from "./rules";
import { Settings } from "./settings";

const env: Env = { root: "/home/u/work", home: "/home/u", djariHome: "/home/u/.djari" };
const R = (list: List, raws: string[], source: Scope = "local"): SourcedRule[] => raws.map((raw) => ({ rule: parseRule(raw)!, source, list }));
const rules = (r: Partial<Record<List, string[]>>): Rules => ({ allow: R("allow", r.allow ?? []), ask: R("ask", r.ask ?? []), deny: R("deny", r.deny ?? []) });
const call = (fn: string, params: Record<string, string> = {}, paths: string[] = []): Call => ({ fn, params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, [v]])), paths });
const fn = (id: string, effect: FnFacts["effect"], extra: Partial<FnFacts> = {}): FnFacts => ({ id, effect, protected: [], ...extra });
const matches = (list: List, raw: string, c: Call) => !!firstMatch(R(list, [raw]), c, env);

describe("rule syntax", () => {
  it("Tool alone and Tool(*) match every use", () => {
    expect(matches("allow", "aggregate", call("aggregate", { fn: "sum" }))).toBe(true);
    expect(matches("allow", "aggregate(*)", call("aggregate", { fn: "sum" }))).toBe(true);
    expect(matches("allow", "aggregate", call("filter"))).toBe(false);
  });
  it("a parameter rule matches that parameter's value, like Agent(model:opus)", () => {
    expect(matches("allow", "filter(table:sales)", call("filter", { table: "sales" }))).toBe(true);
    expect(matches("allow", "filter(table:sales)", call("filter", { table: "costs" }))).toBe(false);
  });
  it("a rule on a parameter the call leaves unset doesn't match it, like Agent(model:*)", () => {
    expect(matches("deny", "filter(table:*)", call("filter", {}))).toBe(false);
  });
  it("several keys must all match", () => {
    expect(matches("allow", "Disclose(file:sales.csv, level:1)", { fn: "Disclose", params: { level: ["1"] }, paths: ["files/sales.csv"] })).toBe(true);
    expect(matches("allow", "Disclose(file:sales.csv, level:1)", { fn: "Disclose", params: { level: ["2"] }, paths: ["files/sales.csv"] })).toBe(false);
  });
  it("refuses text that isn't a rule", () => {
    for (const bad of ["", "filter(", "filter(table)", "fil ter"]) expect(parseRule(bad)).toBeNull();
  });
});

describe("wildcards: the docs' Bash table, on a string parameter", () => {
  // rule | matches | doesn't match  (Bash(…) → save_table(name:…))
  const rows: [string, string[], string[]][] = [
    ["npm run build", ["npm run build"], ["npm run build --watch"]],
    ["npm run *", ["npm run build", "npm run test --watch", "npm run"], ["npm install"]],
    ["git log * main", ["git log --oneline main", "git log -5 main", "git log --output=<file> main"], ["git log main", "git push origin main"]],
    ["git * main", ["git merge main", "git push origin main", "git -c core.fsmonitor=<script> diff main"], ["git log"]],
    ["* --version", ["node --version", "bash -c 'echo hi' --version"], ["node -v"]],
    ["ls *", ["ls -la", "ls"], ["lsof"]],
    ["ls*", ["ls -la", "lsof"], []],
    ["* --help *", ["npm --help x"], ["npm --help"]],
    ["ls:*", ["ls -la", "ls"], ["lsof"]],
    ["git:* push", [], ["git push", "git x push"]],
  ];
  it.each(rows)("save_table(name:%s)", (pattern, yes, no) => {
    for (const v of yes) expect(valueMatches(pattern, v), `${pattern} ~ ${v}`).toBe(true);
    for (const v of no) expect(valueMatches(pattern, v), `${pattern} !~ ${v}`).toBe(false);
  });
});

describe("evaluation order: deny, then ask, then allow; specificity doesn't change it", () => {
  const f = fn("save_table", "write");
  it("a broad deny blocks a call that a narrower allow also matches (Bash(aws *) vs Bash(aws s3 ls))", () => {
    const r = rules({ deny: ["save_table(name:aws *)"], allow: ["save_table(name:aws s3 ls)"] });
    expect(decide(f, call("save_table", { name: "aws s3 ls" }), r, "default", env)).toMatchObject({ decision: "deny" });
  });
  it("deny save_table blocks save_table(name:x) even with allow save_table(name:x)", () => {
    const r = rules({ deny: ["save_table"], allow: ["save_table(name:x)"] });
    expect(decide(f, call("save_table", { name: "x" }), r, "default", env).decision).toBe("deny");
  });
  it("a matching ask prompts even when a more specific allow matches", () => {
    const r = rules({ ask: ["save_table"], allow: ["save_table(name:x)"] });
    expect(decide(f, call("save_table", { name: "x" }), r, "default", env).decision).toBe("ask");
  });
  it("across files: a user deny blocks a workspace allow, and the other way round", () => {
    expect(decide(f, call("save_table"), { allow: R("allow", ["save_table"], "shared"), ask: [], deny: R("deny", ["save_table"], "user") }, "default", env).decision).toBe("deny");
    expect(decide(f, call("save_table"), { allow: R("allow", ["save_table"], "user"), ask: [], deny: R("deny", ["save_table"], "shared") }, "default", env).decision).toBe("deny");
  });
  it("a bare deny takes the function away from the AI; a scoped one doesn't", () => {
    expect(deniedOutright("save_table", R("deny", ["save_table"]))).toBe(true);
    expect(deniedOutright("save_table", R("deny", ["save_table(*)"]))).toBe(true);
    expect(deniedOutright("save_table", R("deny", ["save_table(name:x)"]))).toBe(false);
  });
});

describe("function-name globs, like tool-name globs", () => {
  it("a deny `*` denies every function; an unanchored allow glob approves nothing", () => {
    expect(matches("deny", "*", call("filter"))).toBe(true);
    expect(matches("allow", "*", call("filter"))).toBe(false);
    expect(matches("allow", "*_table", call("save_table"))).toBe(false);
  });
  it("an anchored glob matches by prefix (mcp__github__get_*)", () => {
    expect(matches("allow", "save_*", call("save_table"))).toBe(true);
    expect(matches("allow", "save_*", call("sort"))).toBe(false);
  });
});

describe("paths: the docs' Read/Edit examples, on file:", () => {
  const P = (pattern: string, path: string, list: List = "deny", source: Scope = "local") => pathMatches(pattern, path, list, env, source).file;
  it("/ anchors at the workspace (Edit(/docs/**))", () => {
    expect(P("/docs/**", "docs/a.md")).toBe(true);
    expect(P("/docs/**", ".claude/docs/a.md")).toBe(false);
  });
  it("~/ is home, // the filesystem root", () => {
    expect(P("~/work/files/x.csv", "files/x.csv")).toBe(true);
    expect(P("//home/u/work/files/x.csv", "files/x.csv")).toBe(true);
    expect(P("//tmp/scratch.txt", "files/x.csv")).toBe(false);
  });
  it("in the user file, /x is anchored at ~/.djari, not the workspace", () => {
    expect(P("/files/**", "files/x.csv", "deny", "user")).toBe(false);
  });
  it("a bare name matches at any depth: Read(.env) = Read(**/.env)", () => {
    for (const p of [".env", "**/.env"]) {
      expect(P(p, ".env")).toBe(true);
      expect(P(p, "files/a/.env")).toBe(true);
    }
    expect(P("//**/.env", "files/a/.env")).toBe(true);
  });
  it("the shape table: src/app.ts and vendor/pkg/src/lib.js", () => {
    const both = (pattern: string, list: List) => [P(pattern, "src/app.ts", list), P(pattern, "vendor/pkg/src/lib.js", list)];
    expect(both("src/**", "allow")).toEqual([true, false]);
    expect(both("src/**", "deny")).toEqual([true, true]);
    expect(both("src/**", "ask")).toEqual([true, true]);
    expect(both("/src/**", "allow")).toEqual([true, false]);
    expect(both("/src/**", "deny")).toEqual([true, false]);
    expect(both("**/src/**", "allow")).toEqual([true, true]);
    expect(both("**/src/**", "deny")).toEqual([true, true]);
  });
  it("a folder name with spaces and brackets matches as spelled", () => {
    expect(P("./Finance (2024)/**", "Finance (2024)/q1.csv")).toBe(true);
  });
  it("* stays in one folder, ** crosses folders", () => {
    expect(P("files/*.csv", "files/a.csv")).toBe(true);
    expect(P("files/*.csv", "files/hr/a.csv", "allow")).toBe(false);
    expect(P("files/**/*.csv", "files/hr/a.csv", "allow")).toBe(true);
  });
});

describe("! exceptions, gitignore-style", () => {
  const blocked = (raws: string[], path: string) => !!firstMatch(R("deny", raws), call("read_columns", {}, [path]), env);
  it("Read(*.env) then Read(!sample.env) blocks every .env except sample.env", () => {
    const r = ["read_columns(file:*.env)", "read_columns(file:!sample.env)"];
    expect(blocked(r, "files/prod.env")).toBe(true);
    expect(blocked(r, "files/sample.env")).toBe(false);
  });
  it("a ! rule listed first carves nothing out", () => {
    expect(blocked(["read_columns(file:!sample.env)", "read_columns(file:*.env)"], "files/sample.env")).toBe(true);
  });
  it("secrets/** then !secrets/public/** still blocks secrets/public (its folder is excluded)", () => {
    expect(blocked(["read_columns(file:secrets/**)", "read_columns(file:!secrets/public/**)"], "secrets/public/a.csv")).toBe(true);
  });
  it("~/notes/** then !~/notes/public/** carves nothing out", () => {
    expect(blocked(["read_columns(file:~/work/notes/**)", "read_columns(file:!~/work/notes/public/**)"], "notes/public/a.md")).toBe(true);
  });
});

describe("results keep their files: a deny on a file covers results made from it", () => {
  it("deny: any source file; allow: every source file", () => {
    const c = call("read_columns", {}, ["files/hr/pay.csv", "files/sales.csv"]);
    expect(matches("deny", "read_columns(file:files/hr/**)", c)).toBe(true);
    expect(matches("allow", "read_columns(file:files/sales.csv)", c)).toBe(false);
    expect(matches("allow", "read_columns(file:files/**)", c)).toBe(true);
  });
});

describe("when no rule matches: reads run, everything else asks", () => {
  const none = rules({});
  it.each([["read", "allow"], ["compute", "ask"], ["write", "ask"]] as const)("%s → %s", (effect, expected) => {
    expect(decide(fn("x", effect), call("x"), none, "default", env).decision).toBe(expected);
  });
});

describe("modes (P3, docs' permission-modes)", () => {
  const r = rules({ allow: ["sort"], ask: ["save_table(name:final *)"], deny: ["join"] });
  const cases: [Mode, FnFacts, Call, string][] = [
    ["default", fn("read_columns", "read"), call("read_columns"), "allow"],
    ["default", fn("sort", "compute"), call("sort"), "allow"],
    ["default", fn("filter", "compute"), call("filter"), "ask"],
    ["acceptEdits", fn("insert_result_into_note", "write", { notesOnly: true }), call("insert_result_into_note"), "allow"],
    ["acceptEdits", fn("save_table", "write"), call("save_table", { name: "x" }), "ask"],
    ["acceptEdits", fn("save_table", "write"), call("save_table", { name: "final q3" }), "ask"],
    ["plan", fn("read_columns", "read"), call("read_columns"), "allow"],
    ["plan", fn("sort", "compute"), call("sort"), "plan"],
    ["plan", fn("filter", "compute"), call("filter"), "plan"],
    ["dontAsk", fn("filter", "compute"), call("filter"), "deny"],
    ["dontAsk", fn("sort", "compute"), call("sort"), "allow"],
    ["dontAsk", fn("read_columns", "read"), call("read_columns"), "allow"],
    ["dontAsk", fn("save_table", "write"), call("save_table", { name: "final q3" }), "deny"],
    ["bypassPermissions", fn("filter", "compute"), call("filter"), "allow"],
    ["bypassPermissions", fn("save_table", "write"), call("save_table", { name: "final q3" }), "ask"],
    ["bypassPermissions", fn("join", "compute"), call("join"), "deny"],
    ["default", fn("join", "compute"), call("join"), "deny"],
  ];
  it.each(cases)("%s: %o", (mode, f, c, expected) => {
    expect(decide(f, c, r, mode, env).decision).toBe(expected);
  });
  it("protected actions ask in every mode, an allow rule can't pre-approve them, dontAsk denies them", () => {
    const p = fn("save_table", "write", { protected: ["replace the saved table q3"] });
    const allowAll = rules({ allow: ["save_table"] });
    for (const m of ["default", "acceptEdits", "plan", "bypassPermissions"] as Mode[]) expect(decide(p, call("save_table"), allowAll, m, env).decision).toBe("ask");
    expect(decide(p, call("save_table"), allowAll, "dontAsk", env).decision).toBe("deny");
    expect(decide(p, call("save_table"), rules({ deny: ["save_table"] }), "default", env).decision).toBe("deny");
  });
  it("Shift+Tab: default → acceptEdits → plan → default; auto joins when on; dontAsk and bypass are never in the cycle", () => {
    expect(nextMode("default")).toBe("acceptEdits");
    expect(nextMode("acceptEdits")).toBe("plan");
    expect(nextMode("plan")).toBe("default");
    expect(nextMode("plan", true)).toBe("auto");
    expect(nextMode("auto", true)).toBe("default");
    expect(nextMode("bypassPermissions")).toBe("default");
    expect(nextMode("dontAsk")).toBe("default");
  });
});

describe("pipelines, like compound commands", () => {
  const steps = (...ids: [string, FnFacts["effect"]][]) => ids.map(([id, effect]) => ({ fn: fn(id, effect), call: call(id, { table: "sales" }) }));
  it("runs without a prompt only when every step is allowed (Bash(safe-cmd *) doesn't cover safe-cmd && other-cmd)", () => {
    expect(decidePipeline(steps(["read_columns", "read"], ["sort", "compute"]), rules({ allow: ["sort"] }), "default", env).decision).toBe("allow");
    const p = decidePipeline(steps(["read_columns", "read"], ["sort", "compute"], ["limit", "compute"]), rules({ allow: ["sort"] }), "default", env);
    expect(p).toMatchObject({ decision: "ask", needApproval: [2] });
  });
  it("a deny or ask on any step applies to the whole", () => {
    expect(decidePipeline(steps(["sort", "compute"], ["join", "compute"]), rules({ allow: ["sort", "join"], deny: ["join"] }), "default", env).decision).toBe("deny");
    expect(decidePipeline(steps(["sort", "compute"], ["limit", "compute"]), rules({ allow: ["sort", "limit"], ask: ["limit"] }), "default", env)).toMatchObject({ decision: "ask", needApproval: [1] });
  });
  it("'don't ask again' saves one rule per step that asked, at most 5", () => {
    const s = ["a", "b", "c", "d", "e", "f"].map((id) => ({ fn: fn(id, "compute"), call: call(id), raw: { table: "sales.csv" } }));
    expect(rulesToSave(s)).toEqual(["a(table:sales.csv)", "b(table:sales.csv)", "c(table:sales.csv)", "d(table:sales.csv)", "e(table:sales.csv)"]);
  });
});

describe("disclosure levels (P1), stored as rules", () => {
  it("0 by default; the highest Disclose rule; a deny pins 0", () => {
    expect(disclosureLevel("files/sales.csv", rules({}), env)).toBe(0);
    expect(disclosureLevel("files/sales.csv", rules({ allow: ["Disclose(file:sales.csv, level:1)", "Disclose(file:*.csv, level:2)"] }), env)).toBe(2);
    expect(disclosureLevel("files/sales.csv", rules({ allow: ["Disclose(file:sales.csv, level:9)"] }), env)).toBe(2);
    expect(disclosureLevel("files/sales.csv", rules({ allow: ["Disclose(file:sales.csv, level:2)"], deny: ["Disclose(file:sales.csv)"] }), env)).toBe(0);
  });
});

describe("settings files (D4.7)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "djari-set-"));
    process.env.DJARI_HOME = join(root, "home");
    await mkdir(join(root, ".djari"), { recursive: true });
    await mkdir(join(root, "home"), { recursive: true });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const put = (file: string, v: object | string) => writeFile(join(root, file), typeof v === "string" ? v : JSON.stringify(v));

  it("combines the lists of the three files, each rule tagged with its file", async () => {
    await put("home/settings.json", { permissions: { allow: ["read_columns"], deny: ["join"] } });
    await put(".djari/settings.json", { permissions: { allow: ["sort"] } });
    await put(".djari/settings.local.json", { permissions: { ask: ["save_table"] } });
    const m = await new Settings(root).merged();
    expect(m.allow.map((r) => [r.rule.raw, r.source])).toEqual([["read_columns", "user"], ["sort", "shared"]]);
    expect(m.ask.map((r) => r.rule.raw)).toEqual(["save_table"]);
    expect(m.deny.map((r) => r.rule.raw)).toEqual(["join"]);
  });
  it("defaultMode: local > shared > user; bypass and auto only from the user file", async () => {
    await put("home/settings.json", { permissions: { defaultMode: "plan" } });
    await put(".djari/settings.json", { permissions: { defaultMode: "acceptEdits" } });
    const s = new Settings(root);
    expect((await s.merged()).defaultMode).toBe("acceptEdits");
    await put(".djari/settings.local.json", { permissions: { defaultMode: "bypassPermissions" } });
    const m = await s.merged();
    expect(m.defaultMode).toBe("acceptEdits");
    expect(m.problems[0]).toContain("counts only from ~/.djari/settings.json");
    await put("home/settings.json", { permissions: { defaultMode: "bypassPermissions" } });
    await put(".djari/settings.json", {});
    await put(".djari/settings.local.json", {});
    expect((await s.merged()).defaultMode).toBe("bypassPermissions");
  });
  it("edits apply from the next read; a broken file keeps its last good version", async () => {
    const s = new Settings(root);
    await put(".djari/settings.json", { permissions: { allow: ["sort"] } });
    expect((await s.merged()).allow).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    await put(".djari/settings.json", { permissions: { allow: ["sort", "limit"] } });
    expect((await s.merged()).allow).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 20));
    await put(".djari/settings.json", "{ broken");
    const m = await s.merged();
    expect(m.allow).toHaveLength(2);
    expect(m.problems[0]).toContain("isn't valid JSON");
  });
  it("adds and removes rules in the local file", async () => {
    const s = new Settings(root);
    await s.addRule("allow", "sort(table:sales)");
    await s.addRule("allow", "sort(table:sales)");
    expect((await s.merged()).allow.map((r) => [r.rule.raw, r.source])).toEqual([["sort(table:sales)", "local"]]);
    await s.removeRule("allow", "sort(table:sales)", "local");
    expect((await s.merged()).allow).toEqual([]);
    await expect(s.addRule("allow", "not a rule(")).rejects.toThrow();
  });
  it("a whole file written by hand is saved only if it reads; otherwise nothing changes", async () => {
    const s = new Settings(root);
    expect((await s.readText("shared")).exists).toBe(false);
    const text = '{\n  "permissions": { "allow": ["sort"], "defaultMode": "plan" }\n}\n';
    await s.writeText("shared", text);
    expect((await s.readText("shared")).text).toBe(text);
    expect((await s.merged()).defaultMode).toBe("plan");
    await expect(s.writeText("shared", "{ broken")).rejects.toThrow("isn't valid JSON");
    await expect(s.writeText("shared", '{"permissions":{"allow":["not a rule("]}}')).rejects.toThrow("isn't a rule");
    await expect(s.writeText("shared", '{"permissions":{"defaultMode":"fast"}}')).rejects.toThrow("isn't a mode");
    await expect(s.writeText("shared", "[1]")).rejects.toThrow("one JSON object");
    expect((await s.readText("shared")).text).toBe(text);
  });
});
