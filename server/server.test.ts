// @vitest-environment node
// K2 end to end on the local server: files in → queue → readers → engine →
// schema records and the rows API. Uses the fixtures from scripts/make-fixtures.ts.
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FileRecord, RowsResult, TableSchema } from "../shared/types";
import { createServer, type Djari } from "./app";

const FIX = join(import.meta.dirname, "..", "fixtures");
const SMALL = ["bom-semicolon.csv", "quoted-newlines.csv", "cp1252.tsv", "utf16.csv", "no-header.csv", "budget.xlsx", "dates-1904.xlsx"];

let root: string;
let d: Djari | null = null;

async function start(files: string[] = SMALL, opts = {}) {
  await mkdir(join(root, "files"), { recursive: true });
  for (const f of files) await copyFile(join(FIX, f), join(root, "files", f));
  d = await createServer(root, { syncMs: 0, ...opts });
  await d.queue.idle();
  return d;
}
const byName = (name: string) => d!.ws.list().find((f) => f.name === name)!;
const table = (file: string, n = 0): TableSchema => byName(file).tables[n];
const post = async (url: string, payload: object) => {
  const r = await d!.app.inject({ method: "POST", url, payload });
  return { status: r.statusCode, body: r.json() };
};
const rows = async (t: TableSchema, q: object) => (await post(`/api/tables/${t.tableId}/rows`, q)).body as RowsResult;
const sql = async (q: string) => (await d!.engine.connection.runAndReadAll(q)).getRowObjectsJson();

function multipart(name: string, data: Buffer) {
  const boundary = "----djari" + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}
const upload = async (name: string, data: Buffer) => {
  const r = await d!.app.inject({ method: "POST", url: "/api/files", ...multipart(name, data) });
  return { status: r.statusCode, body: r.json() };
};

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "djari-")); });
afterEach(async () => { await d?.app.close(); d = null; await rm(root, { recursive: true, force: true }); });

