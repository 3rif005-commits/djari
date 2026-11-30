// K3 · Notes on disk: one Markdown file per note in <workspace>/notes/.
//
// - A note's id is its front-matter `id`; a file without one gets an id from
//   its name. The file is the truth; nothing about notes lives in .index/.
// - Every read gives a version (a hash of the bytes). A save names the version
//   it was based on; if the file changed since (another app, a sync tool), the
//   save is refused with what is on disk now, and the app shows a conflict
//   (D3.6). `force` writes anyway ("Keep mine").
// - Writes are atomic (temp file + rename), so a crash never leaves half a note (D3.5).
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./workspace";

export interface NoteInfo { id: string; title: string; file: string; version: string; updatedAt: string; size: number }

export const MAX_NOTE_BYTES = 5 * 1024 * 1024;
export const isNoteId = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(s);
export const versionOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function slug(s: string): string {
  const base = s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return base || "note";
}

/** The `id:` and `title:` of a front-matter block, read loosely. */
function frontMatter(text: string): { id?: string; title?: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return {};
  const get = (key: string) => {
    const m = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm[1]);
    if (!m) return undefined;
    const v = m[1].trim();
    if (v.startsWith('"')) { try { return JSON.parse(v) as string; } catch { return v; } }
    if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
    return v;
  };
  return { id: get("id"), title: get("title") };
}

const yamlString = (s: string) => JSON.stringify(s);

export class Notes {
  private cache = new Map<string, { mtime: number; size: number; info: NoteInfo }>();

  constructor(readonly dir: string) {}

  /** Every note, read from the folder (cached by modification time). */
  async list(): Promise<NoteInfo[]> {
    let names: string[] = [];
    try { names = (await readdir(this.dir, { withFileTypes: true })).filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md")).map((d) => d.name).sort(); }
    catch { return []; }
    const out: NoteInfo[] = [];
    const used = new Set<string>();
    for (const file of names) {
      const path = join(this.dir, file);
      const st = await stat(path);
      let hit = this.cache.get(file);
      if (!hit || hit.mtime !== st.mtimeMs || hit.size !== st.size) {
        const text = await readFile(path, "utf8");
        const fm = frontMatter(text);
        const stem = file.replace(/\.md$/i, "");
        hit = {
          mtime: st.mtimeMs, size: st.size,
          info: { id: isNoteId(fm.id) ? fm.id : slug(stem), title: fm.title || stem, file, version: versionOf(text), updatedAt: st.mtime.toISOString(), size: st.size },
        };
        this.cache.set(file, hit);
      }
      // Two files claiming one id: the second gets a suffix, so both stay reachable.
      let id = hit.info.id;
      for (let n = 2; used.has(id); n++) id = `${hit.info.id}-${n}`;
      used.add(id);
      out.push({ ...hit.info, id });
    }
    return out;
  }

  async find(id: string): Promise<NoteInfo | undefined> {
    return (await this.list()).find((n) => n.id === id);
  }

  async read(id: string): Promise<{ id: string; markdown: string; version: string } | undefined> {
    const n = await this.find(id);
    if (!n) return undefined;
    const markdown = await readFile(join(this.dir, n.file), "utf8");
    return { id, markdown, version: versionOf(markdown) };
  }

  /** A new note `<slug of title>.md`; with `id`, returns the existing note when there is one. */
  async create(title: string, id?: string): Promise<{ info: NoteInfo; created: boolean }> {
    const list = await this.list();
    if (id) {
      const have = list.find((n) => n.id === id);
      if (have) return { info: have, created: false };
    }
    const taken = new Set(list.map((n) => n.id));
    let nid = id ?? slug(title);
    for (let n = 2; taken.has(nid); n++) nid = `${id ?? slug(title)}-${n}`;
    const files = new Set(list.map((n) => n.file.toLowerCase()));
    let file = `${slug(title)}.md`;
    for (let n = 2; files.has(file.toLowerCase()); n++) file = `${slug(title)}-${n}.md`;
    const text = `---\nid: ${nid}\ntitle: ${yamlString(title)}\ncreated: ${new Date().toISOString()}\n---\n`;
    await writeAtomic(join(this.dir, file), text);
    return { info: (await this.find(nid))!, created: true };
  }

  /** Save, unless the file changed since `base` (then: what is on disk now). */
  async save(id: string, markdown: string, base: string, force = false):
    Promise<{ ok: true; version: string } | { ok: false; markdown: string; version: string } | undefined> {
    const n = await this.find(id);
    if (!n) return undefined;
    const path = join(this.dir, n.file);
    const current = await readFile(path, "utf8");
    if (!force && versionOf(current) !== base) return { ok: false, markdown: current, version: versionOf(current) };
    await writeAtomic(path, markdown);
    return { ok: true, version: versionOf(markdown) };
  }
}
