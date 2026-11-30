// @vitest-environment node
// K7 · Workbench: the two jobs (reconcile client lists, consolidate monthly exports) with
// the new functions, export, reviews and result pages; then the same jobs asked to the AI.
// Fixtures are made up (fixtures/k7), shaped like real exports: accents, case, duplicates,
// a typo, Windows-1252 with ";" and decimal commas, an XLSX month, dates day first.
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as XLSX from "xlsx";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Djari } from "./app";
import { describe as told, runAgent } from "./agent/agent";
import type { Model } from "./agent/model";
import { outboundHits } from "./functions/redact";
import { resolveTable } from "./functions/resolve";
import type { ResultInfo } from "./functions/types";

const FIX = join(import.meta.dirname, "..", "fixtures", "k7");
let root: string, d: Djari;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "djari-k7-"));
  process.env.DJARI_HOME = join(root, "home");
  await mkdir(join(root, "files"), { recursive: true });
  for (const f of ["clients_prod.csv", "clients_formation.csv", "livres_2026-08.csv", "livres_2026-09.csv", "header_row3.csv"]) await copyFile(join(FIX, f), join(root, "files", f));
  // October comes as a workbook.
  const wb = XLSX.utils.book_new();
  // Dates as Excel keeps them: whole serial numbers with a date format.
  const serial = (y: number, m: number, day: number) => (Date.UTC(y, m - 1, day) - Date.UTC(1899, 11, 30)) / 86_400_000;
  const oct = XLSX.utils.aoa_to_sheet([["Commande", "Expédié le", "Titre", "Quantité", "Montant"], ["C-1001", serial(2026, 10, 2), "Cyrano", 2, 16.2], ["C-1002", serial(2026, 10, 19), "Phèdre", 1, 6.5]]);
  for (const a of ["B2", "B3"]) oct[a].z = "dd/mm/yyyy";
  XLSX.utils.book_append_sheet(wb, oct, "Octobre");
  await writeFile(join(root, "files", "livres_2026-10.xlsx"), XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
  d = await createServer(root);
  await d.queue.idle();
});
afterAll(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });

const run = async (fn: string, params: Record<string, unknown>): Promise<ResultInfo> => {
  const out = await d.functions.call(fn, params, { approvedBy: "you, in the Run tab" });
  if (out.status !== "ok") throw new Error(`${fn}: ${out.status} ${"message" in out ? out.message : "stopped" in out ? out.stopped.message : out.status === "denied" || out.status === "needs_approval" ? out.decision.reason : ""}`);
  return out.result;
};
const rowsOf = async (r: ResultInfo) => {
  const p = await d.functions.results.rows(r.ref, 0, 1000);
  return p.rows.map((row) => Object.fromEntries(p.columns.map((c, i) => [c.name, row[i]])));
};
/** Everything the model would be told about a call: no value of the files may be in it. */
async function noValues(out: Awaited<ReturnType<Djari["functions"]["call"]>>, files: string[]) {
  const secrets = new Set<string>();
  for (const f of files) {
    const r = resolveTable(f, d.functions.ctx().ws, d.functions.results);
    (await d.functions.secretValues(r.name, r.sources)).set.forEach((v) => secrets.add(v));
  }
  const names = files.flatMap((f) => resolveTable(f, d.functions.ctx().ws, d.functions.results).columns.map((c) => c.name)).join(" ");
  expect(outboundHits(JSON.stringify(told(out)), secrets, `${names} ${files.join(" ")}`)).toEqual([]);
}

describe("the files read as expected", () => {
  it("Windows-1252 with ; and decimal commas, day-first dates, an XLSX month", () => {
    const t = (n: string) => d.ws.list().find((f) => f.name === n)!.tables[0];
    expect(t("livres_2026-08.csv").columns).toEqual([{ name: "Commande", type: "text" }, { name: "Expédié le", type: "date" }, { name: "Titre", type: "text" }, { name: "Quantité", type: "integer" }, { name: "Montant", type: "decimal" }]);
    expect(t("livres_2026-10.xlsx").columns.map((c) => c.type)).toEqual(["text", "date", "text", "integer", "decimal"]);
    expect(t("clients_prod.csv").columns[0]).toEqual({ name: "id", type: "text" }); // 00101 keeps its zeros
  });
});