describe("ingest (D2.1–D2.8)", () => {
  it("reads every fixture into tables with the right types", async () => {
    await start();
    expect(d!.ws.list().map((f) => [f.name, f.status])).toEqual(expect.arrayContaining(SMALL.map((n) => [n, "ready"])));
    expect(table("bom-semicolon.csv").columns).toEqual([
      { name: "Région", type: "text" }, { name: "Montant", type: "decimal" }, { name: "Date", type: "date" }, { name: "Commentaire", type: "text" },
    ]);
    expect(table("bom-semicolon.csv").rowCount).toBe(4);
    expect(table("quoted-newlines.csv").columns.map((c) => c.type)).toEqual(["text", "text", "text", "decimal", "boolean"]);
    expect(table("cp1252.tsv").columns.map((c) => c.type)).toEqual(["text", "decimal"]);
    expect(table("utf16.csv").columns).toEqual([{ name: "city", type: "text" }, { name: "pop", type: "integer" }]);
    expect(table("no-header.csv").columns.map((c) => c.name)).toEqual(["column_1", "column_2", "column_3"]);
    expect(table("no-header.csv").rowCount).toBe(3);
    expect(byName("bom-semicolon.csv").readAs).toMatchObject({ encoding: "utf-8 (with BOM)", delimiter: "semicolon", header: "first row" });
  });

  it("XLSX: one table per block of each visible sheet", async () => {
    await start(["budget.xlsx", "dates-1904.xlsx"]);
    const b = byName("budget.xlsx");
    expect(b.tables.map((t) => [t.name, t.sheet, t.rowCount])).toEqual([
      ["budget.xlsx · Q3", "Q3", 4],
      ["budget.xlsx · Q3 (2)", "Q3", 2],
    ]);
    expect(b.tables[0].columns).toEqual([
      { name: "Region", type: "text" }, { name: "Units", type: "integer" }, { name: "Price", type: "decimal" }, { name: "Total", type: "decimal" },
    ]);
    const days = await sql(`SELECT CAST("Day" AS VARCHAR) AS d FROM t_${table("dates-1904.xlsx").tableId}`);
    expect(days.map((r) => r.d)).toEqual(["2024-03-15", "2024-03-16", "2023-12-31"]);
  });

  it("keeps the original string beside the parsed value (D2.6, D2.8)", async () => {
    await start(["bom-semicolon.csv"]);
    const id = table("bom-semicolon.csv").tableId;
    expect(await sql(`SELECT sum("Montant") AS s FROM t_${id}`)).toEqual([{ s: 1322.9 }]);
    expect((await sql(`SELECT "Montant" AS m FROM t_${id}_raw`)).map((r) => r.m)).toEqual(["1.234,50", "99,90", "-12,00", "0,5"]);
    expect((await sql(`SELECT CAST("Date" AS VARCHAR) AS d FROM t_${id} LIMIT 1`))[0].d).toBe("2024-03-25");
  });

  it("the schema record holds no cell value (D2.7, P1)", async () => {
    await start();
    const text = JSON.stringify(d!.ws.list().flatMap((f) => f.tables));
    for (const value of ["Nord", "1.234,50", "bonjour", "Smith", "00101", "Café", "Rabat", "577827", "North", "July", "1,200", "2024-03-15", "secret"]) {
      expect(text).not.toContain(value);
    }
  });

  it("a file copied into files/ by hand is found and read; a removed one is marked missing", async () => {
    await start(["utf16.csv"]);
    await d!.app.close();
    await copyFile(join(FIX, "cp1252.tsv"), join(root, "files", "cp1252.tsv"));
    await rm(join(root, "files", "utf16.csv"));
    d = await createServer(root);
    await d.queue.idle();
    expect(d.ws.list().map((f) => [f.name, f.status]).sort()).toEqual([["cp1252.tsv", "ready"], ["utf16.csv", "missing"]]);
  });

  it("live sync: a file saved over is read again with the same id; a removed one goes missing, comes back, or is removed", async () => {
    await start(["bom-semicolon.csv"]);
    const before = { ...byName("bom-semicolon.csv"), tables: [...byName("bom-semicolon.csv").tables.map((t) => ({ ...t }))] };
    const path = join(root, "files", "bom-semicolon.csv");
    const original = await readFile(path);
    // A file saved over in place (a new row), noticed once it stops changing.
    await writeFile(path, Buffer.concat([original, Buffer.from("\nZ;1;2;3;4\n")]));
    await d!.sync();
    expect(byName("bom-semicolon.csv").status).toBe("ready");
    await d!.sync();
    await d!.queue.idle();
    const after = byName("bom-semicolon.csv");
    expect(after.id).toBe(before.id);
    expect(after.sha256).not.toBe(before.sha256);
    expect(after.tables[0].rowCount).toBeGreaterThan(before.tables[0].rowCount);
    // Removed: missing, tables still there; the same bytes back: ready again.
    const changed = await readFile(path);
    await rm(path);
    await d!.sync();
    expect(byName("bom-semicolon.csv")).toMatchObject({ status: "missing" });
    expect(byName("bom-semicolon.csv").tables.length).toBe(1);
    await writeFile(path, changed);
    await d!.sync(); await d!.sync();
    expect(byName("bom-semicolon.csv").status).toBe("ready");
    // Missing again, then taken off the list.
    await rm(path);
    await d!.sync();
    expect((await d!.app.inject({ method: "DELETE", url: `/api/files/${before.id}` })).statusCode).toBe(200);
    expect(d!.ws.list()).toEqual([]);
    expect((await d!.app.inject({ method: "DELETE", url: `/api/files/${before.id}` })).statusCode).toBe(404);
  });

  it("delete from the app moves the file to .trash/; restore brings it back; rename and replace keep the id", async () => {
    await start(["bom-semicolon.csv", "cp1252.tsv"]);
    const f = byName("bom-semicolon.csv");
    // Rename: same ending, no clash, no folders.
    const put = async (id: string, name: string) => d!.app.inject({ method: "PUT", url: `/api/files/${id}/name`, payload: { name } });
    expect((await put(f.id, "bom-semicolon.txt")).statusCode).toBe(400);
    expect((await put(f.id, "cp1252.tsv")).statusCode).toBe(400);
    expect((await put(f.id, "../evil.csv")).statusCode).toBe(200);
    expect(byName("evil.csv").id).toBe(f.id);
    expect(await readFile(join(root, "files", "evil.csv"))).toEqual(await readFile(join(FIX, "bom-semicolon.csv")));
    // What depends on it.
    expect((await d!.app.inject({ url: `/api/files/${f.id}/uses` })).json()).toEqual({ notes: [], tables: [] });
    // Delete → trash → restore.
    expect((await d!.app.inject({ method: "DELETE", url: `/api/files/${f.id}` })).statusCode).toBe(200);
    expect(d!.ws.list().map((x) => x.name)).toEqual(["cp1252.tsv"]);
    const trash = (await d!.app.inject({ url: "/api/trash" })).json() as { id: string; name: string }[];
    expect(trash.map((t) => t.name)).toEqual(["evil.csv"]);
    const back = await d!.app.inject({ method: "POST", url: "/api/trash/restore", payload: { id: trash[0].id } });
    expect(back.statusCode).toBe(200);
    await d!.queue.idle();
    expect(byName("evil.csv").status).toBe("ready");
    expect((await d!.app.inject({ url: "/api/trash" })).json()).toEqual([]);
    expect((await d!.app.inject({ method: "DELETE", url: "/api/files/nope" })).statusCode).toBe(404);
  });

  it("replace puts new bytes under the same name and id and reads them again", async () => {
    await start(["bom-semicolon.csv"]);
    const f = { ...byName("bom-semicolon.csv") };
    const m = multipart("other.csv", Buffer.from("a,b\n1,2\n3,4\n5,6\n"));
    const r = await d!.app.inject({ method: "POST", url: `/api/files/${f.id}/replace`, ...m });
    expect(r.statusCode).toBe(200);
    await d!.queue.idle();
    const now = byName("bom-semicolon.csv");
    expect(now.id).toBe(f.id);
    expect(now.tables[0].rowCount).toBe(3);
    const bad = multipart("book.xlsx", Buffer.from("x"));
    expect((await d!.app.inject({ method: "POST", url: `/api/files/${f.id}/replace`, ...bad })).statusCode).toBe(400);
  });

  it("exports/ exists from the start and is listed", async () => {
    await start([]);
    expect((await d!.app.inject({ url: "/api/exports" })).json()).toEqual([]);
    await writeFile(join(root, "exports", "a.csv"), "x");
    expect(((await d!.app.inject({ url: "/api/exports" })).json() as { name: string }[]).map((e) => e.name)).toEqual(["a.csv"]);
  });

  it("everything comes back after .index/ is deleted", async () => {
    await start(["bom-semicolon.csv"]);
    await d!.app.close();
    await rm(join(root, ".index"), { recursive: true });
    d = await createServer(root);
    await d.queue.idle();
    expect(table("bom-semicolon.csv").rowCount).toBe(4);
  });

  it("a kept table survives deleting .index/ (it is also in tables/)", async () => {
    await start(["bom-semicolon.csv"]);
    const r = await d!.functions.results.fromSelect(`SELECT * FROM t_${table("bom-semicolon.csv").tableId}`, [], { fn: "test", sources: ["files/bom-semicolon.csv"] });
    await d!.functions.results.save(r.ref, "My kept: table/1");
    expect((await readdir(join(root, "tables"))).sort()).toEqual(["My kept_ table_1.csv", "My kept_ table_1.json"]);
    await d!.app.close();
    await rm(join(root, ".index"), { recursive: true });
    d = await createServer(root, { syncMs: 0 });
    await d.queue.idle();
    const back = d.functions.results.saved("My kept: table/1")!;
    expect(back).toMatchObject({ rows: r.rows, kind: "data" });
    expect((await d.functions.results.rows(back.ref, 0, 10)).rows.length).toBe(r.rows);
    // Only the database lost: the registry survives, the table is read back under its own ref.
    await d.app.close();
    await rm(join(root, ".index", "tables.duckdb"));
    d = await createServer(root, { syncMs: 0 });
    await d.queue.idle();
    expect((await d.functions.results.rows(d.functions.results.saved("My kept: table/1")!.ref, 0, 10)).rows.length).toBe(r.rows);
  });

  it("the originals are never changed (C3)", async () => {
    await start(["bom-semicolon.csv"]);
    expect(await readFile(join(root, "files", "bom-semicolon.csv"))).toEqual(await readFile(join(FIX, "bom-semicolon.csv")));
  });
});

