// D2.1 · File storage: a workspace is a folder on disk (decision 1).
//
//   <root>/files/    the uploads, byte for byte; never modified (C3)
//   <root>/notes/    notes (K3)
//   <root>/exports/  what the person exports (D7.3), never overwritten
//   <root>/tables/   tables the person kept, as CSV + a small .json (so .index/ can be deleted)
//   <root>/.trash/   files deleted from the app: moved here, never destroyed
//   <root>/.index/   derived: registry.json, tables.duckdb. Delete it and
//                    everything is rebuilt from files/.
//
// The registry lists every file in files/ with its id (the first 12 hex digits
// of its SHA-256 when it arrived; the id then stays), its ingest status and its
// tables' schema records. The folder is the truth: sync() runs at start and then
// every few seconds, and brings the registry in line with it:
//   - a file copied in by hand is added and queued;
//   - a file saved over (same name, other bytes) is queued again, same id;
//   - a file removed is marked "missing" (its tables stay readable), and goes
//     back to ready when the same bytes return.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { FileRecord } from "../shared/types";

export const ACCEPTED: Record<string, FileRecord["kind"]> = { ".csv": "csv", ".tsv": "csv", ".txt": "csv", ".xlsx": "xlsx", ".xlsm": "xlsx" };
export const kindOf = (name: string) => ACCEPTED[extname(name).toLowerCase()];

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Write a file so a crash never leaves it half written. */
export async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/** What sync() found: file names added, ids changed / gone missing / back. */
export interface SyncResult { added: string[]; changed: string[]; missing: string[]; restored: string[] }

export class Workspace {
  readonly files: string;
  readonly index: string;
  readonly tmp: string;
  readonly exports: string;
  readonly trash: string;
  private records: FileRecord[] = [];

  constructor(readonly root: string) {
    this.files = join(root, "files");
    this.index = join(root, ".index");
    this.tmp = join(this.index, "tmp");
    this.exports = join(root, "exports");
    this.trash = join(root, ".trash");
  }

  get dbPath() { return join(this.index, "tables.duckdb"); }
  private get registryPath() { return join(this.index, "registry.json"); }

  /** Open the workspace, creating its folders, and bring the registry in line with files/. */
  async open(): Promise<SyncResult> {
    await Promise.all([this.files, join(this.root, "notes"), this.exports, this.tmp].map((d) => mkdir(d, { recursive: true })));
    await rm(this.tmp, { recursive: true, force: true });
    await mkdir(this.tmp, { recursive: true });
    try {
      const v = JSON.parse(await readFile(this.registryPath, "utf8"));
      this.records = Array.isArray(v) ? v : [];
    } catch { this.records = []; }

    const result = await this.sync(true);
    await this.save();
    return result;
  }

  /** Files seen changing: name → "size:mtime". A file is read only once it stops changing (a copy may still be running). */
  private seen = new Map<string, string>();

  /**
   * Bring the registry in line with files/. `force` skips the "stopped changing"
   * wait (at start). Files being read are left alone until the next round.
   */
  async sync(force = false): Promise<SyncResult> {
    const out: SyncResult = { added: [], changed: [], missing: [], restored: [] };
    const names = (await readdir(this.files, { withFileTypes: true })).filter((d) => d.isFile()).map((d) => d.name);
    const onDisk = new Set(names);
    for (const r of this.records) {
      if (!onDisk.has(r.name) && (r.status === "ready" || r.status === "failed")) { r.status = "missing"; out.missing.push(r.id); }
    }
    for (const name of names) {
      if (!kindOf(name)) continue;
      const path = join(this.files, name);
      const st = await stat(path).catch(() => null);
      if (!st) continue;
      const rec = this.records.find((r) => r.name === name);
      if (rec && (rec.status === "queued" || rec.status === "processing")) continue;
      if (rec && rec.status !== "missing" && rec.size === st.size && rec.mtimeMs === st.mtimeMs) continue;
      const sig = `${st.size}:${st.mtimeMs}`;
      if (!force && this.seen.get(name) !== sig) { this.seen.set(name, sig); continue; }
      this.seen.delete(name);
      const sha = await sha256File(path);
      if (!rec) { this.add({ name, sha256: sha, size: st.size, mtimeMs: st.mtimeMs }); out.added.push(name); continue; }
      rec.size = st.size; rec.mtimeMs = st.mtimeMs;
      if (sha === rec.sha256) {
        if (rec.status === "missing") { rec.status = rec.tables.length ? "ready" : "queued"; out.restored.push(rec.id); }
      } else {
        Object.assign(rec, { sha256: sha, status: "queued", error: undefined, progress: undefined, attempts: 0, readWith: undefined });
        out.changed.push(rec.id);
      }
    }
    if (out.added.length || out.changed.length || out.missing.length || out.restored.length) await this.save();
    return out;
  }

