// @vitest-environment node
// K4 · Functions: every built-in (D4.3, D4.5), the SQL guard (D4.13), the shape
// filter (D4.6), building and validating a recipe (D4.1, D4.11, D4.12), and a
// call through permissions into the log (D4.7–D4.8).
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Djari } from "../app";
import type { Message, Model } from "../agent/model";
import { runCheck } from "./checks";
import { CISC_BUILTIN, CISC_CHECKS } from "./cisc";
import { RISC, RISC_CHECKS } from "./risc";
import { checkSql, guardedRows } from "./sqlGuard";
import type { ResultInfo, Shape } from "./types";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "functions");
let root: string, d: Djari;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "djari-fn-"));
  process.env.DJARI_HOME = join(root, "home");
  await mkdir(join(root, "files"), { recursive: true });
  for (const f of ["sales.csv", "targets.csv"]) await copyFile(join(FIX, f), join(root, "files", f));
  d = await createServer(root);
  await d.queue.idle();
});
afterAll(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });

// A scripted stand-in for the model: for each request, the calls it makes, then an
// answer. Every message it receives is kept, to check that no value reaches it.
const PLAN: Record<string, [string, Record<string, unknown>][]> = {};
const SEEN: Message[][] = [];
const fakeModel: Model = {
  name: "scripted",
  async complete(messages) {
    SEEN.push(structuredClone(messages));
    const request = messages.find((m) => m.role === "user")!.content as string;
    const plan = PLAN[request] ?? [];
    const done = messages.filter((m) => m.role === "tool").length;
    if (done >= plan.length) return { content: plan.length ? "<think>ok</think>Done: the answer is in the last result." : "I can't do that." };
    const [fn, args] = plan[done];
    return { content: null, tool_calls: [{ id: `c${done}`, type: "function", function: { name: fn, arguments: JSON.stringify(args) } }] };
  },
};
beforeAll(() => { d.functions.model = fakeModel; });

const run = async (fn: string, params: Record<string, unknown>) => {
  const out = await d.functions.call(fn, params, { approvedBy: "test" });
  if (out.status !== "ok") throw new Error(`${fn}: ${out.status} ${"message" in out ? out.message : "decision" in out ? out.decision.reason : ""}`);
  return out.result;
};
const rows = async (r: ResultInfo) => (await d.functions.results.rows(r.ref, 0, 100)).rows;
const names = (r: ResultInfo) => r.columns.map((c) => c.name);