describe("job queue (D2.3)", () => {
  it("a broken file fails with a plain message; retry runs it again", async () => {
    await mkdir(join(root, "files"), { recursive: true });
    await writeFile(join(root, "files", "broken.xlsx"), Buffer.from("not a zip at all"));
    await start([]);
    const f = byName("broken.xlsx");
    expect(f.status).toBe("failed");
    expect(f.error).toMatch(/isn't a workbook/);
    const r = await post(`/api/files/${f.id}/retry`, {});
    expect(r.status).toBe(200);
    await d!.queue.idle();
    expect(byName("broken.xlsx")).toMatchObject({ status: "failed", attempts: 2 });
    expect((await post(`/api/files/${byName("broken.xlsx").id}/retry`, {})).status).toBe(200);
    await d!.queue.idle();
  });

  it("only a failed file can be retried", async () => {
    await start(["utf16.csv"]);
    expect((await post(`/api/files/${byName("utf16.csv").id}/retry`, {})).status).toBe(409);
  });

  it("a file left processing by a stop is read again after a restart", async () => {
    await start(["utf16.csv"]);
    await d!.app.close();
    const reg = join(root, ".index", "registry.json");
    const list: FileRecord[] = JSON.parse(await readFile(reg, "utf8"));
    list[0].status = "processing";
    list[0].tables = [];
    await writeFile(reg, JSON.stringify(list));
    d = await createServer(root);
    await d.queue.idle();
    expect(byName("utf16.csv")).toMatchObject({ status: "ready", attempts: 2 });
    expect(table("utf16.csv").rowCount).toBe(2);
  });
});

describe("upload (D2.2)", () => {
  it("stores the upload, reads it, and gives back the same record for the same bytes", async () => {
    await start([]);
    const data = await readFile(join(FIX, "utf16.csv"));
    const a = await upload("cities.csv", data);
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ name: "cities.csv", kind: "csv", duplicate: false });
    expect(["queued", "processing"]).toContain(a.body.status); // the queue may have started already
    await d!.queue.idle();
    const b = await upload("again.csv", data);
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ id: a.body.id, name: "cities.csv", duplicate: true });
    const c = await upload("cities.csv", Buffer.from("x,y\n1,2\n"));
    expect(c.body.name).toBe("cities (2).csv");
  });

  it("refuses files that aren't tables, and files over the limit (C1)", async () => {
    await start([], { maxFileBytes: 1024 });
    expect((await upload("paper.pdf", Buffer.from("%PDF"))).status).toBe(415);
    const big = await upload("big.csv", Buffer.alloc(4096, 0x61));
    expect(big.status).toBe(413);
    expect(big.body.error).toMatch(/larger than .* the limit for one file/);
    expect(d!.ws.list()).toEqual([]);
  });
});