describe("D7 · reconcile two client lists", () => {
  it("D7.7 compare_values: e-mails, ignoring case; statuses and counts", async () => {
    const r = await run("compare_values", { tables: ["clients_prod.csv", "clients_formation.csv"], columns: ["Email", "Mail"] });
    expect(r.columns.map((c) => c.name)).toEqual(["value", "clients_prod.csv count", "clients_formation.csv count", "status"]);
    const rows = await rowsOf(r);
    const by = Object.fromEntries(rows.map((x) => [String(x.value).toLowerCase(), x]));
    expect(by["jean.dupont@exemple.fr"]).toMatchObject({ "clients_prod.csv count": "2", "clients_formation.csv count": "1", status: "in all" });
    expect(by["elodie.martin@exemple.fr"].status).toBe("in all");
    expect(by["hugo.laurent@exemple.fr"].status).toBe("only in clients_prod.csv");
    expect(by["j.dupont@exemple.fr"].status).toBe("only in clients_formation.csv");
    expect(rows.some((x) => x.value === null || x.value === "")).toBe(false); // the empty e-mail never matches
  });

  it("D7.5 normalize and D7.6 make_key", async () => {
    const n = await rowsOf(await run("normalize", { table: "clients_prod.csv", column: "Nom" }));
    expect(n[0].Nom_normalized).toBe("elodie martin");
    const k = await rowsOf(await run("make_key", { table: "clients_prod.csv", columns: ["Nom", "Ville"], separator: " / " }));
    expect(k[0].key).toBe("Élodie Martin / Lyon");
    const e = await rowsOf(await run("make_key", { table: "clients_prod.csv", columns: ["Nom", "Email"] }));
    expect(e[2].key).toBe(null); // Sophie has no e-mail: her key is empty, so it never matches
  });

  it("D7.8 lookup on name + city: duplicates flagged, a not-found text, statuses", async () => {
    const r = await run("lookup", { source: "clients_prod.csv", source_keys: ["Nom", "Ville"], target: "clients_formation.csv", target_keys: ["Name", "City"], bring: ["Segment", "Mail"], duplicates: "flag", not_found: "(absent)" });
    const rows = await rowsOf(r);
    expect(rows).toHaveLength(7);
    expect(rows.map((x) => x.status)).toEqual(["found", "duplicate: 2 matches", "not found", "not found", "found", "duplicate: 2 matches", "not found"]);
    expect(rows[0]).toMatchObject({ Nom: "Élodie Martin", Segment: "A" });
    expect(rows[2]).toMatchObject({ Segment: "(absent)", Mail: "(absent)" });
    const all = await rowsOf(await run("lookup", { source: "clients_prod.csv", source_keys: ["Nom", "Ville"], target: "clients_formation.csv", target_keys: ["Name", "City"], bring: ["Segment"], duplicates: "all" }));
    expect(all).toHaveLength(9); // both Jean Dupont rows get both matches
    const last = await rowsOf(await run("lookup", { source: "clients_prod.csv", source_keys: ["Nom", "Ville"], target: "clients_formation.csv", target_keys: ["Name", "City"], bring: ["Segment"], duplicates: "last" }));
    expect(last[1]).toMatchObject({ Segment: "C", status: "duplicate: took the last of 2" });
  });

  let candidates: ResultInfo;
  it("D7.9 match_candidates: the typo gets a scored candidate; nothing is accepted", async () => {
    candidates = await run("match_candidates", { source: "clients_prod.csv", source_keys: ["Nom"], target: "clients_formation.csv", target_keys: ["Name"], threshold: 80 });
    const rows = await rowsOf(candidates);
    const luc = rows.find((x) => x.value === "Luc Petit")!;
    expect(luc).toMatchObject({ candidate: "Luc Petitt", rank: "1" });
    expect(Number(luc.score)).toBeGreaterThan(90);
    expect(rows.some((x) => x.value === "Jean Dupont")).toBe(false); // found exactly: not proposed
  });

  it("D7.10 review: accept a pair → a table lookup uses; the row is found through the review", async () => {
    const rows = await rowsOf(candidates);
    const luc = rows.find((x) => x.value === "Luc Petit")!;
    const others = rows.filter((x) => x !== luc).map((x) => [x.pair, "reject"]);
    await d.reviews.decide(candidates.ref, { [String(luc.pair)]: "accept", ...Object.fromEntries(others) });
    expect((await d.reviews.get(candidates.ref)).decisions[String(luc.pair)]).toBe("accept");
    const accepted = await d.reviews.accepted(candidates.ref, "reviewed names");
    expect(accepted.rows).toBe(1);
    const r = await rowsOf(await run("lookup", { source: "clients_prod.csv", source_keys: ["Nom"], target: "clients_formation.csv", target_keys: ["Name"], bring: ["Segment"], review: "reviewed names" }));
    expect(r.find((x) => x.Nom === "Luc Petit")).toMatchObject({ Segment: "A", status: "found through the review" });
    await expect(d.reviews.get("r_1")).rejects.toThrow(/Only a result of match_candidates|no such result/i);
  });

  it("D7.3 export XLSX: Results, Summary and Parameters; leading zeros kept as text", async () => {
    const r = await run("lookup", { source: "clients_prod.csv", source_keys: ["Nom", "Ville"], target: "clients_formation.csv", target_keys: ["Name", "City"], bring: ["Segment"], duplicates: "flag" });
    const res = await d.app.inject({ method: "POST", url: "/api/export", payload: { table: r.ref, format: "xlsx", name: "Rapprochement clients" } });
    expect(res.json()).toMatchObject({ file: "Rapprochement clients.xlsx", rows: 7, format: "xlsx" });
    const again = await d.app.inject({ method: "POST", url: "/api/export", payload: { table: r.ref, format: "xlsx", name: "Rapprochement clients" } });
    expect(again.json().file).toBe("Rapprochement clients (2).xlsx"); // never overwrites
    const wb = XLSX.read(await readFile(join(root, "exports", "Rapprochement clients.xlsx")));
    expect(wb.SheetNames).toEqual(["Results", "Summary", "Parameters"]);
    const results = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets.Results);
    expect(results[0]).toMatchObject({ id: "00101", Nom: "Élodie Martin", status: "found" });
    const summary = Object.fromEntries(XLSX.utils.sheet_to_json<{ What: string; Value: string }>(wb.Sheets.Summary).map((x) => [x.What, x.Value]));
    expect(summary).toMatchObject({ "Made by": "lookup", "Run by": "you, in the Run tab", Rows: "7", "From files": "clients_formation.csv, clients_prod.csv" });
    const params = Object.fromEntries(XLSX.utils.sheet_to_json<{ Parameter: string; Value: string }>(wb.Sheets.Parameters).map((x) => [x.Parameter, x.Value]));
    expect(params).toMatchObject({ duplicates: "flag", source_keys: '["Nom","Ville"]' });
    const dl = await d.app.inject({ method: "GET", url: `/api/exports/${encodeURIComponent("Rapprochement clients.xlsx")}` });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-disposition"]).toContain("attachment");
    expect((await d.app.inject({ method: "GET", url: "/api/exports/..%2Fsecret.xlsx" })).statusCode).toBe(400);
  });

  it("nothing any of these tells the model holds a value", async () => {
    const files = ["clients_prod.csv", "clients_formation.csv"];
    for (const [fn, params] of [
      ["compare_values", { tables: files, columns: ["Email", "Mail"] }],
      ["lookup", { source: files[0], source_keys: ["Nom", "Ville"], target: files[1], target_keys: ["Name", "City"], bring: ["Segment", "Mail"], not_found: "-" }],
      ["match_candidates", { source: files[0], source_keys: ["Nom"], target: files[1], target_keys: ["Name"] }],
      ["profile_columns", { table: files[0] }],
    ] as const) await noValues(await d.functions.call(fn, params as Record<string, unknown>, { approvedBy: "test" }), files);
  });
});

