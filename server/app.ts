// The local server's HTTP API (decision 1: local files). It only listens on
// localhost; the app reaches it through Vite's /api proxy.
//
//   POST /api/files/:id/replace · PUT /api/files/:id/name · GET /api/files/:id/uses · DELETE /api/files/:id (to .trash/)
//   GET  /api/trash · POST /api/trash/restore · GET /api/exports · GET /api/workspace · POST /api/open
//   GET  /api/files                    the registry (D2.1) with job states (D2.3)
//   POST /api/files                    upload, multipart, one file (D2.2); max 200 MB (C1)
//   POST /api/files/:id/retry          put a failed file back in the queue
//   GET  /api/tables/:id/schema        the schema record (D2.7)
//   POST /api/tables/:id/rows          a page of rows (D2.9)
//   POST /api/tables/:id/sum           sums for a selection (D2.10)
//   GET  /api/notes                    every note: id, title, file, version (K3)
//   POST /api/notes                    create { title, id? }
//   GET  /api/notes/:id                { markdown, version }
//   PUT  /api/notes/:id                { markdown, base, force? } → 200 { version } | 409 { markdown, version }
//   K4 · functions, results, permissions, call log:
//   GET  /api/functions                every function, its versions, what it would do now (allow/ask/deny)
//   POST /api/functions/:id/check      { params, mode? } → the decision
//   POST /api/functions/:id/call       { params, mode?, approve?, draft? } → outcome (shape; values never here)
//   PUT  /api/functions/:id/draft      a recipe from the CISC tab;  DELETE drops it
//   POST /api/functions/:id/tests      { draft? } → test results;  /validate;  /restore { version }
//   GET  /api/results/:ref             info and shape;  /rows?offset&limit → values, for this device's screens
//   GET  /api/permissions              merged rules (with their files), mode, disclosure levels
//   POST/DELETE /api/permissions/rules { list, rule, scope };  PUT /api/permissions/mode;  PUT /api/permissions/disclosure
//   GET  /api/calls                    the call log
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { MAX_FILE_BYTES, type RowsQuery, type SumQuery } from "../shared/types";
import { Engine, isTableId } from "./engine";
import { IngestQueue } from "./jobs";
import { QueryError } from "./query";
import { isNoteId, MAX_NOTE_BYTES, Notes } from "./notes";
import { FunctionError } from "./functions/results";
import { isFnId } from "./functions/registry";
import { Functions } from "./functions/service";
import { warmSandbox } from "./functions/sandbox";
import { Conversations, type Choice, type ConversationEvent } from "./agent/conversation";
import { writeCisc } from "./agent/writeCisc";
import { Skills } from "./agent/skills";
import type { TestCase } from "./functions/types";
import { riscSources } from "./functions/source";
import { decide, disclosureLevel, MODES, type Mode } from "./permissions/decide";
import type { List, Scope } from "./permissions/rules";
import { kindOf, Workspace } from "./workspace";
import { reveal } from "./reveal";
import { Reviews } from "./reviews";
import { aboutResult, exportRelation, type ExportFormat } from "./exporter";
import { resolveTable } from "./functions/resolve";
import { createReadStream, existsSync } from "node:fs";
import type { RowsQuery as RQ, SumQuery as SQ } from "../shared/types";

export interface Djari { sync: () => Promise<void>; app: FastifyInstance; ws: Workspace; engine: Engine; queue: IngestQueue; notes: Notes; functions: Functions; conversations: Conversations; skills: Skills; reviews: Reviews }

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