describe("rows API (D2.9)", () => {
  it("pages, sorts and filters", async () => {
    await start(["bom-semicolon.csv"]);
    const t = table("bom-semicolon.csv");
    const all = await rows(t, {});
    expect(all.total).toBe(4);
    expect(all.rows[0]).toEqual(["Nord", "1.234,50", "25/03/2024", "simple"]);
    expect(all.rows[3][3]).toBeNull(); // an empty cell
    const sorted = await rows(t, { sort: [{ column: "Montant", dir: "asc" }] });
    expect(sorted.rows.map((r) => r[0])).toEqual(["Est", "Ouest", "Sud", "Nord"]);
    const page = await rows(t, { sort: [{ column: "Date", dir: "desc" }], offset: 1, limit: 2 });
    expect(page).toMatchObject({ total: 4, offset: 1 });
    expect(page.rows.map((r) => r[0])).toEqual(["Est", "Sud"]);
    const f = await rows(t, { filter: { and: [{ column: "Montant", op: "gt", value: 0 }, { not: { column: "Région", op: "eq", value: "Nord" } }] } });
    expect(f.rows.map((r) => r[0])).toEqual(["Sud", "Ouest"]);
    expect((await rows(t, { filter: { column: "Commentaire", op: "contains", value: "LIGNES" } })).total).toBe(1);
    expect((await rows(t, { filter: { column: "Commentaire", op: "is_empty" } })).total).toBe(1);
    expect((await rows(t, { filter: { column: "Date", op: "ge", value: "2024-04-01" } })).total).toBe(3);
    expect((await rows(t, { filter: { or: [{ column: "Région", op: "starts_with", value: "N" }, { column: "Région", op: "ends_with", value: "st" }] } })).total).toBe(3); // Nord, Est, Ouest
  });

  it("treats every value as data, and refuses unknown columns", async () => {
    await start(["bom-semicolon.csv"]);
    const t = table("bom-semicolon.csv");
    expect((await post(`/api/tables/${t.tableId}/rows`, { sort: [{ column: 'x"; DROP TABLE d_x; --', dir: "asc" }] })).status).toBe(400);
    expect((await rows(t, { filter: { column: "Région", op: "eq", value: "'; DROP TABLE x; --" } })).total).toBe(0);
    expect((await rows(t, { filter: { column: "Montant", op: "gt", value: "not a number" } })).total).toBe(0);
    expect((await rows(t, { filter: { column: "Région", op: "contains", value: "%" } })).total).toBe(0);
    expect((await post(`/api/tables/${t.tableId}/rows`, { filter: { column: "Montant", op: "explode", value: 1 } })).status).toBe(400);
    expect((await post(`/api/tables/nope/rows`, {})).status).toBe(404);
    expect((await rows(t, { limit: 99999 })).rows.length).toBe(4);
    expect((await rows(t, {})).total).toBe(4); // the table is still there
  });

  it("sums the numeric columns of a selection (D2.10)", async () => {
    await start(["bom-semicolon.csv"]);
    const t = table("bom-semicolon.csv");
    const r = await post(`/api/tables/${t.tableId}/sum`, { columns: ["Montant", "Région"], offset: 1, limit: 2 });
    expect(r.body.sums.Montant).toBeCloseTo(87.9);
    expect(r.body.counts).toEqual({ Montant: 2 });
  });
});

describe("online test copy", () => {
  it("hides the host's folder, refuses to open anything on it, and still serves exports for download", async () => {
    await start(["budget.xlsx"], { online: true });
    expect((await d!.app.inject({ url: "/api/workspace" })).json()).toEqual({ root: "", online: true });
    expect((await post("/api/open", { what: "exports" })).status).toBe(403);
    const t = table("budget.xlsx");
    const out = await post("/api/export", { table: t.tableId, format: "csv" });
    expect(out.status).toBe(200);
    const file = await d!.app.inject({ url: `/api/exports/${encodeURIComponent(out.body.file)}` });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-disposition"]).toContain("attachment");
  });
  it("a local install still shows its folder", async () => {
    await start([]);
    expect((await d!.app.inject({ url: "/api/workspace" })).json()).toEqual({ root: d!.ws.root, online: false });
  });
});