describe("D7 · consolidate monthly exports", () => {
  let stacked: ResultInfo;
  it("D7.11 stack_tables: three months, columns by name, a source column; dates stay dates", async () => {
    stacked = await run("stack_tables", { tables: ["livres_2026-08.csv", "livres_2026-09.csv", "livres_2026-10.xlsx"] });
    expect(stacked.rows).toBe(8);
    expect(stacked.columns.map((c) => c.name)).toEqual(["source", "Commande", "Expédié le", "Titre", "Quantité", "Montant", "Client"]);
    expect(stacked.columns.find((c) => c.name === "Expédié le")!.type).toBe("date");
    const rows = await rowsOf(stacked);
    expect(rows[0]).toMatchObject({ source: "livres_2026-08.csv", Montant: "15.9", Client: null });
    expect(rows[7].source).toBe("livres_2026-10.xlsx · Octobre");
  });
  it("D7.12 filter_month on the shipping date, then keep four columns, then export CSV for French Excel", async () => {
    const oct = await run("filter_month", { table: stacked.ref, column: "Expédié le", month: "2026-10" });
    expect(oct.rows).toBe(3); // B-903 shipped 1 October in the September file, and the two of October
    const kept = await run("select", { table: oct.ref, columns: ["source", "Commande", "Titre", "Montant"] });
    const res = await d.app.inject({ method: "POST", url: "/api/export", payload: { table: kept.ref, format: "csv", separator: ";", name: "Livres octobre 2026" } });
    expect(res.json()).toMatchObject({ file: "Livres octobre 2026.csv", rows: 3 });
    const text = await readFile(join(root, "exports", "Livres octobre 2026.csv"), "utf8");
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split("\r\n").slice(0, 2)).toEqual(["source;Commande;Titre;Montant", "livres_2026-09.csv;B-903;Nana;7,9"]);
  });
  it("D7.12 profile_columns: counts per column", async () => {
    const rows = await rowsOf(await run("profile_columns", { table: stacked.ref }));
    expect(rows.find((x) => x.column === "Client")).toMatchObject({ rows: "8", filled: "3", empty: "5" });
  });
  it("filter_month refuses a bad month and a text column", async () => {
    await expect(run("filter_month", { table: stacked.ref, column: "Expédié le", month: "octobre" })).rejects.toThrow("month is written YYYY-MM");
    await expect(run("filter_month", { table: stacked.ref, column: "Titre", month: "2026-10" })).rejects.toThrow("not a date");
  });
});

