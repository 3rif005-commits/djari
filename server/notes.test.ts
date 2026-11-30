// @vitest-environment node
// K3 · Notes on disk: create, read, save with a base version, conflicts (D3.5, D3.6).
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Djari } from "./app";
import { slug, versionOf } from "./notes";

let root: string;
let d: Djari;
const req = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
  const r = await d.app.inject({ method, url, payload });
  return { status: r.statusCode, body: r.json() };
};

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "djari-notes-")); d = await createServer(root); });
afterEach(async () => { await d.app.close(); await rm(root, { recursive: true, force: true }); });

describe("notes API", () => {
  it("creates a note as a Markdown file with front-matter", async () => {
    const r = await req("POST", "/api/notes", { title: "Q3 review: Région Nord" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: "q3-review-region-nord", title: "Q3 review: Région Nord", file: "q3-review-region-nord.md" });
    const text = await readFile(join(root, "notes", "q3-review-region-nord.md"), "utf8");
    expect(text).toMatch(/^---\nid: q3-review-region-nord\ntitle: "Q3 review: Région Nord"\ncreated: .+\n---\n$/);
    expect((await req("POST", "/api/notes", { title: "Q3 review: Région Nord" })).body.id).toBe("q3-review-region-nord-2");
  });

  it("with an id, gives back the existing note instead of a second one", async () => {
    const a = await req("POST", "/api/notes", { title: "Home", id: "home" });
    const b = await req("POST", "/api/notes", { title: "Home again", id: "home" });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect((await req("GET", "/api/notes")).body).toHaveLength(1);
    expect((await req("POST", "/api/notes", { title: "x", id: "../etc" })).status).toBe(400);
  });

  it("saves against the version it read; refuses when the file changed on disk", async () => {
    await req("POST", "/api/notes", { title: "Plan", id: "plan" });
    const first = await req("GET", "/api/notes/plan");
    const saved = await req("PUT", "/api/notes/plan", { markdown: first.body.markdown + "\nHello\n", base: first.body.version });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(versionOf(first.body.markdown + "\nHello\n"));

    // Another app edits the file.
    await writeFile(join(root, "notes", "plan.md"), first.body.markdown + "\nFrom outside\n");
    const stale = await req("PUT", "/api/notes/plan", { markdown: "mine", base: saved.body.version });
    expect(stale.status).toBe(409);
    expect(stale.body.markdown).toContain("From outside");
    // "Keep mine" overwrites on purpose.
    const forced = await req("PUT", "/api/notes/plan", { markdown: "mine\n", base: saved.body.version, force: true });
    expect(forced.status).toBe(200);
    expect(await readFile(join(root, "notes", "plan.md"), "utf8")).toBe("mine\n");
  });

  it("the list shows a new version as soon as the file changes", async () => {
    await req("POST", "/api/notes", { title: "Plan", id: "plan" });
    const v1 = (await req("GET", "/api/notes")).body[0].version;
    await writeFile(join(root, "notes", "plan.md"), "---\nid: plan\ntitle: Plan, renamed\n---\n\nChanged.\n");
    const after = (await req("GET", "/api/notes")).body[0];
    expect(after.version).not.toBe(v1);
    expect(after.title).toBe("Plan, renamed");
  });

  it("finds notes put in the folder by hand, with or without front-matter", async () => {
    await mkdir(join(root, "notes"), { recursive: true });
    await writeFile(join(root, "notes", "Meeting Notes.md"), "# Just text\n");
    await writeFile(join(root, "notes", "other.md"), "---\nid: meeting-notes\n---\nClaims the same id\n");
    const list = (await req("GET", "/api/notes")).body;
    expect(list.map((n: { id: string; title: string }) => [n.id, n.title])).toEqual([["meeting-notes", "Meeting Notes"], ["meeting-notes-2", "other"]]);
    expect((await req("GET", "/api/notes/meeting-notes")).body.markdown).toBe("# Just text\n");
  });

  it("refuses bad saves and unknown notes", async () => {
    expect((await req("GET", "/api/notes/nope")).status).toBe(404);
    expect((await req("PUT", "/api/notes/nope", { markdown: "x", base: "y" })).status).toBe(404);
    await req("POST", "/api/notes", { title: "Plan", id: "plan" });
    expect((await req("PUT", "/api/notes/plan", { markdown: 5 })).status).toBe(400);
    expect((await req("POST", "/api/notes", { title: "  " })).status).toBe(400);
  });

  it("writes atomically: no temp file is left behind", async () => {
    await req("POST", "/api/notes", { title: "Plan", id: "plan" });
    const v = (await req("GET", "/api/notes/plan")).body.version;
    await req("PUT", "/api/notes/plan", { markdown: "a\n", base: v });
    expect(await readdir(join(root, "notes"))).toEqual(["plan.md"]);
  });

  it("slugs", () => {
    expect(slug("Été 2026 — Plan!")).toBe("ete-2026-plan");
    expect(slug("مرحبا")).toBe("note");
  });
});
