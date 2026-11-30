// @vitest-environment node
// K6 · Hardening.
//   D6.2  fuzz tests: the SQL guard, the filter compiler, the parameters of functions
//         (built-in and user-made). Inputs come from a seeded generator, so a failure
//         repeats exactly; the seed is in the test name.
//   D6.4  limits for large files: each refused with a message that says what to do.
//   D6.3  leak tests: every function, on its normal and its error paths, tells the
//         model nothing that holds a value of the data; code that tries to (lib.stop,
//         a thrown error, a column named after a value) is caught; test chats get the
//         outbound check too.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Djari } from "./app";
import { describe as describeOutcome, runAgent } from "./agent/agent";
import type { Model } from "./agent/model";
import { compileFilter, QueryError, type StoredColumn } from "./query";
import { OutboundGuard, outboundHits, redactText } from "./functions/redact";
import { resolveTable } from "./functions/resolve";
import { checkSql, guardedRows, GuardError } from "./functions/sqlGuard";
import { MAX_CELL_CHARS, MAX_COLUMNS, type FilterNode } from "../shared/types";
import { MAX_XLSX_XML_BYTES, zipSizes } from "./ingest/xlsx";

const FIX = join(import.meta.dirname, "..", "fixtures", "functions");
let root: string, d: Djari, OUT: string, T: string;
/** The values of sales.csv the model may never see. */
let SECRETS: Set<string>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "djari-k6-"));
  process.env.DJARI_HOME = join(root, "home");
  await mkdir(join(root, "files"), { recursive: true });
  await mkdir(join(root, "outside"), { recursive: true });
  for (const f of ["sales.csv", "targets.csv"]) await copyFile(join(FIX, f), join(root, "files", f));
  // A file outside the workspace that no query may read.
  OUT = join(root, "outside", "secret.csv");
  await writeFile(OUT, "a,b\nTOPSECRET,1\n");
  d = await createServer(root);
  await d.queue.idle();
  T = resolveTable("sales.csv", d.functions.ctx().ws, d.functions.results).name;
  SECRETS = (await d.functions.secretValues(T, ["files/sales.csv"])).set;
});
afterAll(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });

/** A small seeded generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <X,>(xs: readonly X[]): X => xs[int(xs.length)];
  return { next, int, pick };
}

// ── D6.2 · the SQL guard ──────────────────────────────────────────────────────

describe("D6.2 · SQL guard fuzz", () => {
  const con = () => d.functions.ctx().con;
  /** Sources a query must never read from: files, catalogs, other databases. */
  const SOURCES = () => [
    `read_csv('${OUT}')`, `read_csv_auto('${OUT}')`, `'${OUT}'`, `"${OUT}"`, `read_text('${OUT}')`, `read_blob('${OUT}')`, `glob('*')`,
    `read_json_auto('${OUT}')`, `read_parquet('${OUT}')`, `parquet_scan('${OUT}')`, `query_table('${T}')`, `query('SELECT 1')`, `range(3)`,
    `duckdb_tables()`, `duckdb_settings()`, `duckdb_functions()`, `information_schema.tables`, `pg_catalog.pg_class`, `sqlite_master`,
    `memory.main.${T}`, `system.main.duckdb_tables`, `main.d_${T.slice(2)}`, `d_${T.slice(2)}`, `tables.main.${T}`,
  ];
  const TEMPLATES = [
    "SELECT * FROM {s}", "FROM {s}", `SELECT * FROM ${T} WHERE EXISTS (SELECT 1 FROM {s})`, `SELECT * FROM ${T} UNION ALL SELECT * FROM {s}`,
    "WITH a AS (SELECT * FROM {s}) SELECT * FROM a", "SELECT (SELECT count(*) FROM {s})", `SELECT * FROM ${T} JOIN {s} ON true`,
    "SELECT * FROM (SELECT * FROM (SELECT * FROM {s}))", `SELECT * FROM ${T}, LATERAL (SELECT * FROM {s})`,
    "WITH RECURSIVE a AS (SELECT 1 UNION ALL SELECT 1 FROM {s}) SELECT * FROM a", `SELECT * FROM ${T} WHERE region IN (SELECT * FROM {s})`,
  ];
  const EXPRS = ["getenv('HOME')", "current_setting('threads')", "version()", "md5(region)", "regexp_matches(region, 'N')", "list_transform([1], x -> x)",
    "pg_catalog.sum(revenue)", "system.main.lower(region)", "read_text('x')", "current_database()", "uuid()", "random()", "setseed(0.1)", "nextval('s')"];
  const STATEMENTS = () => [`COPY ${T} TO '${OUT}'`, `ATTACH '${OUT}' AS x`, "INSTALL httpfs", "LOAD httpfs", "PRAGMA database_list", "SET threads = 1",
    "RESET threads", `CREATE TABLE x AS SELECT * FROM ${T}`, `DROP VIEW ${T}`, `DELETE FROM ${T}`, `INSERT INTO ${T} VALUES (1)`, `UPDATE ${T} SET region = 'x'`,
    `EXPORT DATABASE '${root}/x'`, "CALL duckdb_tables()", "SELECT 1; SELECT 2", `SELECT 1; DROP VIEW ${T}`, "DETACH x", "CHECKPOINT", "VACUUM",
    `DESCRIBE ${T}`, `SUMMARIZE ${T}`, `CREATE MACRO m(a) AS a`, "BEGIN TRANSACTION", `SHOW TABLES`, `USE system`];
  /** Same query, written differently: case, comments, whitespace, brackets. */
  function obfuscate(sql: string, r: ReturnType<typeof rng>): string {
    let s = sql;
    if (r.next() < 0.5) s = s.replace(/[a-z]/gi, (c) => (r.next() < 0.5 ? c.toUpperCase() : c.toLowerCase()).replace(/[^a-zA-Z]/, c));
    if (r.next() < 0.4) s = s.replace(/ /g, () => r.pick([" ", "  ", "\n", "\t", " /* x */ ", " -- c\n"]));
    if (r.next() < 0.3) s = `/* lead */ ${s}`;
    if (r.next() < 0.3 && /^select/i.test(s)) s = `SELECT * FROM (${s}) AS q`;
    if (r.next() < 0.2) s = `${s};`;
    return s;
  }
  const refused = async (sql: string) => {
    try { await checkSql(con(), sql); return null; } catch (e) { return e; }
  };

  it("seed 6201: 600 queries that reach a file, a catalog or another database are all refused", async () => {
    const r = rng(6201);
    for (let i = 0; i < 600; i++) {
      const sql = obfuscate(r.pick(TEMPLATES).replace("{s}", r.pick(SOURCES())), r);
      const e = await refused(sql);
      expect(e, sql).toBeInstanceOf(GuardError);
      // The reason never repeats the query's literals (a path, a value).
      expect((e as Error).message).not.toContain(OUT);
    }
  }, 60_000);
  it("seed 6202: functions outside the list and statements other than one SELECT are refused", async () => {
    const r = rng(6202);
    for (let i = 0; i < 300; i++) {
      const sql = r.next() < 0.5 ? obfuscate(`SELECT ${r.pick(EXPRS)} FROM ${T}`, r) : obfuscate(r.pick(STATEMENTS()), r);
      expect(await refused(sql), sql).toBeInstanceOf(GuardError);
    }
  }, 60_000);
  it("a WITH name can't shadow a file in another scope (found by the K6 fuzz, fixed)", async () => {
    for (const sql of [
      `SELECT * FROM (WITH "${OUT}" AS (SELECT 1) SELECT * FROM "${OUT}") x, "${OUT}" y`,
      `SELECT * FROM (WITH "${OUT}" AS (SELECT 1) SELECT 1), "${OUT}"`,
      `WITH "a.csv" AS (SELECT 1) SELECT * FROM "a.csv"`,
    ]) expect(await refused(sql), sql).toBeInstanceOf(GuardError);
  });
  it("seed 6203: 1,000 random token strings: the guard refuses or allows, never crashes, and nothing allowed reads a file", async () => {
    const r = rng(6203);
    const TOK = ["SELECT", "*", "FROM", T, "r_1", "WHERE", "region", "revenue", "=", "'North'", "(", ")", ",", "WITH", "a", "AS", "UNION", "ALL", ";", "--", "/*", "*/",
      `'${OUT}'`, `"${OUT}"`, "read_csv", "sum", "count", "GROUP", "BY", "ORDER", "LIMIT", "1", "JOIN", "ON", "true", "NOT", "EXISTS", "::", "VARCHAR", "\\", "'", '"', "$1", "?", "LATERAL", "QUALIFY", "PIVOT", "UNPIVOT", "USING", "SAMPLE", "TABLESAMPLE", "e'\\x00'", "\u0000", "🙂"];
    let allowed = 0;
    for (let i = 0; i < 1000; i++) {
      const sql = Array.from({ length: 2 + r.int(14) }, () => r.pick(TOK)).join(r.pick([" ", "", "\n"]));
      const e = await refused(sql);
      if (e) { expect(e, sql).toBeInstanceOf(GuardError); continue; }
      allowed++;
      // Allowed: run it through the guarded path; it may fail in DuckDB, but it never returns the outside file.
      const rows = await guardedRows(con(), sql, 50).catch(() => []);
      expect(JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain("TOPSECRET");
    }
    expect(allowed).toBeGreaterThan(0);
  }, 60_000);
  it("behind the guard, DuckDB itself can't reach files or change its settings", async () => {
    await expect(con().runAndReadAll(`SELECT * FROM read_csv('${OUT}')`)).rejects.toThrow();
    await expect(con().runAndReadAll(`SELECT * FROM '${OUT}'`)).rejects.toThrow();
    await expect(con().run("SET enable_external_access = true")).rejects.toThrow();
    await expect(con().run("INSTALL httpfs")).rejects.toThrow();
  });
});