  list(): FileRecord[] { return this.records; }
  get(id: string): FileRecord | undefined { return this.records.find((r) => r.id === id); }
  pathOf(r: FileRecord): string { return join(this.files, r.name); }

  findTable(tableId: string) {
    for (const r of this.records) {
      const t = r.tables.find((x) => x.tableId === tableId);
      if (t) return { file: r, schema: t };
    }
    return undefined;
  }

  private add(f: { name: string; sha256: string; size: number; mtimeMs?: number }): FileRecord {
    // The id is a slice of the hash; a file that kept its id after being changed may already hold this one.
    let id = f.sha256.slice(0, 12);
    for (let i = 12; this.records.some((r) => r.id === id) && i + 12 <= 64; i += 12) id = f.sha256.slice(i, i + 12);
    const rec: FileRecord = {
      id, mtimeMs: f.mtimeMs, name: f.name, kind: kindOf(f.name)!, size: f.size, sha256: f.sha256,
      uploadedAt: new Date().toISOString(), status: "queued", attempts: 0, tables: [],
    };
    this.records.push(rec);
    return rec;
  }

  /** A free name in files/: "sales.csv", then "sales (2).csv". */
  private freeName(name: string): string {
    const clean = basename(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "file";
    const ext = extname(clean), stem = clean.slice(0, clean.length - ext.length);
    const taken = new Set(this.records.map((r) => r.name.toLowerCase()));
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? clean : `${stem} (${i})${ext}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  /**
   * D2.1 · Keep an upload: move it from tmp into files/. The same bytes uploaded
   * twice give back the first record instead of a copy.
   */
  async addUpload(tmpPath: string, originalName: string, sha256: string, size: number): Promise<{ record: FileRecord; duplicate: boolean }> {
    const same = this.records.find((r) => r.sha256 === sha256);
    if (same?.status === "missing") {
      // The same bytes come back: put the file back in files/ under its old name.
      await rename(tmpPath, join(this.files, same.name));
      Object.assign(same, { status: same.tables.length ? "ready" : "queued", mtimeMs: (await stat(join(this.files, same.name))).mtimeMs });
      await this.save();
      return { record: same, duplicate: false };
    }
    if (same) { await rm(tmpPath, { force: true }); return { record: same, duplicate: true }; }
    const name = this.freeName(originalName);
    await rename(tmpPath, join(this.files, name));
    const record = this.add({ name, sha256, size, mtimeMs: (await stat(join(this.files, name))).mtimeMs });
    await this.save();
    return { record, duplicate: false };
  }

  /** A name that may be given to a file: no folders, same kind of file, not taken. Returns the clean name or an error in words. */
  async checkName(id: string, wanted: string): Promise<{ name: string } | { error: string }> {
    const r = this.get(id);
    const name = basename(String(wanted ?? "")).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
    if (!r) return { error: "No such file." };
    if (!name || name.startsWith(".")) return { error: "Give the file a name." };
    if (kindOf(name) !== r.kind || extname(name).toLowerCase() !== extname(r.name).toLowerCase()) return { error: `Keep the ${extname(r.name)} ending, so Djari reads the file the same way.` };
    if (name.length > 200) return { error: "That name is too long." };
    if (name.toLowerCase() === r.name.toLowerCase() && name !== r.name) return { name };
    const taken = this.records.some((x) => x !== r && x.name.toLowerCase() === name.toLowerCase()) || (name !== r.name && await access(join(this.files, name)).then(() => true, () => false));
    return taken ? { error: `There is already a file called ${name}.` } : { name };
  }

  /** Rename a file in files/. Links in notes use the id, so they keep working. */
  async rename(id: string, wanted: string): Promise<{ record: FileRecord } | { error: string; status: number }> {
    const r = this.get(id);
    if (!r) return { error: "No such file.", status: 404 };
    if (r.status === "queued" || r.status === "processing") return { error: "The file is being read; try again when it is done.", status: 409 };
    if (r.status === "missing") return { error: "The file is missing from the folder.", status: 409 };
    const c = await this.checkName(id, wanted);
    if ("error" in c) return { error: c.error, status: 400 };
    if (c.name !== r.name) {
      await rename(this.pathOf(r), join(this.files, c.name));
      r.name = c.name;
      r.mtimeMs = (await stat(this.pathOf(r))).mtimeMs;
      await this.save();
    }
    return { record: r };
  }

  /** Put new bytes in a file's place (same name, same id) and read it again. */
  async replace(id: string, tmpPath: string, sha256: string, size: number): Promise<{ record: FileRecord } | { error: string; status: number }> {
    const r = this.get(id);
    if (!r) { await rm(tmpPath, { force: true }); return { error: "No such file.", status: 404 }; }
    if (r.status === "queued" || r.status === "processing") { await rm(tmpPath, { force: true }); return { error: "The file is being read; try again when it is done.", status: 409 }; }
    await rename(tmpPath, this.pathOf(r));
    const st = await stat(this.pathOf(r));
    const same = sha256 === r.sha256 && r.status !== "missing";
    Object.assign(r, { size, mtimeMs: st.mtimeMs });
    if (!same) Object.assign(r, { sha256, status: "queued", error: undefined, progress: undefined, attempts: 0, readWith: undefined });
    await this.save();
    return { record: r };
  }

  /** Delete from the app = move to .trash/ (with the time in the name). Returns the trash name, or null if the file was already gone. */
  async toTrash(id: string): Promise<string | null> {
    const r = this.get(id);
    if (!r) return null;
    let kept: string | null = null;
    if (r.status !== "missing") {
      await mkdir(this.trash, { recursive: true });
      kept = `${new Date().toISOString().replace(/[:.]/g, "-")}__${r.name}`;
      await rename(this.pathOf(r), join(this.trash, kept)).catch(() => { kept = null; });
    }
    this.records = this.records.filter((x) => x !== r);
    await this.save();
    return kept;
  }

  /** What is in .trash/, newest first. */
  async trashList(): Promise<{ id: string; name: string; deletedAt: string; size: number }[]> {
    const names = await readdir(this.trash).catch(() => [] as string[]);
    const out = [];
    for (const id of names) {
      const m = /^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)__(.+)$/.exec(id);
      const st = m && (await stat(join(this.trash, id)).catch(() => null));
      if (m && st?.isFile()) out.push({ id, name: m[2], deletedAt: m[1].replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, "T$1:$2:$3.$4Z"), size: st.size });
    }
    return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  /** Move a file back from .trash/ into files/ (under a free name); it is read like any new file. */
  async restore(trashId: string): Promise<FileRecord | null> {
    const item = (await this.trashList()).find((t) => t.id === trashId);
    if (!item) return null;
    let name = this.freeName(item.name);
    while (await access(join(this.files, name)).then(() => true, () => false)) name = this.freeName(`${name.replace(/\.[^.]+$/, "")}_${Math.random().toString(36).slice(2, 5)}${extname(name)}`);
    await rename(join(this.trash, trashId), join(this.files, name));
    await this.sync(true);
    return this.records.find((r) => r.name === name) ?? null;
  }

  /** What is in exports/, newest first. */
  async exportList(): Promise<{ name: string; size: number; modifiedAt: string }[]> {
    const names = await readdir(this.exports, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const d of names) {
      if (!d.isFile() || d.name.startsWith(".")) continue;
      const st = await stat(join(this.exports, d.name)).catch(() => null);
      if (st) out.push({ name: d.name, size: st.size, modifiedAt: st.mtime.toISOString() });
    }
    return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /** Take a missing file off the list. False when it isn't missing (a file that is in the folder can't be forgotten). */
  async forget(id: string): Promise<boolean> {
    const r = this.get(id);
    if (!r || r.status !== "missing") return false;
    this.records = this.records.filter((x) => x !== r);
    await this.save();
    return true;
  }

  async update(id: string, patch: Partial<FileRecord>, persist = true): Promise<void> {
    const r = this.get(id);
    if (!r) return;
    Object.assign(r, patch);
    if (persist) await this.save();
  }

  private saving: Promise<void> = Promise.resolve();
  save(): Promise<void> {
    // Writes go one after another, each with the latest registry.
    this.saving = this.saving.then(() => writeAtomic(this.registryPath, JSON.stringify(this.records, null, 2)));
    return this.saving;
  }
}