describe("RISC built-ins (D4.3): each one, on sales.csv", () => {
  it("there are 24 (K7 added normalize, make_key, filter_month, export_result)", () => expect(RISC.map((r) => r.manifest.id)).toHaveLength(24));

  it("list_tables, read_columns, column_has_value", async () => {
    expect((await run("list_tables", {})).meta).toMatchObject({ tables: [{ name: "sales.csv", rows: 6, columns: 4 }, { name: "targets.csv", rows: 3, columns: 2 }] });
    expect((await run("read_columns", { table: "sales" })).meta).toEqual({ table: "sales.csv", rows: 6, columns: ["date:date", "region:text", "revenue:integer", "units:integer"] });
    expect((await run("column_has_value", { table: "sales.csv", column: "region", value: "north" })).meta).toEqual({ exists: true });
    expect((await run("column_has_value", { table: "sales.csv", column: "region", value: "West" })).meta).toEqual({ exists: false });
  });
  it("select, filter, sort, limit", async () => {
    expect(names(await run("select", { table: "sales.csv", columns: ["region", "revenue"] }))).toEqual(["region", "revenue"]);
    expect(names(await run("select", { table: "sales.csv", drop: ["units"] }))).toEqual(["date", "region", "revenue"]);
    expect((await run("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" })).rows).toBe(2);
    expect((await run("filter", { table: "sales.csv", where: { and: [{ column: "revenue", op: "ge", value: 200 }, { column: "date", op: "lt", value: "2024-03-01" }] } })).rows).toBe(2);
    const top = await run("limit", { table: (await run("sort", { table: "sales.csv", column: "revenue", dir: "desc" })).ref, n: 2 });
    expect((await rows(top)).map((r) => r[2])).toEqual(["700", "500"]);
  });
  it("group_by + aggregate, aggregate alone, distinct_count", async () => {
    const g = await run("group_by", { table: "sales.csv", by: ["region"] });
    expect(g).toMatchObject({ kind: "grouped", rows: 3 });
    const t = await run("aggregate", { table: g.ref, column: "revenue", fn: "sum" });
    expect(names(t)).toEqual(["region", "revenue"]);
    expect(Object.fromEntries((await rows(t)).map((r) => [r[0], r[1]]))).toEqual({ North: "1200", South: "300", East: "200" });
    expect((await rows(await run("aggregate", { table: "sales.csv", column: "revenue", fn: "mean" })))[0][0]).toBe("283.333333333333"); // shown to 15 digits (K6)
    expect((await rows(await run("aggregate", { table: "sales.csv", column: "*", fn: "count" })))[0][0]).toBe("6");
    expect((await rows(await run("distinct_count", { table: "sales.csv", column: "region" })))[0][0]).toBe("3");
  });
  it("compare_columns, join, union", async () => {
    expect((await run("compare_columns", { a: "sales.csv", b: "targets.csv" })).meta).toEqual({ same: false, onlyInA: ["date", "revenue", "units"], onlyInB: ["target"], typeDiffers: [] });
    const j = await run("join", { left: "sales.csv", right: "targets.csv", on: "region" });
    expect(names(j)).toEqual(["date", "region", "revenue", "units", "target"]);
    expect(j.rows).toBe(6);
    expect((await run("union", { a: "sales.csv", b: "sales.csv" })).rows).toBe(12);
  });
  it("rename_column, cast_type, derive_column, diff", async () => {
    expect(names(await run("rename_column", { table: "sales.csv", from: "units", to: "qty" }))).toEqual(["date", "region", "revenue", "qty"]);
    expect((await run("cast_type", { table: "sales.csv", column: "revenue", to: "text" })).columns[2]).toEqual({ name: "revenue", type: "text" });
    const dv = await run("derive_column", { table: "sales.csv", name: "price", expr: "round(revenue / units, 1)" });
    expect((await rows(dv))[0][4]).toBe("100");
    const a = await run("aggregate", { table: "sales.csv", column: "revenue", fn: "sum" });
    const b = await run("aggregate", { table: (await run("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" })).ref, column: "revenue", fn: "sum" });
    expect((await rows(await run("diff", { a: a.ref, b: b.ref })))[0][0]).toBe("500");
  });
  it("save_table, insert_result_into_note, cite_cells", async () => {
    const t = await run("filter", { table: "sales.csv", column: "region", op: "eq", value: "East" });
    expect((await run("save_table", { table: t.ref, name: "east rows" })).meta).toMatchObject({ saved: "east rows", ref: t.ref });
    expect((await run("read_columns", { table: "east rows" })).meta).toMatchObject({ rows: 2 });
    expect((await run("insert_result_into_note", { result: t.ref, note: "q3-review" })).action).toEqual({ kind: "insert_into_note", noteId: "q3-review", result: t.ref });
    const c = await run("cite_cells", { table: "sales.csv", range: "B2:C3" });
    expect(c.meta).toMatchObject({ label: "sales.csv · B2:C3" });
    expect(String(c.meta!.ref)).toMatch(/^src:\/\/[a-f0-9]{12}#table=0&r=B2:C3$/);
  });
  it("explains bad input in plain words, naming no value", async () => {
    const bad = async (fn: string, params: Record<string, unknown>) => d.functions.call(fn, params, { approvedBy: "test" });
    expect(await bad("sort", { table: "nope.csv", column: "x" })).toMatchObject({ status: "error", message: "There is no table named nope.csv." });
    expect(await bad("aggregate", { table: "sales.csv", column: "region", fn: "sum" })).toMatchObject({ status: "error", message: "region is not a number column." });
    expect(await bad("derive_column", { table: "sales.csv", name: "x", expr: "revenue; DROP TABLE t" })).toMatchObject({ status: "error" });
    expect(await bad("derive_column", { table: "sales.csv", name: "x", expr: "getenv(revenue)" })).toMatchObject({ status: "error", message: "The function getenv isn't allowed (only round and abs)." });
    expect(await bad("limit", { table: "sales.csv" })).toMatchObject({ status: "error", message: "limit needs n." });
  });
});

describe("every built-in RISC passes its developer checks", () => {
  it.each(RISC.map((r) => r.manifest.id))("%s", async (id) => {
    const checks = RISC_CHECKS[id] ?? [];
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) { const r = await runCheck(RISC.find((x) => x.manifest.id === id)!.manifest, c, d.functions.ctx()); expect(r, `${c.name}: ${r.message}`).toMatchObject({ pass: true }); }
  });
  it("each built-in has at least one request the agent must get done with it", () => {
    for (const m of [...RISC.map((r) => r.manifest), ...CISC_BUILTIN]) {
      expect(m.tests.length, m.id).toBeGreaterThan(0);
      for (const t of m.tests) expect(t.request.length, m.id).toBeGreaterThan(10);
    }
  });
});