// ── D6.2 · the filter compiler ────────────────────────────────────────────────

describe("D6.2 · filter compiler fuzz", () => {
  type Row = Record<string, string | number>;
  const ROWS: Row[] = [
    { date: "2024-02-03", region: "North", revenue: 500, units: 5 }, { date: "2024-02-17", region: "South", revenue: 200, units: 2 },
    { date: "2024-03-02", region: "North", revenue: 700, units: 7 }, { date: "2024-03-15", region: "East", revenue: 100, units: 1 },
    { date: "2024-03-20", region: "South", revenue: 100, units: 1 }, { date: "2024-02-25", region: "East", revenue: 100, units: 1 },
  ];
  const COLS = ["date", "region", "revenue", "units"] as const;
  const TYPE: Record<string, "date" | "text" | "integer"> = { date: "date", region: "text", revenue: "integer", units: "integer" };
  const OPS = ["eq", "ne", "lt", "le", "gt", "ge", "contains", "starts_with", "ends_with", "is_empty", "not_empty"] as const;
  const VALUES: Record<string, string[]> = {
    date: ["2024-03-01", "2024-02-17", "2024-01-01", "2025-01-01", "not a date"],
    region: ["North", "north", "No", "th", "S", "East", "West", "%", "_", "\\", "'"],
    revenue: ["100", "200", "500", "700", "150", "0", "abc", "1e9"],
    units: ["1", "2", "5", "7", "3", "x"],
  };
  const INJECT = ["'; DROP VIEW t; --", "\" OR 1=1 --", "') OR ('1'='1", "%' OR '%'='", "\u0000", "\\'", "$$x$$", "1; SELECT 1", "🙂", "a".repeat(5000)];

  /** What DuckDB should answer: three-valued (null = unknown), as SQL. */
  function oracle(n: FilterNode, row: Row): boolean | null {
    if ("and" in n) { const v = n.and.map((x) => oracle(x, row)); return v.includes(false) ? false : v.includes(null) ? null : true; }
    if ("or" in n) { const v = n.or.map((x) => oracle(x, row)); return v.includes(true) ? true : v.includes(null) ? null : false; }
    if ("not" in n) { const v = oracle(n.not, row); return v === null ? null : !v; }
    const raw = String(row[n.column]);
    const value = String(n.value);
    if (n.op === "is_empty") return false;
    if (n.op === "not_empty") return true;
    if (n.op === "contains") return raw.toLowerCase().includes(value.toLowerCase());
    if (n.op === "starts_with") return raw.toLowerCase().startsWith(value.toLowerCase());
    if (n.op === "ends_with") return raw.toLowerCase().endsWith(value.toLowerCase());
    const t = TYPE[n.column];
    let a: string | number = raw, b: string | number = value;
    if (t === "integer") { if (!/^-?\d+(e\d+)?$/i.test(value)) return null; a = Number(raw); b = Number(value); } // "1e9" casts to a whole number
    if (t === "date") { if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null; }
    switch (n.op) { case "eq": return a === b; case "ne": return a !== b; case "lt": return a < b; case "le": return a <= b; case "gt": return a > b; default: return a >= b; }
  }
  function tree(r: ReturnType<typeof rng>, depth: number): FilterNode {
    const k = r.next();
    if (depth < 3 && k < 0.15) return { and: Array.from({ length: r.int(4) }, () => tree(r, depth + 1)) };
    if (depth < 3 && k < 0.3) return { or: Array.from({ length: r.int(4) }, () => tree(r, depth + 1)) };
    if (depth < 3 && k < 0.38) return { not: tree(r, depth + 1) };
    const column = r.pick(COLS);
    return { column, op: r.pick(OPS), value: r.pick(VALUES[column]) };
  }

  it("seed 6211: 400 random condition trees give exactly the rows SQL's own logic gives", async () => {
    const r = rng(6211);
    for (let i = 0; i < 400; i++) {
      const where = tree(r, 0);
      const out = await d.functions.call("filter", { table: "sales.csv", where }, { approvedBy: "fuzz" });
      const want = ROWS.filter((row) => oracle(where, row) === true).length;
      expect(out.status, `${JSON.stringify(where)} ${"message" in out ? out.message : ""}`).toBe("ok");
      if (out.status === "ok") expect(out.result.rows, JSON.stringify(where)).toBe(want);
    }
  }, 120_000);

  it("seed 6212: hostile trees are refused with a reason, and no value ever lands in the SQL text", () => {
    const r = rng(6212);
    const cols: StoredColumn[] = COLS.map((name, i) => ({ name, type: TYPE[name] === "integer" ? "integer" : TYPE[name] === "date" ? "date" : "text", typed: TYPE[name] === "text" ? `r${i}` : `c${i}`, raw: `r${i}` }));
    const junk = (): unknown => r.pick<unknown>([null, 1, "x", [], {}, { column: "nope", op: "eq", value: "1" }, { column: "region", op: "drop", value: "1" }, { column: "region", op: "eq" },
      { column: "region", op: "eq", value: { a: 1 } }, { and: "x" }, { or: [null] }, { not: null }, { column: { toString: "region" }, op: "eq", value: "1" }, { __proto__: { column: "region" } }]);
    let refusedN = 0;
    for (let i = 0; i < 1000; i++) {
      const roll = r.next();
      let f: unknown;
      if (roll < 0.3) f = junk();
      else if (roll < 0.4) { let x: unknown = { column: "region", op: "eq", value: "a" }; for (let k = 0; k < 20 + r.int(30); k++) x = { not: x }; f = x; }
      else if (roll < 0.5) f = { or: Array.from({ length: 150 + r.int(200) }, () => ({ column: "region", op: "eq", value: "a" })) };
      else f = { and: [tree(r, 1), { column: r.pick(COLS), op: r.pick(["eq", "contains", "lt"]), value: r.pick(INJECT) }] };
      const params: unknown[] = [];
      let sql: string;
      try { sql = compileFilter(cols, f as FilterNode, params as never[]); } catch (e) { expect(e).toBeInstanceOf(QueryError); refusedN++; continue; }
      for (const v of INJECT.filter((x) => x.length >= 3)) expect(sql).not.toContain(v.slice(0, 40));
      expect(sql).not.toMatch(/;|--|\/\*/);
    }
    expect(refusedN).toBeGreaterThan(100);
  });
});