describe("D7.2 · a result as a table tab: pages, sort, filter, sum, keep", () => {
  it("sorts and filters a result like a workspace table", async () => {
    const r = await run("stack_tables", { tables: ["livres_2026-08.csv", "livres_2026-09.csv"] });
    const page = (await d.app.inject({ method: "POST", url: `/api/results/${r.ref}/page`, payload: { sort: [{ column: "Montant", dir: "desc" }], filter: { column: "source", op: "contains", value: "09" }, limit: 10 } })).json();
    expect(page).toMatchObject({ total: 3, offset: 0 });
    expect(page.rows.map((x: string[]) => x[1])).toEqual(["B-902", "B-901", "B-903"]);
    const sum = (await d.app.inject({ method: "POST", url: `/api/results/${r.ref}/sum`, payload: { columns: ["Quantité"] } })).json();
    expect(sum.sums["Quantité"]).toBe(10);
    const kept = (await d.app.inject({ method: "POST", url: `/api/results/${r.ref}/keep`, payload: { name: "Livres août-septembre" } })).json();
    expect(kept.savedAs).toBe("Livres août-septembre");
  });
});

describe("D7 Done when 3 · the same jobs asked to the AI (scripted model): one plan, no value sent", () => {
  it("reconcile: compare, look up, propose; consolidate: stack, filter the month, export", async () => {
    const sent: string[] = [];
    const PLAN: [string, Record<string, unknown>][] = [
      ["compare_values", { tables: ["clients_prod.csv", "clients_formation.csv"], columns: ["Email", "Mail"] }],
      ["lookup", { source: "clients_prod.csv", source_keys: ["Nom", "Ville"], target: "clients_formation.csv", target_keys: ["Name", "City"], bring: ["Segment"], duplicates: "flag" }],
      ["match_candidates", { source: "clients_prod.csv", source_keys: ["Nom"], target: "clients_formation.csv", target_keys: ["Name"] }],
      ["stack_tables", { tables: ["livres_2026-08.csv", "livres_2026-09.csv", "livres_2026-10.xlsx"] }],
    ];
    let i = 0;
    const model: Model = {
      name: "scripted",
      async complete(messages) {
        sent.push(JSON.stringify(messages));
        if (i < PLAN.length) { const [fn, args] = PLAN[i++]; return { content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: fn, arguments: JSON.stringify(args) } }] }; }
        return { content: "Done: the comparisons are in the results." };
      },
    };
    const r = await runAgent(d.functions, model, "Reconcile clients_prod.csv with clients_formation.csv, then consolidate the three monthly livres files.");
    expect(r.error).toBeUndefined();
    expect(r.steps.map((s) => [s.fn, s.status])).toEqual(PLAN.map(([fn]) => [fn, "ok"]));
    const all = sent.join("\n");
    for (const v of ["elodie.martin@exemple.fr", "Élodie Martin", "Luc Petitt", "Le Petit Prince", "15,90", "Durand", "00101"]) expect(all).not.toContain(v);
  });
});