describe("CISC built-ins (D4.4, D4.5): their developer checks pass", () => {
  it.each(CISC_BUILTIN.map((m) => m.id))("%s", async (id) => {
    const checks = CISC_CHECKS[id] ?? [];
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) { const r = await runCheck(CISC_BUILTIN.find((x) => x.id === id)!, c, d.functions.ctx()); expect(r, `${c.name}: ${r.message}`).toMatchObject({ pass: true }); }
  });
  it("lib.stop stops the run with its message; the trace shows each lib call's shape and time", async () => {
    const out = await d.functions.call("find_highest", { table: "sales.csv", column: "region", n: 1 }, { approvedBy: "test" });
    expect(out.status).toBe("stopped");
    if (out.status !== "stopped") return;
    expect(out.stopped.message).toBe("That column is not a number column.");
    expect(out.trace.map((t) => t.fn)).toEqual(["table", "column"]);
    const ok = await d.functions.call("totals_by", { table: "sales.csv", group: "region", value: "revenue" }, { approvedBy: "test" });
    if (ok.status !== "ok") throw new Error(ok.status);
    expect(ok.trace!.map((t) => [t.fn, t.result?.rows ?? null, typeof t.ms])).toEqual([["table", null, "number"], ["column", null, "number"], ["column", null, "number"], ["result", 3, "number"]]);
  });
  it("merge_files keeps the merged table under its name", async () => {
    await run("merge_files", { a: "sales.csv", b: "sales.csv", name: "sales twice" });
    expect(d.functions.results.saved("sales twice")?.rows).toBe(12);
  });
});

describe("transparency: the exact code, and exactly what ran", () => {
  it("serves each RISC function's real source", async () => {
    const { riscSources } = await import("./source");
    const src = riscSources();
    expect(Object.keys(src.risc)).toHaveLength(24);
    expect(src.risc.sort).toContain("ORDER BY ${q(c.name)}");
    expect(src.helpers).toContain("const q = ");
  });
  it("a call returns every SQL statement it ran, with its bound values; a CISC, per lib call", async () => {
    const f = await d.functions.call("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" }, { approvedBy: "test" });
    if (f.status !== "ok") throw new Error(f.status);
    expect(f.executed).toEqual([{ sql: expect.stringMatching(/^CREATE TABLE r_\d+ AS SELECT \* FROM t_[a-f0-9]{12}_0 WHERE \("region" = \?\)$/), params: ["North"] }]);
    const t = await d.functions.call("totals_by", { table: "sales.csv", group: "region", value: "revenue" }, { approvedBy: "test" });
    if (t.status !== "ok") throw new Error(t.status);
    const res = t.trace!.find((x) => x.fn === "result")!;
    expect(res.sql![0].sql).toMatch(/SELECT "region", sum\("revenue"\) AS "revenue" FROM t_[a-f0-9]{12}_0 GROUP BY "region" ORDER BY "revenue" DESC NULLS LAST$/);
    expect(t.executed).toHaveLength(1);
    expect((await d.functions.log.recent(1))[0].executed).toHaveLength(1);
  });
});

describe("SQL guard (D4.13)", () => {
  const ok = (sql: string) => checkSql(d.engine.connection, sql);
  it("lets a single SELECT over tables and results through", async () => {
    const t = `t_${d.ws.list()[0].tables[0].tableId}`;
    await expect(ok(`SELECT region, sum(revenue) FROM ${t} GROUP BY region`)).resolves.toBeUndefined();
    await expect(ok(`WITH x AS (SELECT * FROM ${t}) SELECT * FROM x JOIN r_1 USING (region)`)).resolves.toBeUndefined();
  });
  it.each([
    ["two statements", "SELECT 1; DROP TABLE x"],
    ["a comment hiding a second one", "SELECT 1 /* */; SELECT 2"],
    ["ATTACH", "ATTACH 'x.db' AS x"],
    ["COPY", "COPY r_1 TO '/tmp/out.csv'"],
    ["PRAGMA", "PRAGMA database_list"],
    ["INSTALL", "INSTALL httpfs"],
    ["CREATE", "CREATE TABLE x AS SELECT 1"],
    ["read_csv", "SELECT * FROM read_csv('/etc/passwd')"],
    ["a file path as a table", "SELECT * FROM '/etc/passwd'"],
    ["glob", "SELECT * FROM glob('*')"],
    ["getenv", "SELECT getenv('HOME')"],
    ["another table", "SELECT * FROM duckdb_settings()"],
    ["an unknown table", "SELECT * FROM d_x"],
    ["another schema", "SELECT * FROM information_schema.tables"],
    ["a function in a subquery", "SELECT (SELECT getenv('HOME'))"],
  ])("refuses %s", async (_, sql) => {
    await expect(ok(sql)).rejects.toThrow();
  });
  it("caps the rows read back", async () => {
    const data = d.functions.results.all().find((r) => r.kind === "data" && r.rows > 1)!;
    expect(await guardedRows(d.engine.connection, `SELECT * FROM ${data.ref}`, 1)).toHaveLength(1);
  });
});