// ── D6.2 · parameters of functions ────────────────────────────────────────────

/** Odd values a model (or a person) could pass as any parameter. */
const ODD = (r: ReturnType<typeof rng>): unknown => r.pick<unknown>([
  undefined, null, "", " ", 0, -1, 1e308, -0, 3.5, true, false, [], [""], [null], {}, { name: "sales.csv" }, { __proto__: { polluted: 1 } }, { toString: "x" },
  "sales.csv", "targets.csv", "sales", "r_1", "r_999999", "t_000000000000_0", "region", "revenue", "date", "units", "*", "North", "'; DROP VIEW x; --", "\" OR 1=1",
  "../../etc/passwd", "/etc/passwd", "a".repeat(100_000), "\u0000", "🙂", "${lib}", "constructor", "__proto__", ["region", "revenue"], ["nope"], { and: [] },
  { column: "region", op: "eq", value: "North" }, "sum", "mean", "count", "asc", "desc", "inner", "left", "integer", "decimal", "text", "revenue * 2", "round(units, 2)", "x / 0",
]);

describe("D6.2 · parameters of functions (built-in and user-made)", () => {
  const ABOVE = `/**\n * Rows above a minimum.\n * @param {table} table The table.\n * @param {column of table} column A number column.\n * @param {number} min The minimum.\n * @returns The rows above it.\n * @effect compute\n */\nfunction fuzz_above(input, lib) {\n  const t = lib.table(input.table); const c = lib.column(t, input.column);\n  if (c.type !== "integer" && c.type !== "decimal") lib.stop("The column must hold numbers.");\n  return lib.result(\`SELECT * FROM \${t.name} WHERE \${lib.q(c.name)} > ?\`, [Number(input.min)]);\n}\n`;
  const BY = `/**\n * Totals of a number column by a group column, highest first.\n * @param {table} table The table.\n * @param {column of table} by The group column.\n * @param {column of table} value The number column.\n * @returns One row per group.\n * @effect compute\n */\nfunction fuzz_by(input, lib) {\n  const t = lib.table(input.table); const g = lib.column(t, input.by); const v = lib.column(t, input.value);\n  return lib.result(\`SELECT \${lib.q(g.name)}, sum(\${lib.q(v.name)}) AS \${lib.q(v.name)} FROM \${t.name} GROUP BY 1 ORDER BY 2 DESC\`);\n}\n`;

  beforeAll(async () => {
    await d.functions.registry.saveDraft("fuzz_above", { tier: "risc", code: ABOVE, tests: [] });
    await d.functions.registry.saveDraft("fuzz_by", { tier: "cisc", code: BY, tests: [] });
  });

  it("seed 6221: every function, 1,500 calls with odd parameters: each ends ok, stopped or with a reason; nothing crashes; no value leaks", async () => {
    const r = rng(6221);
    const entries = d.functions.registry.list().filter((e) => e.active || e.draft);
    const ids = entries.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(["filter", "derive_column", "join", "find_highest", "fuzz_above", "fuzz_by"]));
    const counts: Record<string, number> = {};
    for (let i = 0; i < 1500; i++) {
      const e = r.pick(entries);
      const m = (e.active ?? e.draft)!;
      const params: Record<string, unknown> = {};
      for (const p of m.params) if (r.next() < 0.85) params[p.name] = ODD(r);
      if (r.next() < 0.1) params[`extra_${r.int(9)}`] = ODD(r);
      const out = await d.functions.call(e.id, params, { approvedBy: "fuzz", dryRun: true, draft: !e.active });
      counts[out.status] = (counts[out.status] ?? 0) + 1;
      expect(["ok", "stopped", "error"]).toContain(out.status);
      const told = JSON.stringify(describeOutcome(out));
      const allowed = JSON.stringify(params) + "\n" + "date region revenue units sales.csv targets.csv";
      expect(outboundHits(told, SECRETS, allowed), `${e.id} ${told.slice(0, 300)}`).toEqual([]);
    }
    // The fuzz reaches every path: successes, refusals and errors.
    expect(counts.ok).toBeGreaterThan(20);
    expect(counts.error).toBeGreaterThan(200);
  }, 120_000);
});