describe("D7.13 · a header row chosen by hand", () => {
  it("a file with two title lines above its header reads right after choosing row 3", async () => {
    const f = () => d.ws.list().find((x) => x.name === "header_row3.csv")!;
    expect(f().tables[0].columns.map((c) => c.name)).not.toEqual(["Commande", "Titre", "Quantité"]);
    const res = await d.app.inject({ method: "PUT", url: `/api/files/${f().id}/read-with`, payload: { headerRow: 3 } });
    expect(res.statusCode).toBe(200);
    await d.queue.idle();
    expect(f()).toMatchObject({ status: "ready", readAs: { header: "row 3 (chosen)" }, tables: [{ rowCount: 2, columns: [{ name: "Commande", type: "text" }, { name: "Titre", type: "text" }, { name: "Quantité", type: "integer" }] }] });
    expect((await d.app.inject({ method: "PUT", url: `/api/files/${f().id}/read-with`, payload: { headerRow: -1 } })).statusCode).toBe(400);
    await d.app.inject({ method: "PUT", url: `/api/files/${f().id}/read-with`, payload: { headerRow: null } });
    await d.queue.idle();
    expect(f().readWith).toBeUndefined();
  });
  it("in a workbook: the rows above the chosen header are skipped", async () => {
    const { readXlsx } = await import("./ingest/xlsx");
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Rapport mensuel", "", ""], ["Généré le 31/10", "par", "Odoo"], ["Code", "Libellé", "Total"], ["A", "Un", 1], ["B", "Deux", 2]]), "S");
    const p = join(root, "titled.xlsx");
    await writeFile(p, XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer);
    const t = await readXlsx(p, 3);
    expect(t).toHaveLength(1);
    expect(t[0].hasHeader).toBe(true);
    expect(t[0].rows.map((r) => r[0].raw)).toEqual(["Code", "A", "B"]);
  });
});