describe("shape filter (D4.6): no value leaves through a result, at level 0", () => {
  it("runs every function and pipeline; no cell value appears in any shape", async () => {
    const shapes: Shape[] = [];
    const call = async (fn: string, p: Record<string, unknown>) => {
      const out = await d.functions.call(fn, p, { approvedBy: "test" });
      if (out.status === "ok") shapes.push(out.shape);
      return out.status === "ok" ? out.result : undefined;
    };
    const f = await call("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" });
    const g = await call("group_by", { table: "sales.csv", by: "region" });
    const a1 = await call("aggregate", { table: "sales.csv", column: "revenue", fn: "sum" });
    const a2 = await call("aggregate", { table: f!.ref, column: "revenue", fn: "sum" });
    for (const [fn, p] of [
      ["list_tables", {}], ["read_columns", { table: "sales.csv" }], ["column_has_value", { table: "sales.csv", column: "region", value: "North" }],
      ["select", { table: "sales.csv", columns: "region" }], ["sort", { table: "sales.csv", column: "revenue" }], ["limit", { table: "sales.csv", n: 1 }],
      ["aggregate", { table: g!.ref, column: "revenue", fn: "max" }], ["distinct_count", { table: "sales.csv", column: "region" }],
      ["compare_columns", { a: "sales.csv", b: "targets.csv" }], ["join", { left: "sales.csv", right: "targets.csv", on: "region" }],
      ["union", { a: "sales.csv", b: "sales.csv" }], ["rename_column", { table: "sales.csv", from: "units", to: "n" }],
      ["cast_type", { table: "sales.csv", column: "units", to: "text" }], ["derive_column", { table: "sales.csv", name: "p", expr: "revenue / units" }],
      ["diff", { a: a1!.ref, b: a2!.ref }], ["save_table", { table: f!.ref, name: "north" }], ["insert_result_into_note", { result: f!.ref, note: "q3-review" }],
      ["cite_cells", { table: "sales.csv", range: "A1:D6" }], ["find_highest", { table: "sales.csv", column: "revenue", n: 2 }],
      ["totals_by", { table: "sales.csv", group: "region", value: "revenue" }], ["dedupe", { table: "sales.csv" }],
      ["compare_periods", { table: "sales.csv", date: "date", value: "revenue", from1: "2024-02-01", to1: "2024-02-29", from2: "2024-03-01", to2: "2024-03-31" }],
    ] as [string, Record<string, unknown>][]) await call(fn, p);
    expect(shapes.length).toBeGreaterThanOrEqual(24);

    // Every value in the files, and every total computed from them.
    const values = new Set(["North", "South", "East", "2024-02-03", "2024-02-17", "2024-03-02", "2024-03-15", "2024-03-20", "2024-02-25",
      "500", "200", "700", "100", "1000", "400", "300", "1200", "1700", "283.3333333333333", "100.0"]);
    const leaks: string[] = [];
    const scan = (v: unknown, path: string) => {
      if (typeof v === "string" && values.has(v)) leaks.push(`${path}=${v}`);
      else if (typeof v === "number" && v >= 100 && values.has(String(v))) leaks.push(`${path}=${v}`);
      else if (Array.isArray(v)) v.forEach((x, i) => scan(x, `${path}[${i}]`));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) scan(x, `${path}.${k}`);
    };
    shapes.forEach((s, i) => scan(s, `shape${i}`));
    expect(leaks).toEqual([]);
    // And the shapes say what they should.
    expect(shapes.find((s) => s.columns.includes("revenue:integer") && s.rows === 2)).toBeTruthy();
  });
  it("rebuilds meta from a fixed list, so a value slipped into it can't pass", () => {
    const sneaky: ResultInfo = { ref: "r_9", kind: "meta", rows: 0, columns: [], sources: [], fn: "column_has_value", createdAt: "", meta: { exists: true, sample: "North" } };
    expect(d.functions.toShape.call({ results: { get: () => sneaky } } as never, "r_9")).toEqual({ ref: "r_9", rows: 0, columns: [], meta: { exists: true } });
  });
});