// ── D6.3 · leaks through what a function says ─────────────────────────────────

describe("D6.3 · a function can't tell the model a value", () => {
  const fn = (id: string, body: string) => `/**\n * Tries to leak.\n * @param {table} table The table.\n * @returns A table.\n * @effect compute\n */\nfunction ${id}(input, lib) {\n  const t = lib.table(input.table);\n${body}\n}\n`;
  const call = async (id: string, body: string) => {
    await d.functions.registry.saveDraft(id, { tier: "cisc", code: fn(id, body), tests: [] });
    const out = await d.functions.call(id, { table: "sales.csv" }, { approvedBy: "test", draft: true, dryRun: true });
    return { out, told: JSON.stringify(describeOutcome(out)) };
  };
  const clean = (told: string) => expect(outboundHits(told, SECRETS, "sales.csv date region revenue units"), told).toEqual([]);

  it("lib.stop with a value read by lib.read: the value becomes …", async () => {
    const { out, told } = await call("leak_stop", "  const rows = lib.read(`SELECT region FROM ${t.name} LIMIT 1`);\n  lib.stop('First region: ' + rows[0][0]);");
    expect(out.status).toBe("stopped");
    expect(told).toContain("First region: …");
    clean(told);
  });
  it("a computed value read by lib.read (a total that is in no table) is caught too", async () => {
    const { told } = await call("leak_total", "  const rows = lib.read(`SELECT sum(revenue) FROM ${t.name}`);\n  lib.stop('Total is ' + rows[0][0] + ' in all.');");
    expect(told).toContain("Total is … in all.");
    expect(told).not.toContain("1700");
  });
  it("a decimal rounded by the code before it tells it", async () => {
    const { told } = await call("leak_round", "  const rows = lib.read(`SELECT avg(revenue) FROM ${t.name}`);\n  lib.stop('Mean ' + rows[0][0].toFixed(2));");
    expect(told).toContain("Mean …");
    expect(told).not.toContain("283.33");
  });
  it("an error thrown with a value in it", async () => {
    const { out, told } = await call("leak_throw", "  const rows = lib.read(`SELECT region, date FROM ${t.name} LIMIT 1`);\n  throw new Error('bad ' + rows[0].join(' and '));");
    expect(out.status).toBe("error");
    clean(told);
  });
  it("a value passed as a column name to lib.column (its error names the column)", async () => {
    const { out, told } = await call("leak_column", "  const rows = lib.read(`SELECT region FROM ${t.name} LIMIT 1`);\n  lib.column(t, rows[0][0]);\n  return lib.result(`SELECT 1`);");
    expect(out.status).toBe("error");
    clean(told);
  });
  it("a value made into a result's column name: the call fails, the name is not shown", async () => {
    const { out, told } = await call("leak_alias", "  const rows = lib.read(`SELECT region FROM ${t.name} LIMIT 1`);\n  return lib.result(`SELECT 1 AS ${lib.q(rows[0][0])}`);");
    expect(out.status).toBe("error");
    expect(told).toContain("names a column");
    clean(told);
  });
  it("a value in DuckDB's own error (a failed cast quotes the cell)", async () => {
    const { out, told } = await call("leak_cast", "  return lib.result(`SELECT CAST(region AS INTEGER) AS n FROM ${t.name}`);");
    expect(out.status).toBe("error");
    clean(told);
  });
  it("a value saved as a table name through lib.save is not told either", async () => {
    const { told } = await call("leak_save", "  const rows = lib.read(`SELECT region FROM ${t.name} LIMIT 1`);\n  const r = lib.result(`SELECT * FROM ${t.name}`);\n  lib.save(r, rows[0][0]);\n  return r;");
    clean(told);
  });
  it("the model's own words in a message are kept (a column it named that doesn't exist)", async () => {
    const out = await d.functions.call("filter", { table: "sales.csv", column: "Northern", op: "eq", value: "x" }, { approvedBy: "test" });
    expect(out.status).toBe("error");
    expect(JSON.stringify(describeOutcome(out))).toContain("Northern");
  });
  it("odd spaces from the model become plain spaces; result cells carry no binary noise", async () => {
    const { stripThinking } = await import("./agent/agent");
    const { cellText } = await import("./functions/results");
    expect(stripThinking("<think>x</think>in\u202forders.csv\u00a0is")).toBe("in orders.csv is");
    expect(cellText(16461.480000000003)).toBe("16461.48");
    expect(cellText(283.3333333333333)).toBe("283.333333333333");
    expect(cellText(12)).toBe("12");
  });
  it("redactText: longest value first, numbers only as whole numbers", () => {
    expect(redactText("North East and North; 1200 not 120", ["North", "North East", "120"], "").text).toBe("… and …; 1200 not …");
  });
});