export async function createServer(root: string, opts: { logger?: boolean; maxFileBytes?: number; syncMs?: number; online?: boolean } = {}): Promise<Djari> {
  const maxBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const ws = new Workspace(root);
  await ws.open();
  const engine = await Engine.open(ws.dbPath);
  const app = Fastify({ logger: opts.logger ?? false, disableRequestLogging: true, bodyLimit: MAX_NOTE_BYTES + 64 * 1024 });
  const notes = new Notes(join(root, "notes"));
  const functions = new Functions(ws, engine.connection);
  await functions.load();
  warmSandbox();
  const skills = new Skills(join(root, ".djari", "skills"), functions);
  await skills.load();
  const reviews = new Reviews(join(root, ".djari", "reviews"), functions);
  const conversations = new Conversations(functions, notes, join(root, ".djari", "conversations"), skills);
  await conversations.load();
  const queue = new IngestQueue(ws, engine, (m) => app.log.info(m));
  await app.register(multipart, { limits: { fileSize: maxBytes, files: 1 } });

  app.get("/api/files", async () => ws.list());

  /** Receive one uploaded file into tmp, hashing as it streams. Replies itself on a refusal. */
  async function receive(req: FastifyRequest, reply: FastifyReply) {
    const part = await req.file();
    if (!part) { await reply.code(400).send({ error: "No file in the upload." }); return null; }
    const name = part.filename || "file";
    if (!kindOf(name)) {
      part.file.resume();
      await reply.code(415).send({ error: `${name} isn't a CSV, TSV or XLSX file. Djari reads those for now.` });
      return null;
    }
    const tmp = join(ws.tmp, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const hash = createHash("sha256");
    let size = 0;
    const tap = new Transform({ transform(chunk, _e, cb) { hash.update(chunk); size += chunk.length; cb(null, chunk); } });
    await pipeline(part.file, tap, createWriteStream(tmp));
    if (part.file.truncated) {
      await rm(tmp, { force: true });
      await reply.code(413).send({ error: `${name} is larger than ${mb(maxBytes)}, the limit for one file. Split it, or export fewer rows.` });
      return null;
    }
    return { name, tmp, sha: hash.digest("hex"), size };
  }

  app.post("/api/files", async (req, reply) => {
    const up = await receive(req, reply);
    if (!up) return;
    const { record, duplicate } = await ws.addUpload(up.tmp, up.name, up.sha, up.size);
    queue.wake();
    return reply.code(duplicate ? 200 : 201).send({ ...record, duplicate });
  });

  // Replace: new bytes under the same name and id (the tabs and note links stay).
  app.post<{ Params: { id: string } }>("/api/files/:id/replace", async (req, reply) => {
    const f = ws.get(req.params.id);
    if (!f) return reply.code(404).send({ error: "No such file." });
    const up = await receive(req, reply);
    if (!up) return;
    if (kindOf(up.name) !== f.kind) { await rm(up.tmp, { force: true }); return reply.code(400).send({ error: `${f.name} is ${f.kind === "xlsx" ? "an Excel workbook" : "a CSV/TSV file"}; replace it with the same kind of file.` }); }
    const r = await ws.replace(f.id, up.tmp, up.sha, up.size);
    if ("error" in r) return reply.code(r.status).send({ error: r.error });
    queue.wake();
    return r.record;
  });

  app.put<{ Params: { id: string }; Body: { name?: unknown } }>("/api/files/:id/name", async (req, reply) => {
    const r = await ws.rename(req.params.id, String(req.body?.name ?? ""));
    if ("error" in r) return reply.code(r.status).send({ error: r.error });
    return r.record;
  });

  // What would stop working if this file went: notes that link to it, kept tables built from it.
  app.get<{ Params: { id: string } }>("/api/files/:id/uses", async (req, reply) => {
    const f = ws.get(req.params.id);
    if (!f) return reply.code(404).send({ error: "No such file." });
    const linked: string[] = [];
    for (const n of await notes.list()) if ((await notes.read(n.id))?.markdown.includes(`src://${f.id}`)) linked.push(n.title);
    const kept = functions.results.savedList().filter((r) => r.sources.includes(`files/${f.name}`)).map((r) => r.savedAs!);
    return { notes: linked, tables: kept };
  });

  // Delete from the app: the file goes to .trash/ (a missing one is just taken off the list).
  app.delete<{ Params: { id: string } }>("/api/files/:id", async (req, reply) => {
    const f = ws.get(req.params.id);
    if (!f) return reply.code(404).send({ error: "No such file." });
    if (f.status === "queued" || f.status === "processing") return reply.code(409).send({ error: "The file is being read; try again when it is done." });
    const kept = await ws.toTrash(f.id);
    await engine.dropFile(f.id);
    return { ok: true, trashed: kept !== null };
  });

  app.get("/api/trash", async () => ws.trashList());
  app.post<{ Body: { id?: unknown } }>("/api/trash/restore", async (req, reply) => {
    const r = await ws.restore(String(req.body?.id ?? ""));
    if (!r) return reply.code(404).send({ error: "That file is no longer in the trash." });
    queue.wake();
    return r;
  });

  // Online (a shared test copy), the folders are on the host's computer: not shown, not opened.
  app.get("/api/workspace", async () => (opts.online ? { root: "", online: true } : { root: ws.root, online: false }));
  app.get("/api/exports", async () => ws.exportList());

  // Show a folder, or open an export, on the person's own computer.
  app.post<{ Body: { what?: unknown; name?: unknown; id?: unknown } }>("/api/open", async (req, reply) => {
    if (opts.online) return reply.code(403).send({ error: "Online, files are downloaded instead: use Download." });
    const { what, name, id } = req.body ?? {};
    const dirs: Record<string, string> = { root: ws.root, files: ws.files, exports: ws.exports, notes: join(ws.root, "notes"), tables: join(ws.root, "tables"), trash: ws.trash };
    if (typeof what === "string" && dirs[what] && !name && !id) {
      await mkdir(dirs[what], { recursive: true });
      return reveal(dirs[what]) ? { ok: true } : reply.code(500).send({ error: "Djari couldn't open the folder on this computer." });
    }
    if (what === "export" && typeof name === "string" && name === basename(name) && existsSync(join(ws.exports, name))) {
      return reveal(join(ws.exports, name)) ? { ok: true } : reply.code(500).send({ error: "Djari couldn't open the file on this computer." });
    }
    if (what === "file" && typeof id === "string") {
      const f = ws.get(id);
      if (f && f.status !== "missing") return reveal(ws.pathOf(f), { select: true }) || reveal(ws.files) ? { ok: true } : reply.code(500).send({ error: "Djari couldn't open the folder on this computer." });
    }
    return reply.code(400).send({ error: "Nothing to open." });
  });

  // D7.13 · Read a file again with its header on a chosen row (0: no header; null: detect).
  app.put<{ Params: { id: string }; Body: { headerRow?: unknown } }>("/api/files/:id/read-with", async (req, reply) => {
    const f = ws.get(req.params.id);
    if (!f) return reply.code(404).send({ error: "No such file." });
    if (f.status === "queued" || f.status === "processing") return reply.code(409).send({ error: "The file is being read; try again when it is done." });
    const h = req.body?.headerRow;
    if (h !== null && (typeof h !== "number" || !Number.isInteger(h) || h < 0 || h > 10_000)) return reply.code(400).send({ error: "headerRow is a row number from 1, 0 for no header, or null to detect it." });
    await ws.update(f.id, { readWith: h === null ? undefined : { headerRow: h }, status: "queued", error: undefined, progress: undefined });
    queue.wake();
    return ws.get(f.id);
  });

  app.post<{ Params: { id: string } }>("/api/files/:id/retry", async (req, reply) => {
    if (!ws.get(req.params.id)) return reply.code(404).send({ error: "No such file." });
    if (!(await queue.retry(req.params.id))) return reply.code(409).send({ error: "Only a file that failed can be retried." });
    return ws.get(req.params.id);
  });

  const table = (id: string) => (isTableId(id) ? ws.findTable(id) : undefined);

  app.get<{ Params: { id: string } }>("/api/tables/:id/schema", async (req, reply) => {
    const t = table(req.params.id);
    return t ? t.schema : reply.code(404).send({ error: "No such table." });
  });

  app.post<{ Params: { id: string }; Body: RowsQuery }>("/api/tables/:id/rows", async (req, reply) => {
    const t = table(req.params.id);
    if (!t) return reply.code(404).send({ error: "No such table." });
    return engine.rows(t.schema, req.body ?? {});
  });

  app.post<{ Params: { id: string }; Body: SumQuery }>("/api/tables/:id/sum", async (req, reply) => {
    const t = table(req.params.id);
    if (!t) return reply.code(404).send({ error: "No such table." });
    return engine.sum(t.schema, req.body ?? { columns: [] });
  });

  // ── notes (K3) ──────────────────────────────────────────────────────────────
  app.get("/api/notes", async () => notes.list());

  app.post<{ Body: { title?: unknown; id?: unknown } }>("/api/notes", async (req, reply) => {
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "";
    if (!title) return reply.code(400).send({ error: "A note needs a title." });
    if (req.body?.id !== undefined && !isNoteId(req.body.id)) return reply.code(400).send({ error: "Bad note id." });
    const { info, created } = await notes.create(title, req.body?.id as string | undefined);
    return reply.code(created ? 201 : 200).send(info);
  });

  app.get<{ Params: { id: string } }>("/api/notes/:id", async (req, reply) => {
    const n = isNoteId(req.params.id) ? await notes.read(req.params.id) : undefined;
    return n ?? reply.code(404).send({ error: "No such note." });
  });

  app.put<{ Params: { id: string }; Body: { markdown?: unknown; base?: unknown; force?: unknown } }>("/api/notes/:id", async (req, reply) => {
    const { markdown, base, force } = req.body ?? {};
    if (typeof markdown !== "string" || typeof base !== "string") return reply.code(400).send({ error: "A save needs the text and the version it was based on." });
    if (Buffer.byteLength(markdown) > MAX_NOTE_BYTES) return reply.code(413).send({ error: "This note is larger than 5 MB." });
    const r = isNoteId(req.params.id) ? await notes.save(req.params.id, markdown, base, force === true) : undefined;
    if (!r) return reply.code(404).send({ error: "No such note." });
    return r.ok ? { version: r.version } : reply.code(409).send({ error: "The note changed on disk.", markdown: r.markdown, version: r.version });
  });

  // ── functions (K4) ──────────────────────────────────────────────────────────
  type P = { Params: { id: string } };
  const fnOr404 = (id: string) => (isFnId(id) ? functions.registry.entry(id) : undefined);

  app.get("/api/functions", async () => {
    const merged = await functions.settings.merged();
    return functions.registry.list().map((e) => {
      const m = e.active ?? e.draft!;
      const { call, fn } = functions.facts(m, {});
      return { ...e, now: decide(fn, call, merged, merged.defaultMode, functions.env) };
    });
  });
  // The exact source of every built-in RISC function (the studio's Overview and RISC tabs).
  app.get("/api/functions-source", async () => riscSources());
  app.get<P>("/api/functions/:id", async (req, reply) => fnOr404(req.params.id) ?? reply.code(404).send({ error: "No such function." }));
  app.post<P & { Body: { params?: Record<string, unknown>; mode?: Mode } }>("/api/functions/:id/check", async (req) =>
    functions.checkPermission(req.params.id, req.body?.params ?? {}, req.body?.mode));
  app.post<P & { Body: { params?: Record<string, unknown>; mode?: Mode; approve?: boolean; draft?: boolean } }>("/api/functions/:id/call", async (req, reply) => {
    if (!fnOr404(req.params.id)) return reply.code(404).send({ error: "No such function." });
    const b = req.body ?? {};
    if (b.mode && !MODES.includes(b.mode)) return reply.code(400).send({ error: "Unknown mode." });
    const by = (b as { from?: string }).from === "run" ? "you, in the Run tab" : "you, in the Studio";
    const out = await functions.call(req.params.id, b.params ?? {}, { mode: b.mode, draft: !!b.draft, approvedBy: b.approve ? by : undefined });
    // The studio is on this device: it may show a result's values through /api/results/:ref/rows.
    return out;
  });
  app.put<P & { Body: Parameters<Functions["registry"]["saveDraft"]>[1] }>("/api/functions/:id/draft", async (req) => functions.registry.saveDraft(req.params.id, req.body));
  app.delete<P>("/api/functions/:id/draft", async (req) => { await functions.registry.dropDraft(req.params.id); return { ok: true }; });
  app.post<P & { Body: { draft?: boolean } }>("/api/functions/:id/tests", async (req) => functions.tests(req.params.id, !!req.body?.draft));
  // ── K5 · conversations (the AI panel) ─────────────────────────────────────
  // ask and answer stream events, one JSON per line; a prompt ends the stream with
  // "approval", and answering it streams the rest.
  const stream = async (reply: FastifyReply, run: (emit: (e: ConversationEvent) => void, signal: AbortSignal) => Promise<unknown>) => {
    const abort = new AbortController();
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
    reply.raw.on("close", () => abort.abort());
    const send = (x: unknown) => { if (!reply.raw.writableEnded) reply.raw.write(JSON.stringify(x) + "\n"); };
    try { await run(send, abort.signal); } catch (e) { send({ type: "error", message: e instanceof FunctionError ? e.message : "The agent failed." }); }
    reply.raw.end();
  };
  type CP = { Params: { id: string } };
  app.get("/api/conversations", async () => conversations.list());
  app.post<{ Body: { mode?: Mode } }>("/api/conversations", async (req) => conversations.create(req.body?.mode));
  app.get<CP>("/api/conversations/:id", async (req, reply) => conversations.get(req.params.id) ?? reply.code(404).send({ error: "There is no such conversation." }));
  app.delete<CP>("/api/conversations/:id", async (req) => { await conversations.remove(req.params.id); return { ok: true }; });
  app.put<CP & { Body: { mode?: Mode } }>("/api/conversations/:id/mode", async (req, reply) => {
    if (!req.body?.mode || !MODES.includes(req.body.mode)) return reply.code(400).send({ error: "Name a mode." });
    const c = await conversations.setMode(req.params.id, req.body.mode);
    return { mode: c.mode };
  });
  app.post<CP & { Body: { request?: unknown; mode?: Mode; writingIn?: unknown } }>("/api/conversations/:id/ask", async (req, reply) => {
    const c = conversations.get(req.params.id);
    if (!c) return reply.code(404).send({ error: "There is no such conversation." });
    if (!functions.model) return reply.code(503).send({ error: "The agent needs a model: put DJARI_MODEL_KEY=…, DJARI_MODEL_URL=… and DJARI_MODEL=… in the project's .env file (or the environment) and restart." });
    const request = typeof req.body?.request === "string" ? req.body.request : "";
    const mode = req.body?.mode && MODES.includes(req.body.mode) ? req.body.mode : undefined;
    const writingIn = typeof req.body?.writingIn === "string" ? req.body.writingIn : undefined;
    await stream(reply, (onEvent, signal) => conversations.ask(c.id, request, { mode, writingIn, onEvent, signal }));
  });
  // K7 · Run mode: a line typed after "!", run on this device without the AI.
  app.post<CP & { Body: { line?: unknown; confirm?: unknown } }>("/api/conversations/:id/run", async (req, reply) => {
    const c = conversations.get(req.params.id);
    if (!c) return reply.code(404).send({ error: "There is no such conversation." });
    const line = typeof req.body?.line === "string" ? req.body.line : "";
    await stream(reply, async (onEvent) => conversations.command(c.id, line, { confirm: req.body?.confirm === true, onEvent }));
  });
  app.post<CP & { Body: { choice?: Choice; comment?: unknown } }>("/api/conversations/:id/answer", async (req, reply) => {
    const choice = req.body?.choice;
    if (!choice || !["yes", "always", "auto", "no"].includes(choice)) return reply.code(400).send({ error: "Answer yes, always, auto or no." });
    const comment = typeof req.body?.comment === "string" ? req.body.comment : undefined;
    await stream(reply, (onEvent, signal) => conversations.answer(req.params.id, choice, { comment, onEvent, signal }));
  });
  // D5.12 · Save as CISC: the agent writes a function from a turn whose plan worked.
  app.post<CP & { Body: { turn?: string } }>("/api/conversations/:id/cisc", async (req, reply) => {
    const c = conversations.get(req.params.id);
    const t = c?.turns.find((x) => x.id === req.body?.turn);
    if (!c || !t) return reply.code(404).send({ error: "There is no such answer." });
    return writeCisc(functions, t.request, t.steps);
  });
  // ── D5.9 / D5.10 · skills ─────────────────────────────────────────────────
  type SP = { Params: { id: string } };
  app.get("/api/skills", async () => skills.list());
  app.put<SP & { Body: { text?: string; tests?: TestCase[] } }>("/api/skills/:id/draft", async (req) => skills.saveDraft(req.params.id, { text: req.body?.text ?? "", tests: req.body?.tests ?? [] }));
  app.delete<SP>("/api/skills/:id/draft", async (req) => { await skills.dropDraft(req.params.id); return { ok: true }; });
  app.post<SP & { Body: { draft?: boolean } }>("/api/skills/:id/tests", async (req) => skills.tests(req.params.id, !!req.body?.draft));
  app.post<SP>("/api/skills/:id/validate", async (req, reply) => {
    try { return await skills.validate(req.params.id); }
    catch (e) { if (!(e instanceof FunctionError)) throw e; return reply.code(409).send({ error: e.message, tests: skills.lastValidation }); }
  });
  app.post<SP & { Body: { version?: number } }>("/api/skills/:id/restore", async (req) => { await skills.restore(req.params.id, Number(req.body?.version)); return skills.entry(req.params.id); });

  // What a request would attach (D5.14): shown in the panel before it is sent.
  app.post<{ Body: { request?: unknown } }>("/api/conversations-preview", async (req) => {
    const { attachments, text } = await conversations.attach(typeof req.body?.request === "string" ? req.body.request : "");
    return { attachments, text };
  });

  // The agent (D4.12 chat tests; K5): which model, and a run streamed step by step (one JSON per line).
  app.get("/api/agent", async () => ({ model: functions.model?.name ?? null, ready: !!functions.model }));
  app.post<{ Body: { request?: unknown; draftOf?: unknown; skill?: unknown; skillDraft?: unknown } }>("/api/agent/run", async (req, reply) => {
    const request = typeof req.body?.request === "string" ? req.body.request : "";
    const draftOf = typeof req.body?.draftOf === "string" ? req.body.draftOf : undefined;
    const sk = typeof req.body?.skill === "string" ? skills.entry(req.body.skill) : undefined;
    const sv = sk ? (req.body?.skillDraft ? sk.draft : sk.active) ?? sk.draft ?? sk.active : undefined;
    const skill = sv ? { id: sv.id, instructions: sv.instructions, functions: sv.functions } : undefined;
    if (!functions.model) return reply.code(503).send({ error: "The agent needs a model: put DJARI_MODEL_KEY=…, DJARI_MODEL_URL=… and DJARI_MODEL=… in the project's .env file (or the environment) and restart." });
    if (!request.trim()) return reply.code(400).send({ error: "Say what the agent should do." });
    const abort = new AbortController();
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
    reply.raw.on("close", () => abort.abort());
    const send = (x: unknown) => { if (!reply.raw.writableEnded) reply.raw.write(JSON.stringify(x) + "\n"); };
    const run = await functions.agent(request, { draftOf, skill, signal: abort.signal, onEvent: send });
    send({ type: "done", run });
    reply.raw.end();
  });
  app.post<P>("/api/functions/:id/validate", async (req, reply) => {
    try { return await functions.validate(req.params.id); }
    catch (e) {
      if (!(e instanceof FunctionError)) throw e;
      // The tests' results come back too, to show which failed.
      const tests = functions.lastValidation;
      return reply.code(409).send({ error: e.message, tests });
    }
  });
  app.post<P & { Body: { version?: number } }>("/api/functions/:id/restore", async (req) => { await functions.registry.restore(req.params.id, Number(req.body?.version)); return functions.registry.entry(req.params.id); });

  app.get<{ Params: { ref: string } }>("/api/results/:ref", async (req, reply) => {
    const r = /^r_\d+$/.test(req.params.ref) ? functions.results.get(req.params.ref) : undefined;
    return r ? { ...r, shape: functions.toShape(r.ref) } : reply.code(404).send({ error: "No such result." });
  });
  app.get<{ Params: { ref: string }; Querystring: { offset?: string; limit?: string } }>("/api/results/:ref/rows", async (req, reply) => {
    if (!/^r_\d+$/.test(req.params.ref) || !functions.results.get(req.params.ref)) return reply.code(404).send({ error: "No such result." });
    return functions.results.rows(req.params.ref, Number(req.query.offset ?? 0), Number(req.query.limit ?? 100));
  });

  // ── K7 · result tabs, export, reviews ─────────────────────────────────────
  /** Kept results (by name), for the Run tab's table lists and the Open picker. */
  app.get("/api/results", async () => functions.results.savedList().map((r) => ({ ref: r.ref, name: r.savedAs!, rows: r.rows, columns: r.columns, fn: r.made?.fn ?? r.fn, createdAt: r.createdAt })));
  const isRef = (ref: string) => /^r_\d+$/.test(ref) && !!functions.results.get(ref);
  app.post<{ Params: { ref: string }; Body: RQ }>("/api/results/:ref/page", async (req, reply) =>
    isRef(req.params.ref) ? functions.results.page(req.params.ref, req.body ?? {}) : reply.code(404).send({ error: "No such result." }));
  app.post<{ Params: { ref: string }; Body: SQ }>("/api/results/:ref/sum", async (req, reply) =>
    isRef(req.params.ref) ? functions.results.sum(req.params.ref, req.body ?? { columns: [] }) : reply.code(404).send({ error: "No such result." }));
  app.post<{ Params: { ref: string }; Body: { name?: unknown } }>("/api/results/:ref/keep", async (req, reply) => {
    if (!isRef(req.params.ref)) return reply.code(404).send({ error: "No such result." });
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : "";
    if (!name) return reply.code(400).send({ error: "Give it a name." });
    if (functions.results.saved(name) && functions.results.saved(name)!.ref !== req.params.ref && !(req.body as { replace?: boolean }).replace) return reply.code(409).send({ error: `A table is already kept as ${name}.` });
    await functions.results.save(req.params.ref, name);
    return functions.results.get(req.params.ref);
  });
  /** The person's export: a result, or a whole workspace table (by its id). */
  app.post<{ Body: { table?: unknown; format?: unknown; name?: unknown; separator?: unknown } }>("/api/export", async (req, reply) => {
    const b = req.body ?? {};
    const format: ExportFormat = b.format === "csv" ? "csv" : "xlsx";
    let rel;
    try { rel = resolveTable(b.table, ws, functions.results); } catch (e) { return reply.code(404).send({ error: (e as Error).message }); }
    const out = await exportRelation(engine.connection, root, rel, { format, name: typeof b.name === "string" ? b.name : undefined, separator: b.separator === ";" ? ";" : "," }, aboutResult(rel.result, rel));
    return { file: out.file, rows: out.rows, format: out.format };
  });
  app.get<{ Params: { file: string } }>("/api/exports/:file", async (req, reply) => {
    const f = req.params.file;
    if (!/^[^/\\]+\.(xlsx|csv)$/.test(f) || f.startsWith(".")) return reply.code(400).send({ error: "Bad file name." });
    const path = join(root, "exports", f);
    if (!existsSync(path)) return reply.code(404).send({ error: "No such export." });
    reply.header("content-type", f.endsWith(".csv") ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(f)}`);
    return reply.send(createReadStream(path));
  });
  app.get<{ Params: { ref: string } }>("/api/reviews/:ref", async (req) => reviews.get(req.params.ref));
  app.put<{ Params: { ref: string }; Body: { decisions?: Record<string, unknown> } }>("/api/reviews/:ref", async (req) => reviews.decide(req.params.ref, req.body?.decisions ?? {}));
  app.post<{ Params: { ref: string }; Body: { name?: unknown } }>("/api/reviews/:ref/accepted", async (req) => reviews.accepted(req.params.ref, typeof req.body?.name === "string" ? req.body.name : undefined));

  // ── permissions (K4) ────────────────────────────────────────────────────────
  const LISTS: List[] = ["allow", "ask", "deny"], SCOPES: Scope[] = ["user", "shared", "local"];
  app.get("/api/permissions", async () => {
    const m = await functions.settings.merged();
    const rules = LISTS.flatMap((list) => m[list].map((r) => ({ list, rule: r.rule.raw, scope: r.source })));
    const disclosure = ws.list().map((f) => ({ file: f.name, level: disclosureLevel(`files/${f.name}`, m, functions.env) }));
    return { rules, defaultMode: m.defaultMode, modeFrom: m.modeFrom, files: m.files, problems: m.problems, disclosure };
  });
  app.post<{ Body: { list?: List; rule?: string; scope?: Scope } }>("/api/permissions/rules", async (req, reply) => {
    const { list, rule, scope } = req.body ?? {};
    if (!list || !LISTS.includes(list) || typeof rule !== "string" || (scope && !SCOPES.includes(scope))) return reply.code(400).send({ error: "A rule needs a list (allow, ask, deny) and text." });
    try { await functions.settings.addRule(list, rule, scope ?? "local"); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { ok: true };
  });
  app.delete<{ Body: { list?: List; rule?: string; scope?: Scope } }>("/api/permissions/rules", async (req, reply) => {
    const { list, rule, scope } = req.body ?? {};
    if (!list || !LISTS.includes(list) || typeof rule !== "string" || !scope || !SCOPES.includes(scope)) return reply.code(400).send({ error: "Name the list, the rule and its file." });
    await functions.settings.removeRule(list, rule, scope);
    return { ok: true };
  });
  // The three settings files as written: read, and replaced by hand from the permissions screen.
  app.get("/api/permissions/files", async () => Promise.all(SCOPES.map(async (scope) => ({ scope, ...(await functions.settings.readText(scope)) }))));
  app.put<{ Params: { scope: string }; Body: { text?: unknown } }>("/api/permissions/files/:scope", async (req, reply) => {
    const scope = req.params.scope as Scope;
    if (!SCOPES.includes(scope) || typeof req.body?.text !== "string") return reply.code(400).send({ error: "Name the file (user, shared, local) and give its text." });
    try { await functions.settings.writeText(scope, req.body.text); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { ok: true };
  });
  app.put<{ Body: { mode?: Mode; scope?: Scope } }>("/api/permissions/mode", async (req, reply) => {
    const { mode, scope } = req.body ?? {};
    if (!mode || !MODES.includes(mode)) return reply.code(400).send({ error: "Unknown mode." });
    await functions.settings.setDefaultMode(mode, scope ?? "local");
    return { ok: true };
  });
  app.put<{ Body: { file?: string; level?: number } }>("/api/permissions/disclosure", async (req, reply) => {
    const { file, level } = req.body ?? {};
    try { await functions.setDisclosure(String(file ?? ""), Number(level)); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    return { ok: true };
  });
  app.get<{ Querystring: { limit?: string } }>("/api/calls", async (req) => functions.log.recent(Math.min(1000, Number(req.query.limit ?? 200))));

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof FunctionError) return reply.code(400).send({ error: err.message });
    if (err instanceof QueryError) return reply.code(400).send({ error: err.message });
    // Never echo engine messages: they can quote values (P1). The detail goes to the log.
    app.log.error(err);
    const e = err as { statusCode?: number; message?: string };
    const status = e.statusCode && e.statusCode < 500 ? e.statusCode : 500;
    return reply.code(status).send({ error: status === 500 ? "Something went wrong in the local server." : e.message });
  });

  // The folder is the truth: look at it every few seconds (syncMs: 0 turns it off; tests call sync() themselves).
  let syncing: Promise<void> | null = null;
  const sync = () => (syncing ??= ws.sync().then((r) => { if (r.added.length || r.changed.length) queue.wake(); }).catch((e) => app.log.error(e)).finally(() => { syncing = null; }));
  const syncTimer = (opts.syncMs ?? 3000) > 0 ? setInterval(() => void sync(), opts.syncMs ?? 3000) : undefined;
  syncTimer?.unref();
  app.addHook("onClose", async () => { clearInterval(syncTimer); await syncing; await queue.idle(); await engine.close(); });
  await queue.resume();
  return { sync, app, ws, engine, queue, notes, functions, conversations, skills, reviews };
}
