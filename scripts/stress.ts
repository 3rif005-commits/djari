// D6.4 · Stress measures for large files. Not a test: it writes big files, so it is run by hand.
//
//   npx tsx scripts/stress.ts csv 200        a 200 MB CSV: read time, peak memory, then queries on it
//   npx tsx scripts/stress.ts xlsx 300000    an XLSX of 300,000 rows × 8 columns: read time, peak memory
//
// Files go to a temporary folder that is deleted at the end. Prints one JSON line per measure.
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import * as XLSX from "xlsx";

const [mode = "csv", arg = "200"] = process.argv.slice(2);
const dir = await mkdtemp(join(tmpdir(), "djari-stress-"));

let peak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
const mb = (b: number) => Math.round(b / 1024 / 1024);
const report = (what: string, extra: Record<string, unknown>) => console.log(JSON.stringify({ what, ...extra, peakRssMB: mb(peak) }));
async function timed<T>(what: string, f: () => Promise<T>, extra: Record<string, unknown> = {}): Promise<T> {
  peak = process.memoryUsage().rss;
  const t = performance.now();
  const v = await f();
  report(what, { ms: Math.round(performance.now() - t), ...extra });
  return v;
}

const REGIONS = ["North", "South", "East", "West", "Centre"];
const PRODUCTS = Array.from({ length: 200 }, (_, i) => `Product ${i + 1}`);
function row(i: number): (string | number)[] {
  const d = new Date(Date.UTC(2020, 0, 1) + (i % 1800) * 86400000).toISOString().slice(0, 10);
  const units = (i * 7) % 50 + 1, price = ((i * 13) % 9000) / 100 + 1;
  return [i + 1, d, REGIONS[i % 5], PRODUCTS[i % 200], units, price.toFixed(2), (units * price).toFixed(2), i % 3 ? "" : `Order note ${i}, with a comma`];
}
const HEAD = ["id", "date", "region", "product", "units", "price", "revenue", "note"];

async function writeCsv(path: string, bytes: number): Promise<number> {
  const out = createWriteStream(path);
  out.write(HEAD.join(",") + "\n");
  let n = 0, size = 0;
  while (size < bytes) {
    let chunk = "";
    for (let k = 0; k < 5000; k++, n++) chunk += row(n).map((v) => (typeof v === "string" && v.includes(",") ? `"${v}"` : v)).join(",") + "\n";
    size += Buffer.byteLength(chunk);
    if (!out.write(chunk)) await once(out, "drain");
  }
  out.end();
  await once(out, "finish");
  return n;
}

try {
  if (mode === "read") {
    // One file through the whole app: read, typed, loaded into the engine.
    const root = join(dir, "ws");
    await mkdir(join(root, "files"), { recursive: true });
    process.env.DJARI_HOME = join(dir, "home");
    await copyFile(arg, join(root, "files", arg.split("/").pop()!));
    const { createServer } = await import("../server/app");
    const t = performance.now();
    const d = await createServer(root);
    await d.queue.idle();
    const f = d.ws.list()[0];
    console.log(JSON.stringify({ what: "read through the app", ms: Math.round(performance.now() - t), status: f.status, error: f.error ?? null, maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024) }));
    await d.app.close();
  } else if (mode === "csv") {
    const target = Number(arg) * 1024 * 1024 * 0.995; // just under the limit
    const src = join(dir, "big.csv");
    const rows = await timed("write csv", () => writeCsv(src, target));
    const size = (await stat(src)).size;
    const root = join(dir, "ws");
    await mkdir(join(root, "files"), { recursive: true });
    process.env.DJARI_HOME = join(dir, "home");
    await copyFile(src, join(root, "files", "big.csv"));
    const { createServer } = await import("../server/app");
    const d = await timed("open workspace + read 1 file", async () => { const s = await createServer(root); await s.queue.idle(); return s; }, { sizeMB: mb(size), rows });
    const f = d.ws.list()[0];
    report("file status", { status: f.status, error: f.error ?? null, rowCount: f.tables[0]?.rowCount });
    const tableId = f.tables[0].tableId;
    const call = (fn: string, params: Record<string, unknown>) => timed(`call ${fn}`, async () => {
      const out = await d.functions.call(fn, params, { approvedBy: "stress" });
      if (out.status !== "ok") throw new Error(`${fn}: ${out.status} ${"message" in out ? out.message : ""}`);
      return out.result;
    });
    await call("filter", { table: "big.csv", column: "region", op: "eq", value: "North" });
    await call("filter", { table: "big.csv", column: "product", op: "contains", value: "product 1" });
    await call("totals_by", { table: "big.csv", group: "product", value: "revenue" });
    await call("find_highest", { table: "big.csv", column: "revenue", n: 5 });
    const g = await call("group_by", { table: "big.csv", by: ["region", "date"] });
    await call("aggregate", { table: g.ref, column: "units", fn: "sum" });
    await call("distinct_count", { table: "big.csv", column: "note" });
    await timed("outbound check values (2,000 rows)", () => d.functions.secretValues(`t_${tableId}`, ["files/big.csv"]));
    await timed("grid page at row 2,000,000, sorted by revenue", () => d.engine.rows(f.tables[0], { offset: Math.min(2_000_000, rows - 100), limit: 100, sort: [{ column: "revenue", dir: "desc" }] }));
    await timed("grid page, filtered (contains) and sorted", () => d.engine.rows(f.tables[0], { offset: 0, limit: 100, sort: [{ column: "date", dir: "asc" }], filter: { and: [{ column: "note", op: "contains", value: "999" }, { column: "units", op: "gt", value: 10 }] } }));
    await d.app.close();
  } else {
    const n = Number(arg);
    const src = join(dir, "big.xlsx");
    await timed("write xlsx", async () => {
      const ws = XLSX.utils.aoa_to_sheet([HEAD, ...Array.from({ length: n }, (_, i) => row(i))]);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Data");
      await writeFile(src, XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer);
    }, { rows: n });
    const size = (await stat(src)).size;
    const { zipSizes } = await import("../server/ingest/xlsx");
    const { readFile } = await import("node:fs/promises");
    let xml = 0;
    for (const [name, s] of zipSizes(await readFile(src)) ?? []) if (/^xl\/(worksheets\/[^/]+\.xml|sharedStrings\.xml)$/i.test(name)) xml += s;
    console.log(JSON.stringify({ what: "sheet XML unpacked", xmlMB: mb(xml) }));
    // Read it in a fresh process: the XLSX reader is synchronous (a sampler can't run during
    // it), so the peak comes from the OS (maxRSS), and that process does nothing else.
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(process.execPath, ["--import", "tsx", import.meta.filename, "read", src], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    console.log(out.trim().split("\n").map((l) => JSON.stringify({ ...JSON.parse(l), sizeMB: mb(size), rows: n, cells: n * 8 })).join("\n"));
  }
} finally {
  clearInterval(sampler);
  await rm(dir, { recursive: true, force: true });
}