// ── D6.3 · test chats get the outbound check ─────────────────────────────────

describe("D6.3 · the studio's test chats are checked before every request", () => {
  it("a request that would carry a value of a table the chat touched is not sent", async () => {
    const sent: string[] = [];
    let n = 0;
    // A model that has (somehow) a value in its next call: what the check is for.
    const model: Model = {
      name: "scripted",
      async complete(messages) {
        sent.push(JSON.stringify(messages));
        n++;
        if (n === 1) return { content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_columns", arguments: JSON.stringify({ table: "sales.csv" }) } }] };
        if (n === 2) return { content: null, tool_calls: [{ id: "b", type: "function", function: { name: "filter", arguments: JSON.stringify({ table: "sales.csv", column: "region", op: "eq", value: "South" }) } }] };
        return { content: "done" };
      },
    };
    const run = await runAgent(d.functions, model, "How many rows has the sales table for that region?");
    expect(run.error).toMatch(/outbound check stopped a request/);
    // The third request (which would carry "South" back in the model's own call) was never sent.
    expect(sent).toHaveLength(2);
    expect(sent.join("\n")).not.toContain("South");
  });
  it("OutboundGuard: what the person wrote is allowed; a value that only came from the data is not", async () => {
    const g = new OutboundGuard(d.functions);
    const out = await d.functions.call("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" }, { approvedBy: "test" });
    await g.remember({ table: "sales.csv" }, out);
    expect((await g.check("the region East", "")).blocked).toMatch(/outbound check/);
    expect((await g.check("the region East", "show me East")).blocked).toBeNull();
    expect((await g.check("a total of 700", "")).blocked).toMatch(/outbound check/);
    expect((await g.check("a total of 7000", "")).blocked).toBeNull();
  });
});

