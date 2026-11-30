// D4.7b · Permission rules: Claude Code's syntax and matching, for functions.
// (code.claude.com/docs/en/permissions, read 2026-11-19; Bash → a function's
// string parameters, Read/Edit paths → the `file:` key.)
//
//   aggregate                    every call of aggregate; `aggregate(*)` is the same
//   filter(table:sales)          calls whose `table` is sales (by name, file or stem)
//   save_table(name:report *)    `*` matches any text; "report *" also matches "report"
//                                (a trailing ` *` that is the only wildcard); "report*" matches "reports"
//   save_table(name:report:*)    the old `:*` suffix, same as "report *"
//   read_columns(file:files/hr/**)  gitignore patterns on the source file's path
//   save_*                       a function-name glob; an unanchored allow glob ("*") is skipped
//   Disclose(file:sales.csv, level:1)   several keys: all must match
//
// A rule with a key the call doesn't have doesn't match it (like `Agent(model:*)`).
// Paths: `/x` is anchored at the workspace, `//x` at the filesystem root, `~/x` at
// home, `./x` at the workspace; a bare name (`.env`, `*.csv`) matches at any depth;
// `dir/**` as an allow rule is anchored, as a deny or ask rule it matches `dir` at any
// depth. `!pattern` (written `file:!pattern`) carves an exception out of an earlier
// rule in the same list, but not out of a folder that rule excluded.

export type List = "allow" | "ask" | "deny";
export type Scope = "user" | "shared" | "local";

export interface Pair { key: string; pattern: string; negate: boolean }
export interface Rule { raw: string; fn: string; pairs: Pair[] }
export interface SourcedRule { rule: Rule; source: Scope; list: List }

export interface Call {
  fn: string;
  /** Each parameter's value as text, plus aliases (a table's file name and stem). */
  params: Record<string, string[]>;
  /** Workspace-relative paths of the files the call reads (for `file:` keys). */
  paths: string[];
}

export interface Env { root: string; home: string; djariHome: string }

export function parseRule(raw: string): Rule | null {
  const s = raw.trim();
  const m = /^([A-Za-z_*][A-Za-z0-9_*]*)(?:\((.*)\))?$/s.exec(s);
  if (!m) return null;
  const fn = m[1];
  const spec = m[2]?.trim();
  if (spec === undefined || spec === "" || spec === "*") return { raw: s, fn, pairs: [] };
  // Split on commas that start a new `key:` pair, so values may hold commas.
  const parts = spec.split(/,\s*(?=[A-Za-z_][A-Za-z0-9_]*:)/);
  const pairs: Pair[] = [];
  for (const p of parts) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/s.exec(p.trim());
    if (!kv) return null;
    let pattern = kv[2].trim();
    const negate = pattern.startsWith("!");
    if (negate) pattern = pattern.slice(1);
    pairs.push({ key: kv[1], pattern, negate });
  }
  return { raw: s, fn, pairs };
}

const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** Function-name globs. An allow glob that starts with `*` is skipped (it would approve everything). */
export function fnMatches(ruleFn: string, fn: string, list: List): boolean {
  if (!ruleFn.includes("*")) return ruleFn === fn;
  if (list === "allow" && ruleFn.startsWith("*")) return false;
  return new RegExp(`^${ruleFn.split("*").map(esc).join(".*")}$`).test(fn);
}

/** Value wildcards, as for Bash commands. */
export function valueMatches(pattern: string, value: string): boolean {
  let p = pattern;
  if (p.endsWith(":*")) p = p.slice(0, -2) + " *";
  const stars = (p.match(/\*/g) ?? []).length;
  if (stars === 0) return p === value;
  if (stars === 1 && p.endsWith(" *")) {
    const head = p.slice(0, -2);
    return value === head || value.startsWith(head + " ");
  }
  return new RegExp(`^${p.split("*").map(esc).join(".*")}$`, "s").test(value);
}