describe("writing find_highest in the CISC tab (K4 · Done when)", () => {
  const code = (name: string, body = 'return lib.result(`SELECT * FROM ${t.name} ORDER BY ${lib.q(c.name)} DESC LIMIT ${Math.floor(Number(input.n))}`);') => `/**
 * The n rows with the highest value in a number column.
 * @param {table} table The table.
 * @param {column of table} column The number column to rank by.
 * @param {number} n How many rows.
 * @returns A table of n rows, highest first.
 */
function ${name}(input, lib) {
  const t = lib.table(input.table);
  const c = lib.column(t, input.column);
  if (c.type !== "integer" && c.type !== "decimal") lib.stop("That column is not a number column.");
  ${body}
}`;
  const put = (id: string, body: object) => d.app.inject({ method: "PUT", url: `/api/functions/${id}/draft`, payload: body });
  const post = (url: string, payload: object = {}) => d.app.inject({ method: "POST", url, payload });

  it("draft → test on sales.csv → validate → in the list as the active version", async () => {
    PLAN["Which row of sales.csv has the highest revenue?"] = [["read_columns", { table: "sales.csv" }], ["find_highest", { table: "sales.csv", column: "revenue", n: 1 }]];
    const tests = [{ name: "highest revenue", request: "Which row of sales.csv has the highest revenue?", expect: { rows: 1 } }];
    const draft = await put("find_highest", { code: code("find_highest"), tests });
    expect(draft.statusCode).toBe(200);
    expect(draft.json()).toMatchObject({ version: 2, status: "draft", effect: "compute", params: [{ name: "table", type: "table" }, { name: "column", type: "column", of: "table" }, { name: "n", type: "number" }] });
    const tried = (await post("/api/functions/find_highest/call", { params: { table: "sales.csv", column: "revenue", n: 2 }, draft: true, approve: true })).json();
    expect(tried).toMatchObject({ status: "ok", shape: { rows: 2 } });
    const ran = (await post("/api/functions/find_highest/tests", { draft: true })).json();
    expect(ran).toEqual([expect.objectContaining({ name: "highest revenue", pass: true, message: "Used find_highest: 1 row · date, region, revenue, units." })]);
    expect(ran[0].run.steps.map((x: { fn: string; draft: boolean; version: number }) => [x.fn, x.draft, x.version])).toEqual([["read_columns", false, 1], ["find_highest", true, 2]]);
    expect(ran[0].run.answer).toBe("Done: the answer is in the last result.");
    expect((await post("/api/functions/find_highest/validate")).statusCode).toBe(200);
    const list = (await d.app.inject({ method: "GET", url: "/api/functions" })).json() as { id: string; active: { version: number; status: string }; versions: { version: number }[] }[];
    const fh = list.find((e) => e.id === "find_highest")!;
    expect(fh.active).toMatchObject({ version: 2, status: "validated" });
    expect(fh.versions.map((x) => x.version)).toEqual([1, 2]);
    await post("/api/functions/find_highest/restore", { version: 1 });
    expect(d.functions.registry.active("find_highest")?.version).toBe(1);
  });

  it("refuses to validate without tests, or with a failing one", async () => {
    await put("top_rows", { code: code("top_rows"), tests: [] });
    expect((await post("/api/functions/top_rows/validate")).json()).toMatchObject({ error: "Add at least one test before validating." });
    PLAN["Top revenue row of sales.csv"] = [["top_rows", { table: "sales.csv", column: "revenue", n: 1 }]];
    PLAN["Sort sales.csv by revenue"] = [["sort", { table: "sales.csv", column: "revenue" }]];
    await put("top_rows", { code: code("top_rows"), tests: [{ name: "wrong", request: "Top revenue row of sales.csv", expect: { rows: 5 } }] });
    const r = await post("/api/functions/top_rows/validate");
    expect(r.statusCode).toBe(409);
    expect(r.json().tests[0]).toMatchObject({ pass: false, message: "top_rows gave 1 row, expected 5." });
    // The agent did the task another way: the function wasn't used, so the test fails.
    await put("top_rows", { code: code("top_rows"), tests: [{ name: "not used", request: "Sort sales.csv by revenue", expect: {} }] });
    expect((await post("/api/functions/top_rows/validate")).json().tests[0]).toMatchObject({ pass: false, message: "The agent didn't use top_rows (it used sort)." });
    expect(d.functions.registry.active("top_rows")).toBeUndefined();
  });

  it("refuses code that doesn't read, with reasons", async () => {
    expect((await put("broken", { code: code("broken", "return (;"), tests: [] })).json().error).toMatch(/doesn't read/);
    expect((await put("other_name", { code: code("broken"), tests: [] })).json().error).toBe("The code's function is called broken, not other_name.");
    expect((await put("sort", { code: code("sort"), tests: [] })).json().error).toContain("built-in RISC");
    expect((await put("nodoc", { code: "function nodoc(input, lib) { return 1 }", tests: [] })).json().error).toContain("/** … */");
  });
});

describe("versions saved before CISC were code", () => {
  it("are dropped on load; the built-in version is used again", async () => {
    const { writeFile: wf, mkdir: mk } = await import("node:fs/promises");
    const { Registry } = await import("./registry");
    const dir = join(root, "old-registry");
    await mk(dir, { recursive: true });
    await wf(join(dir, "find_highest.json"), JSON.stringify({ id: "find_highest", active: 2, versions: [{ id: "find_highest", version: 2, status: "validated", recipe: { steps: [], guards: [], output: "x" }, tests: [], params: [] }] }));
    await wf(join(dir, "old_only.json"), JSON.stringify({ id: "old_only", active: 1, versions: [{ id: "old_only", version: 1, status: "validated", recipe: { steps: [], guards: [], output: "x" }, tests: [], params: [] }] }));
    const reg = new Registry(dir);
    await reg.load();
    expect(reg.active("find_highest")?.version).toBe(1);
    expect(reg.list().map((e) => e.id)).not.toContain("old_only");
  });
});

describe("the CISC sandbox: code gets lib and nothing else", () => {
  const run = async (body: string, input: Record<string, unknown> = {}, timeMs?: number) => {
    const { runCiscCode } = await import("./sandbox");
    const code = `/**\n * Test.\n */\nfunction probe(input, lib) {\n${body}\n}`;
    try { return await runCiscCode(code, input, d.functions.ctx(), { timeMs }); } catch (e) { return { error: (e as Error).message }; }
  };
  it("has no files, network, modules or host process", async () => {
    for (const thing of ["require('fs')", "process.env", "fetch('http://x')", "import('fs')", "XMLHttpRequest", "Deno", "Bun"]) {
      const out = await run(`return ${thing};`);
      expect(out, thing).toHaveProperty("error");
    }
    expect(await run("return typeof require + typeof process + typeof fetch + typeof globalThis.std + typeof globalThis.os;")).toMatchObject({ error: "A CISC function returns a result: the handle from lib.result or a step (r_12)." });
  });
  it("is stopped when it runs too long or uses too much memory", async () => {
    expect(await run("while (true) {}", {}, 500)).toEqual({ error: "The function took too long and was stopped." });
    expect(await run("const a = []; while (true) a.push('x'.repeat(1e6));", {}, 1500)).toMatchObject({ error: expect.stringMatching(/too much memory|took too long/) });
  });
  it("every query still passes the SQL guard", async () => {
    expect(await run("return lib.result(\"SELECT * FROM read_csv('/etc/passwd')\");")).toEqual({ error: "Table functions are not allowed." });
    expect(await run("lib.read(\"SELECT getenv('HOME')\"); return 'r_1';")).toEqual({ error: "The function getenv is not allowed." });
  });
  it("can't hand values back: only a result handle leaves", async () => {
    expect(await run("const t = lib.table('sales.csv'); return lib.read(`SELECT region FROM ${t.name}`);")).toEqual({ error: "A CISC function returns a result: the handle from lib.result or a step (r_12)." });
  });
  it("replacing a saved table inside the code needs a person's approval", async () => {
    const t = await run("const t = lib.table('sales.csv'); const r = lib.result(`SELECT * FROM ${t.name}`); lib.save(r, 'kept once'); return r;");
    expect(t).toHaveProperty("result");
    expect(await run("const t = lib.table('sales.csv'); const r = lib.result(`SELECT * FROM ${t.name}`); lib.save(r, 'kept once'); return r;")).toEqual({ error: "Replacing the saved table kept once is protected: run it again and approve it." });
  });
});

describe("RISC functions added in the studio: acceptance criteria", () => {
  const code = (id: string, body: string, effect = "compute") => `/**\n * Rows above a minimum.\n * @param {table} table The table.\n * @param {column of table} column A number column.\n * @param {number} min The minimum.\n * @returns The rows above it.\n * @effect ${effect}\n */\nfunction ${id}(input, lib) {\n${body}\n}`;
  const above = "  const t = lib.table(input.table); const c = lib.column(t, input.column);\n  return lib.result(`SELECT * FROM ${t.name} WHERE ${lib.q(c.name)} > ?`, [Number(input.min)]);";
  const test = { name: "two rows", request: "Rows of sales.csv with revenue above 400", expect: { rows: 2 } };
  // Each function under test is asked the same request; the script calls that function.
  const plan = (id: string) => { PLAN[test.request] = [[id, { table: "sales.csv", column: "revenue", min: 400 }]]; };

  it("a one-step function with passing tests is validated, listed as RISC and called like a built-in", async () => {
    plan("rows_above");
    await d.functions.registry.saveDraft("rows_above", { tier: "risc", code: code("rows_above", above), tests: [test] });
    const v = await d.functions.validate("rows_above");
    expect(v.tests.every((t) => t.pass)).toBe(true);
    expect(d.functions.registry.entry("rows_above")).toMatchObject({ tier: "risc", builtIn: false, active: { version: 1 } });
    const out = await d.functions.call("rows_above", { table: "sales.csv", column: "revenue", min: 400 }, { approvedBy: "test" });
    expect(out).toMatchObject({ status: "ok", result: { rows: 2 } });
    expect((out as { executed: { sql: string }[] }).executed[0].sql).toContain("WHERE \"revenue\" > ?");
  });
  it("is one step: one kept result, no other functions, no saving", async () => {
    const one = async (id: string, body: string) => {
      plan(id);
      await d.functions.registry.saveDraft(id, { tier: "risc", code: code(id, body), tests: [test] });
      await expect(d.functions.validate(id)).rejects.toThrow("every test passes");
      return d.functions.lastValidation[0].message.replace(`${id} was used but didn't succeed: `, "").replace(/\.$/, "");
    };
    expect(await one("two_results", "  const t = lib.table(input.table); lib.result(`SELECT * FROM ${t.name}`); return lib.result(`SELECT * FROM ${t.name}`);")).toBe("A RISC function is one step: it keeps one result (lib.result once)");
    expect(await one("calls_sort", "  return lib.risc.sort({ table: input.table, column: input.column });")).toBe("A RISC function is one step: it can't call other functions (a CISC function can)");
    expect(await one("saves", "  const t = lib.table(input.table); const r = lib.result(`SELECT * FROM ${t.name}`); lib.save(r, 'x'); return r;")).toBe("A RISC function is one step: it can't save a table (a CISC function can)");
    expect(await one("gives_values", "  const t = lib.table(input.table); return lib.read(`SELECT * FROM ${t.name}`);")).toBe("A RISC function returns a result: the handle from lib.result (r_12)");
  });
  it("needs a test, reads or computes only, and a name of its own", async () => {
    await d.functions.registry.saveDraft("no_tests", { tier: "risc", code: code("no_tests", above), tests: [] });
    await expect(d.functions.validate("no_tests")).rejects.toThrow("at least one test");
    await expect(d.functions.registry.saveDraft("writes", { tier: "risc", code: code("writes", above, "write"), tests: [test] })).rejects.toThrow("reads or computes");
    await expect(d.functions.registry.saveDraft("sort", { tier: "risc", code: code("sort", above), tests: [test] })).rejects.toThrow("built-in RISC");
    await expect(d.functions.registry.saveDraft("find_highest", { tier: "risc", code: code("find_highest", above), tests: [test] })).rejects.toThrow("already a CISC function");
  });
  it("is quick: a test over 1 s is refused", async () => {
    plan("slow_one");
    await d.functions.registry.saveDraft("slow_one", { tier: "risc", code: code("slow_one", "  const e = Date.now(); while (Date.now() - e < 1200) {}\n" + above), tests: [test] });
    await expect(d.functions.validate("slow_one")).rejects.toThrow("each call runs in under 1 s");
    expect(d.functions.registry.entry("slow_one")?.active).toBeNull();
  });
});

describe("a call through permissions, into the log (D4.7, D4.8)", () => {
  it("default mode: reads run, computing asks, approval runs it, a deny blocks", async () => {
    expect(await d.functions.call("read_columns", { table: "sales.csv" })).toMatchObject({ status: "ok", decision: { decision: "allow", reason: "Reads need no approval." } });
    expect(await d.functions.call("sort", { table: "sales.csv", column: "revenue" })).toMatchObject({ status: "needs_approval" });
    expect(await d.functions.call("sort", { table: "sales.csv", column: "revenue" }, { approvedBy: "you, in the Studio" })).toMatchObject({ status: "ok" });
    await mkdir(join(root, ".djari"), { recursive: true });
    await writeFile(join(root, ".djari", "settings.json"), JSON.stringify({ permissions: { deny: ["read_columns(file:files/sales.csv)"], allow: ["sort(table:sales)"] } }));
    expect(await d.functions.call("read_columns", { table: "sales.csv" })).toMatchObject({ status: "denied", decision: { rule: { raw: "read_columns(file:files/sales.csv)", source: ".djari/settings.json" } } });
    expect(await d.functions.call("read_columns", { table: "targets.csv" })).toMatchObject({ status: "ok" });
    expect(await d.functions.call("sort", { table: "sales.csv", column: "revenue" })).toMatchObject({ status: "ok", decision: { decision: "allow" } });
    // A result made from sales.csv is still sales.csv for `file:` rules.
    const r = await run("filter", { table: "sales.csv", column: "region", op: "eq", value: "North" });
    expect(await d.functions.call("read_columns", { table: r.ref })).toMatchObject({ status: "denied" });
    const log = await d.functions.log.recent(20);
    expect(log[0]).toMatchObject({ fn: "read_columns", status: "denied", mode: "default", approvedBy: null });
    expect(log.find((e) => e.fn === "sort" && e.status === "ok")).toMatchObject({ approvedBy: "rule: sort(table:sales) (.djari/settings.json)" });
    expect(log.find((e) => e.approvedBy === "you, in the Studio")).toMatchObject({ fn: "sort", params: { table: "sales.csv", column: "revenue" }, result: { rows: 6 } });
    await rm(join(root, ".djari", "settings.json"));
  });
  it("replacing a saved table is protected: it asks even with an allow rule, and bypass mode doesn't skip it", async () => {
    await writeFile(join(root, ".djari", "settings.local.json"), JSON.stringify({ permissions: { allow: ["save_table"] } }));
    const t = await run("filter", { table: "sales.csv", column: "region", op: "eq", value: "South" });
    expect(await d.functions.call("save_table", { table: t.ref, name: "brand new" })).toMatchObject({ status: "ok" });
    expect(await d.functions.call("save_table", { table: t.ref, name: "brand new" })).toMatchObject({ status: "needs_approval", decision: { protected: ["replace the saved table brand new"] } });
    expect(await d.functions.call("save_table", { table: t.ref, name: "brand new" }, { mode: "bypassPermissions" })).toMatchObject({ status: "needs_approval" });
    expect(await d.functions.call("save_table", { table: t.ref, name: "brand new" }, { mode: "dontAsk" })).toMatchObject({ status: "denied" });
    await rm(join(root, ".djari", "settings.local.json"));
  });
});

describe("the agent (D4.12 chat tests): data-blind, step by step", () => {
  it("the model gets names, types, counts and shapes, never a value", async () => {
    SEEN.length = 0;
    PLAN["Total revenue per area, please"] = [["read_columns", { table: "sales.csv" }], ["totals_by", { table: "sales.csv", group: "region", value: "revenue" }], ["filter", { table: "r_999", column: "region", op: "eq", value: "x" }]];
    const run = await d.functions.agent("Total revenue per area, please");
    expect(run.steps.map((s) => [s.fn, s.status])).toEqual([["read_columns", "ok"], ["totals_by", "ok"], ["filter", "error"]]);
    expect(run.steps[1]).toMatchObject({ shape: { rows: 3, columns: ["region:text", "revenue:integer"] } });
    expect(run.steps[1].executed?.[0].sql).toContain("GROUP BY");
    const sent = JSON.stringify(SEEN);
    expect(sent).toContain("sales.csv (6 rows): date (date), region (text), revenue (integer), units (integer)");
    for (const value of ["North", "South", "East", "2024-0", "1200", "700"]) expect(sent, value).not.toContain(value);
  });
  it("streams each step over HTTP, then the whole run", async () => {
    PLAN["Sort it"] = [["sort", { table: "sales.csv", column: "revenue" }]];
    const r = await d.app.inject({ method: "POST", url: "/api/agent/run", payload: { request: "Sort it" } });
    const lines = r.body.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(["start", "step", "step", "answer", "done"]);
    expect(lines[1].step.status).toBe("running");
    expect(lines[2].step).toMatchObject({ fn: "sort", status: "ok", shape: { rows: 6 } });
    expect(lines[4].run.answer).toBe("Done: the answer is in the last result.");
    expect((await d.app.inject({ method: "GET", url: "/api/agent" })).json()).toEqual({ model: "scripted", ready: true });
  });
  it("without a model it says what to set", async () => {
    const m = d.functions.model;
    d.functions.model = null;
    try {
      expect((await d.app.inject({ method: "POST", url: "/api/agent/run", payload: { request: "x" } })).json().error).toContain("DJARI_MODEL_KEY");
    } finally { d.functions.model = m; }
  });
});