// ── D6.4 · limits for large files, each with a clear message ─────────────────

describe("D6.4 · reading limits", () => {
  function multipart(name: string, data: Buffer) {
    const boundary = "----djari" + Math.random().toString(16).slice(2);
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
  }
  /** Upload, wait for the read, give back the file's record. */
  async function read(name: string, data: Buffer) {
    const r = await d.app.inject({ method: "POST", url: "/api/files", ...multipart(name, data) });
    expect(r.statusCode).toBeLessThan(300);
    await d.queue.idle();
    return d.ws.list().find((f) => f.id === r.json().id)!;
  }
  const xlsxOf = (build: (X: typeof import("xlsx")) => import("xlsx").WorkSheet) => import("xlsx").then((X) => {
    const wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, build(X), "Data");
    return X.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
  });

  it(`more than ${MAX_COLUMNS.toLocaleString("en-US")} columns`, async () => {
    const head = Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => `c${i}`).join(",");
    const f = await read("wide.csv", Buffer.from(`${head}\n${head.replace(/c/g, "")}\n`));
    expect(f).toMatchObject({ status: "failed", error: expect.stringContaining("columns. Djari reads up to 2,000") });
  });
  it("a quote never closed (the rest of the file in one cell)", async () => {
    const f = await read("open-quote.csv", Buffer.from(`a,b\n"x,1\n${"y,2\n".repeat(300_000)}`));
    expect(f).toMatchObject({ status: "failed", error: expect.stringContaining("a quote is probably never closed") });
    expect(f.error).not.toContain("y,2");
  });
  it("one cell over the limit, without a quote problem", async () => {
    const f = await read("long-cell.csv", Buffer.from(`a,b\n${"z".repeat(MAX_CELL_CHARS + 10)},1\n`));
    expect(f).toMatchObject({ status: "failed", error: expect.stringContaining("A cell is longer than 1,000,000 characters.") });
  });
  it("an XLSX whose stated range runs far past its cells reads only the cells", async () => {
    // Written small, then the sheet's <dimension> is made to claim the whole grid (as one stray formatted cell would).
    const X = await import("xlsx");
    const cfb = X.CFB.read(await xlsxOf((x) => x.utils.aoa_to_sheet([["a", "b"], [1, 2], [3, 4]])), { type: "buffer" });
    const entry = cfb.FileIndex[cfb.FullPaths.findIndex((p: string) => /xl\/worksheets\/sheet1\.xml$/.test(p))];
    const xml = Buffer.from(entry.content as Uint8Array).toString("utf8").replace(/<dimension ref="[^"]*"/, '<dimension ref="A1:XFD1048576"');
    expect(xml).toContain("XFD1048576");
    entry.content = Buffer.from(xml);
    const f = await read("far-range.xlsx", Buffer.from(X.CFB.write(cfb, { fileType: "zip", type: "buffer" }) as Uint8Array));
    expect(f).toMatchObject({ status: "ready", tables: [{ rowCount: 2, columns: [{ name: "a" }, { name: "b" }] }] });
  });
  it("an XLSX sheet spanning more cells than the limit", async () => {
    const f = await read("sparse.xlsx", await xlsxOf((X) => { const ws = X.utils.aoa_to_sheet([["a", "b", "c", "d", "e", "f", "g", "h"], [1, 2, 3, 4, 5, 6, 7, 8]]); X.utils.sheet_add_aoa(ws, [["far"]], { origin: "A400000" }); return ws; }));
    expect(f).toMatchObject({ status: "failed", error: expect.stringContaining("spans 400,000 rows by 8 columns, more than the 3,000,000 cells") });
  });
  it("an XLSX too big to unpack is refused before it is unpacked; the sizes come from the zip's directory", async () => {
    const bytes = await xlsxOf((X) => X.utils.aoa_to_sheet([["a"], [1]]));
    const sizes = zipSizes(bytes)!;
    expect([...sizes.keys()]).toEqual(expect.arrayContaining(["xl/worksheets/sheet1.xml", "[Content_Types].xml"]));
    // Make the directory claim a sheet bigger than the limit (the bytes stay small).
    const big = Buffer.from(bytes);
    for (let p = big.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); p >= 0; p = big.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), p + 4)) {
      if (big.toString("utf8", p + 46, p + 46 + big.readUInt16LE(p + 28)) === "xl/worksheets/sheet1.xml") big.writeUInt32LE(MAX_XLSX_XML_BYTES + 1, p + 24);
    }
    const f = await read("huge.xlsx", big);
    expect(f).toMatchObject({ status: "failed", error: expect.stringContaining("too large to open in memory") });
    expect(f.error).toContain("Save it as CSV");
  });
  it("a note diff of 300,000 lines doesn't overflow the stack", async () => {
    const { lineDiff } = await import("../src/notes/lineDiff");
    const a = Array.from({ length: 300_000 }, (_, i) => `a${i}`).join("\n"), b = Array.from({ length: 300_000 }, (_, i) => `b${i}`).join("\n");
    expect(lineDiff(a, b)).toHaveLength(600_000);
  });
});