function globToRegex(g: string): string {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        const slash = g[i + 2] === "/";
        out += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += esc(c);
  }
  return out;
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * Does a path pattern match a file? `path` is workspace-relative ("files/hr/a.csv").
 * `file`: the file is matched, itself or through a folder; `dir`: a folder of it is matched.
 */
export function pathMatches(pattern: string, path: string, list: List, env: Env, source: Scope = "local"): { file: boolean; dir: boolean } {
  const abs = `${norm(env.root)}/${path}`;
  let target = path, pat = pattern, anchored = false;
  if (pat.startsWith("//")) { target = abs.replace(/^\/+/, ""); pat = pat.slice(2); anchored = true; }
  else if (pat.startsWith("~/")) {
    const home = norm(env.home);
    if (!abs.startsWith(home + "/")) return { file: false, dir: false };
    target = abs.slice(home.length + 1); pat = pat.slice(2); anchored = true;
  } else if (pat.startsWith("/")) {
    // `/x` is anchored at the settings source: the workspace for workspace files, ~/.djari for the user file.
    if (source === "user") {
      const dh = norm(env.djariHome);
      if (!abs.startsWith(dh + "/")) return { file: false, dir: false };
      target = abs.slice(dh.length + 1);
    }
    pat = pat.slice(1); anchored = true;
  } else if (pat.startsWith("./")) { pat = pat.slice(2); anchored = true; }
  else if (!pat.replace(/\/$/, "").includes("/")) anchored = false;       // bare name: any depth
  else anchored = list === "allow";                                        // dir/x: allow anchored, deny/ask any depth
  pat = norm(pat);
  const re = new RegExp(`^${anchored ? "" : "(?:.*/)?"}${globToRegex(pat)}$`);
  // A folder of the file matching excludes the file too, and (gitignore) nothing inside it can be carved back out.
  const parts = target.split("/");
  let dir = false;
  for (let i = parts.length - 1; i > 0 && !dir; i--) dir = re.test(parts.slice(0, i).join("/"));
  return { file: dir || re.test(target), dir };
}

/** Do a rule's non-path keys match the call? (Path keys are judged in firstMatch.) */
function valuesMatch(rule: Rule, call: Call): boolean {
  for (const p of rule.pairs) {
    if (p.key === "file") continue;
    const vals = call.params[p.key];
    if (!vals?.length) return false;
    if (!vals.some((v) => valueMatches(p.pattern, v))) return false;
  }
  return true;
}

/**
 * The rule of a list that decides for this call, or null. Path rules follow
 * gitignore: later `!` rules carve out of earlier ones, except inside a folder
 * an earlier rule excluded. A deny or ask matches if any file matches; an allow
 * needs every file to match.
 */
export function firstMatch(rules: SourcedRule[], call: Call, env: Env): SourcedRule | null {
  const mine = rules.filter((r) => fnMatches(r.rule.fn, call.fn, r.list) && valuesMatch(r.rule, call));
  for (const r of mine) {
    const fileKey = r.rule.pairs.find((p) => p.key === "file");
    if (!fileKey) return r;
    if (fileKey.negate) continue;
    if (!call.paths.length) continue;
    const hit = (path: string) => {
      const m = pathMatches(fileKey.pattern, path, r.list, env, r.source);
      if (!m.file) return false;
      // A later `!` rule for the same function may carve this file back out.
      const later = mine.slice(mine.indexOf(r) + 1).filter((x) => x.rule.pairs.some((p) => p.key === "file" && p.negate));
      for (const n of later) {
        const np = n.rule.pairs.find((p) => p.key === "file")!;
        if (pathMatches(np.pattern, path, n.list, env, n.source).file && !m.dir) return false;
      }
      return true;
    };
    const ok = r.list === "allow" ? call.paths.every(hit) : call.paths.some(hit);
    if (ok) return r;
  }
  return null;
}

/** A bare deny (`save_table` or `save_table(*)`, or a matching name glob) takes the function away from the AI. */
export function deniedOutright(fn: string, deny: SourcedRule[]): boolean {
  return deny.some((r) => r.rule.pairs.length === 0 && fnMatches(r.rule.fn, fn, "deny"));
}
