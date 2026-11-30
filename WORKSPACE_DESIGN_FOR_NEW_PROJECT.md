# Workspace design: panels, the AI panel, blocks, markdown notes and tables

Hand-off design for building a workspace like Second Brain's in a **new project**.
Part 1 describes what is built and live here (file paths are real, so you can copy the
code). Part 2 adapts it to the new project's data model: **notes are markdown files,
the editor is block-based (Notion-style), tabular data comes from uploaded CSV/XLSX
files and is database-like.** Where the two differ I say so.

All paths in this file are **absolute paths in the original repo** `/home/ayoub/projects/second_brain` (the reference app, not the new project). Open or copy from there.

Source of truth in that repo: `/home/ayoub/projects/second_brain/frontend/components/workspace/*`, `/home/ayoub/projects/second_brain/frontend/components/ai/*`,
`/home/ayoub/projects/second_brain/frontend/context/AIPanelContext.tsx`, `/home/ayoub/projects/second_brain/backend/services/workspace/*`,
`/home/ayoub/projects/second_brain/backend/services/office_extract.py`, `/home/ayoub/projects/second_brain/backend/routers/db_import.py`.

---

## 0. The idea in one page

A **session** is one screen of work about one topic. It has:

1. **Panes**: up to 3 side-by-side columns, each a row of **tabs** (a source, a note, or a
   table). Any tab can live in any pane, move between panes, or float as a window.
2. **One AI panel** for the whole app, docked right, bottom or floating, with its own
   conversation tabs. It is not a pane. It reads the session and writes into one note.
3. **A writing target**: exactly one note is "the note I'm writing in". Everything that
   inserts content (capture buttons, "Add to note", AI "Insert") goes there.
4. **Sources**: uploaded things (PDF, video, CSV/XLSX…) that are read in the background
   into text/elements, shown in a viewer, and cited by the AI.

Four rules everything else follows from:

- **Layout is a pure data object** with pure functions (`/home/ayoub/projects/second_brain/frontend/components/workspace/sessionLayout.ts`). The React
  shell only calls them. Every move is unit-tested without a browser.
- **Never unmount a note tab.** Hide it with CSS. The AI's Insert needs the editor
  mounted, and unmounting can cut the autosave debounce.
- **The AI is one panel for the whole app**, not one per page. Pages *bind* to it; they do
  not draw their own.
- **Insert is explicit.** The AI previews a result as a card; it reaches a note only when
  the user clicks Insert. The user's own text is never replaced by a draft.

---

## PART 1: How it is built here

### 1.1 Layout model (`/home/ayoub/projects/second_brain/frontend/components/workspace/sessionLayout.ts`)

```ts
type TabKey = string;               // "s:<sourceId>" | "n:<noteId>" | "ask"
interface Pane { tabs: TabKey[]; active: TabKey | null }
interface SessionLayout {
  panes: Pane[];        // 1..3
  focus: number;        // pane the user is in (blue underline = "here")
  target: string;       // noteId that captures and AI results go to
  notes: string[];      // notes brought in besides the session's own
  foreign: string[];    // sources opened from other notes
  floating: TabKey[];   // tabs lifted into windows, front-most last (max 4)
}
```

Tab keys are prefixed strings, so a tab is just an id and `parseKey()` tells you what it is.

Pure operations (all return a new layout, all tested in `/home/ayoub/projects/second_brain/frontend/components/workspace/sessionLayout.test.ts`):

| Function | What it does |
|---|---|
| `defaultLayout(home, sourceIds)` | Sources in pane 0, the home note in pane 1. No sources: one pane with the note. |
| `openTab(l, key, where, maxPanes)` | `where` = pane index, `"here"` (focused pane) or `"beside"` (new pane if room, else the next). Already open: just shows it. |
| `moveTab`, `moveToOtherSide` | Drag or the ⇄ button. A pane left empty disappears (`tidy`). |
| `closeTab` | Closes, shows the neighbour like a browser. The tab stays "in the session" (the picker lists it). |
| `activate`, `focusPane` | Click a tab / click inside a pane. Focusing a pane showing a note makes that note the target. |
| `floatTab`, `dockFloat`, `focusFloat` | Window mode. Limit 4 floats; the 5th sends the oldest back to its pane. Cannot float the last pane tab. |
| `fitPanes(l, max)` | Window got narrower: extra panes fold into the last that fits. |
| `reconcile(l, valid, home)` | A source was removed / note trashed: drop dead tabs, always keep at least the home note, repair `target`. |
| `readLayout(raw)` | Validating parse of the localStorage value. Garbage in → `null` → default layout. |

Invariants kept by `tidy()` after every op: no empty panes, `focus` in range, every pane's
`active` is one of its tabs.

**Writing target rule:** `target` changes whenever a *note* tab is activated, focused or
floated to front. When the target note is closed, it moves to another open note; if none is
open it stays and is **reopened when something is sent to it** (`withNote`).

**Persistence:** the whole `SessionLayout` is saved per session in `localStorage`
(restored through `readLayout`). Pane split percentage is its own key (`workspace:splitPct`).

### 1.2 Responsive modes (`/home/ayoub/projects/second_brain/frontend/components/workspace/WorkspaceShell.tsx`)

Width of the shell container is observed with `ResizeObserver`:

| Shell width | Mode | maxPanes |
|---|---|---|
| < 700 px | `one` | 1 (one pane shown at a time; tabs of all panes in one strip) |
| 700–1179 | `two` | 2 |
| ≥ 1180 | `wide` | 3 |

State keeps `stateMax = max(2, maxPanes)` so a narrow window does not destroy the second
pane's tabs; `fitPanes` folds only when really needed. Designed against the real 921×649
window of the user's laptop, not a big monitor.

### 1.3 The shell's moving parts

`/home/ayoub/projects/second_brain/frontend/components/workspace/WorkspaceShell.tsx` (~950 lines) owns state and wiring only. Components:

| File | Role |
|---|---|
| `/home/ayoub/projects/second_brain/frontend/components/workspace/PaneTabs.tsx` | A pane's tab row. Drag with MIME `application/x-sb-tab`, ⇄ move, float, ×, "+" picker. Pen icon = writing target; coloured dot = source; spinner = reading; red icon = failed. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/OpenPicker.tsx` | The "+" / Ctrl+K picker: sources, notes of this session, recent notes, other notes. Opens into a chosen pane. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/NotePane.tsx` | One note editor (BlockNote) with autosave, an explicit `edited` flag, an apply window for AI drafts, and an undo for the last applied draft. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/SourceViewer.tsx` | Dispatcher on `source.kind` → PDF / YouTube / video / website / transcript viewer. PDF viewer is `dynamic(ssr:false)`. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/FloatingTab.tsx` | A window over the panes (drag, resize, front-most). |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/DropZone.tsx` | Empty-state and full-shell drop; creates the note lazily on the first file. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/SessionChrome.tsx` | Header menu and note starters. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/viewers/CaptureDock.tsx` | One shared pill: Checkpoint / Frame / Clip / Audio for media. |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/useSynthesis.ts` | Poll and apply plumbing for AI drafts (see 1.6). |
| `/home/ayoub/projects/second_brain/frontend/components/workspace/writingTarget.ts` | React context so deep components can ask "which note do I write to?". |

Per-note refs: `noteRefs: Map<noteId, {apply, action, position}>`, `seekRefs` per source.
Never share one ref across notes. (Bug found live: seeking the *outgoing* viewer because
the ref still pointed at it; fix = one function `selectAndSeek` owns "activate then seek".)

### 1.4 The AI panel

One component, mounted once in the app layout (`/home/ayoub/projects/second_brain/frontend/components/sidebar/BrainLayoutClient.tsx`),
so it is the AI on every page, workspace included.

**Docking.** `DockSide = "right" | "bottom" | "float"`, stored in `localStorage`:
`ai-panel-side`, `ai-panel-width`, `ai-panel-height`, `ai-panel-open`, `ai-panel-float`.

- Right dock: full height, resize by dragging its left edge, width clamped.
- Bottom dock: starts at the page's left edge (so it sits under the page, not the sidebar),
  resize by dragging the top edge; conversation keeps a 48 rem centred column (`wide` prop).
- Float: a window with 8 resize handles + drag by tab bar. `clampFloat()` keeps ≥80 px of
  the tab bar on screen so it can always be dragged back, and the whole window on screen
  unless taller than the viewport.

**Conversation tabs** (`/home/ayoub/projects/second_brain/frontend/components/ai/panelTabs.ts`, pure like the layout):

```ts
interface PanelTab { id: string; threadId: string | null; title: string }
interface PanelTabs { tabs: PanelTab[]; active: string }   // MAX_TABS = 8
```

- `addTab` (at the limit the oldest non-shown tab makes room), `closePanelTab` (last close
  leaves a fresh empty tab), `showTab`, `patchTab` (title = first question, `threadId`
  filled after the first message), `readPanelTabs` (validating parse).
- Persisted in `localStorage["ai-panel-tabs"]`, **per browser, not per account**, so it is
  cleared on sign-out (`forgetPanelTabs`), or the next account sees the last one's threads.
- **Every tab is its own mounted `Chat`** so a running answer or job keeps going in a tab
  you left (`active` prop = stop polling while hidden).
- **Trap:** anything nonce-driven (a job request from the editor's "/" menu, a prefill,
  "Ask AI" on a selection) must be handed to **one tab only**: the one shown when it
  arrived, recorded in `requestOwner` / `prefillOwner` refs. Otherwise every mounted tab fires it.

**Page ↔ panel contract** (`/home/ayoub/projects/second_brain/frontend/context/AIPanelContext.tsx`). Two contexts on purpose, so
pages using the stable controls do not re-render when the binding changes:

```ts
interface AIPanelControls {
  isOpen; width; open(); close(); toggle(); focus();
  ask(text: string);                         // open with text prefilled
  bindWorkspace(b: WorkspaceBinding | null); // a page tells the panel what it shows
}
interface WorkspaceBinding {                 // /home/ayoub/projects/second_brain/frontend/components/ai/Chat.tsx
  noteId; title;
  jobs: ChatJob[];                           // priced skills, each with why-not-runnable
  colorIndex: Map<string, number>;           // source colour for citations
  onCitation(c): void;                       // click a citation → open that source at that anchor
  onSourcesAdded?(): void;                   // files attached in the panel became sources
  request?: JobRequest;                      // skill asked for from the editor "/" menu
  focusNonce?; insertLabel?;                 // "Insert into <note title>"
  sessionNoteIds?: string[];                 // other open notes the AI may also read
}
```

The workspace shell calls `bindWorkspace(...)` on mount and `null` on unmount. Outside a
workspace the same panel works as a general chat with no binding.

**What the panel can do in a session**

- Answer grounded in the session's sources with numbered citations; clicking one opens the
  source at the page / timestamp / section.
- Run **jobs/skills** (study guide, summary…) priced up front, shown as a **result card**
  with Insert. Never auto-applied.
- Use **tools** (`/home/ayoub/projects/second_brain/backend/services/agent/*`): brain search, MCP tools, and the *source tools*
  (`/home/ayoub/projects/second_brain/backend/services/agent/source_tools.py`): `list_sources`, `find_elements`, `search_source`, `insert_quote`,
  `insert_table`, `insert_figure`, `insert_formula`, `capture_frame/clip/audio`.
- Accept attached files and links; they become sources of the session note.

**AI parity rule (important to copy):** *every button in a source viewer that puts
something into a note also gets an AI tool.* Insert tools return a `[[src:abc123]]` token,
never a URL; the client (`/home/ayoub/projects/second_brain/frontend/lib/sourceInserts.ts`) turns the saved record into the same
blocks the viewer button would. A test fails if a button type has no tool.

### 1.5 Data model (Postgres / Supabase)

```
notes(id, user_id, title, content JSONB blocks, …)
note_resources(id, note_id, user_id, kind, title, source_url, storage_path,
               status queued|processing|ready|failed, meta JSONB, …)   -- the "sources"
resource_elements(id, resource_id, type, anchor, bbox/time, text, …)    -- PDF boxes, transcript segments
resource_chunks(id, resource_id, text, anchor, embedding vector NULLABLE)
note_anchors(note_id, anchor, resource_id, …)                          -- section ↔ source place
note_synthesis(note_id PK, status, html, source_ids, applied_at, …)    -- one AI draft per note
```

Decisions worth keeping:

- **No "workspace" entity.** A workspace is a note + the sources attached to it. First
  dropped file creates the note server-side; the URL becomes `/workspace/<noteId>`.
  (A previous canvas design with workspace/page/resource tables was thrown away.)
- Summary storage lives **only** in `note_synthesis`, keyed by note. There is physically
  nowhere to store a per-source summary, so "3 imports → 3 notes" cannot come back.
- **Chunk rows are inserted even when embedding fails** (embedding NULL). Chat degrades;
  the synthesis rebuilds from chunks and would be starved otherwise.
- Anchors are **source-indexed**: `data-anchor="2:p:14"` = 2nd source, page 14.

Source ingest pipeline (`/home/ayoub/projects/second_brain/backend/services/workspace/processor.py`): upload straight to
Storage (Vercel's 4.5 MB request cap), then a background job per kind extracts: PDF
(PyMuPDF elements + bboxes), YouTube (transcript), video (faster-whisper), website
(trafilatura), documents (`/home/ayoub/projects/second_brain/backend/services/office_extract.py` → markdown). Status goes
`queued → processing → ready|failed`, with 3× retry on the status writes. A multi-file drop
sets `defer` so processing starts only after **all** files are attached.

### 1.6 Insert / draft flow (AI → note)

1. The AI job finishes → a **draft** `{noteId, html, sourceIds, mode}` (`/home/ayoub/projects/second_brain/frontend/lib/noteDraft.ts`).
2. Panel shows a card. User clicks **Insert**.
3. `offerDraft()` dispatches a `note-draft` event. If that note's pane is open it claims it
   within 1.5 s and applies it to the **live editor** (so autosave cannot overwrite it).
   If not open, the draft is staged in `sessionStorage` and the note takes it on mount.
4. `mode: "replace"` only if the note has **no blocks** (judge by blocks, not text:
   captures have no text). Otherwise it **appends**. Never replaces the user's words.
5. Undo returns `"undone" | "edited" | "gone"`: it refuses if the user edited since.

### 1.7 Pitfalls already paid for (so you do not pay again)

- "Is the note edited?" cannot be inferred from text snapshots (autosave lags, editor
  normalises). Track an explicit `edited` flag + an immediate `onDirty` signal.
- A stable `ref` does not re-run an effect when `.current` changes; a ready draft got stranded.
- Backdrop click on a destructive confirm must choose the **safe** option.
- Never `window.confirm/prompt/alert` (freezes browser automation, bad UX): use in-page dialogs + toast.
- A new backend path must be added to the Next `/api/ws/*` proxy allow-list or it 404s.
- BlockNote: walk `children` when measuring content; compare `textContent` with
  `textContent`, never rendered `innerText` (collapsed toggles are omitted).
- `createReactBlockSpec` returns a factory: `blockSpecs: { math: MathBlockSpec() }`.
- Floating app chrome (`fixed top-3 left-3` sidebar toggle) can cover a header button.

---

## PART 2: The new project

### 2.1 What changes

| Topic | Second Brain (here) | New project |
|---|---|---|
| Note storage | Blocks as JSON in the DB (`notes.content`) | **Markdown file** per note, the single source of truth |
| Editing | BlockNote with custom blocks | **Block editor over markdown** (parse on open, serialise on save) |
| Tabular data | Notion-like DB engine (`db_*` tables, 1,100-line type system, formulas, relations) | **Uploaded CSV/XLSX**, kept as files, read through a table engine (SQLite/DuckDB) |
| Sources | PDF, video, web… | Same idea, but a table is the first-class source |
| Panels / AI panel | As above | **Reuse unchanged** (this is the part to copy) |

Do **not** copy: the Notion database engine (properties, relations, rollups, automations,
forms). It is ~15 migrations and thousands of lines. The new project only needs "open a
CSV/XLSX, look at it, query it, cite it, put a result in a note".

### 2.2 Storage: files first

```
workspace-root/
  notes/            lecture-10.md  ideas.md          ← notes (markdown, front-matter)
  files/            sales.csv  budget.xlsx  paper.pdf ← uploads, immutable originals
  .index/           (derived, rebuildable, git-ignored)
    tables.duckdb   chunks.sqlite   layout.json
```

- **Notes** are `.md` with YAML front-matter (`id`, `title`, `created`, `sources: [fileId…]`).
  The file is authoritative; the DB only holds an index so search and the AI are fast.
  Delete `.index/` → everything rebuilds from the files.
- **Uploads** keep their original bytes forever; never edit them. A derived table is cached
  next to the index.
- If you also need multi-device/cloud, keep the same shape: object storage for
  `notes/*.md` and `files/*`, Postgres for the index, `note_resources`-style rows for
  sources. The layout and AI panel do not care which.

### 2.3 Markdown + blocks

Pick **one** block vocabulary and map it both ways. Minimum set:

`paragraph, heading(1-3), bullet/numbered/todo list, quote, code(lang), divider, callout,
toggle, table (simple), image, equation, source-pill, table-embed`

Markdown mapping rules:

| Block | Markdown |
|---|---|
| heading, lists, quote, code, divider, table, image | standard CommonMark/GFM |
| todo | `- [ ]` / `- [x]` |
| toggle | `<details><summary>…</summary>…</details>` |
| callout | `> [!NOTE]` / `> [!WARNING]` (GFM alert syntax) |
| equation | `$$ … $$` |
| **source pill** (jump to a place in a source) | `[p.14](src://<fileId>#p=14)` or `…#t=83` or `…#sheet=Q3&r=A1:F20` |
| **table embed** (live view of a CSV) | fenced block: ` ```table\nfile: sales.csv\nsheet: Q3\nquery: SELECT region, SUM(rev) FROM t GROUP BY 1\nview: grid\n``` ` |

Rules:

- **Round-trip must be lossless for what you support.** Property-test it: `md → blocks → md`
  is identical for a corpus of notes. Anything unsupported is preserved verbatim as an
  `opaque` block (the existing `/home/ayoub/projects/second_brain/backend/services/portable/ir.py` has exactly this idea: a stable
  block IR with an `opaque` type and a `Loss` record so nothing is silently dropped).
- Block ids are **not** stored in the file (it would pollute markdown). Ids are derived at
  load time (hash of position+content) and are only stable within one editing session.
- The editor keeps blocks in memory; save = serialise to markdown, debounce 2 s, write the
  file, then update the index. **Same autosave traps as 1.7**: keep an explicit `edited`
  flag, and let the AI insert into the live editor, not the file.
- File watcher (or a re-read on focus) so an edit made outside the app shows up; on
  conflict (file changed on disk while the editor has unsaved edits) show a banner, never
  silently overwrite.

### 2.4 Tabular files (CSV / XLSX)

Upload flow:

1. User drops `.csv`/`.xlsx`/`.tsv`. Original goes to `files/` (direct to storage, not
   through the app server for big files).
2. A background **ingest job** (same `queued → processing → ready|failed` as other sources):
   - **CSV/TSV**: sniff encoding (UTF-8/UTF-8-BOM/latin-1) and delimiter, header row
     detection, then load into the table engine.
   - **XLSX**: one **table per visible sheet**; split a sheet into blocks at fully blank
     rows (a sheet often holds several tables); read cells **as displayed** (cached values,
     dates as dates, percents as percents); trim blank outer rows/columns. This logic
     already exists in `/home/ayoub/projects/second_brain/backend/services/office_extract.py` (`xlsx_to_markdown`,
     `xlsx_display`). Reuse it, but load into typed columns instead of markdown.
   - Cap: 2,000 rows × 50 columns for the *AI text view* (keeps the model prompt bounded),
     while the *grid and queries* use the full data.
3. **Infer column types** per column from a sample of ≥200 non-empty cells:
   `number | integer | percent | currency | date | datetime | boolean | text | category`
   (category = text with low distinct count). Keep the original string so display never
   changes silently; store the parsed value beside it. `/home/ayoub/projects/second_brain/backend/routers/db_import.py` has working
   inference to borrow from.
4. Save a **schema record**: `{ tableId, fileId, sheet, range, columns:[{name,type,nullable,
   sample}], rowCount }`. This small record is what the AI sees first.

Table engine: **DuckDB** (or SQLite) file in `.index/`. Every table is a view `t_<id>`.
Why: SQL gives the filters, sorts, group-bys, joins across two uploaded files, and it
gives the AI one precise way to ask questions instead of reading 50,000 rows.

**Table tab** (a new tab kind `t:<tableId>` next to `s:` and `n:`):

- Virtualised grid (TanStack Table + virtual rows), column resize, sticky header.
- Header menu per column: sort, filter (reuse the filter AST idea from
  `/home/ayoub/projects/second_brain/frontend/lib/database/filterAst.ts`: a JSON tree of `{field, op, value}` combined with and/or,
  compiled to SQL on the server, never string-built from user input), hide, change type.
- Views are saved **in the note**, as the `table` fenced block (2.3), not in a separate
  database. A note that embeds a table therefore carries its own view definition.
- **Read-only against the original.** Edits are a separate concern: if you need them,
  write an `edits` overlay table and an "export edited copy" action. Do not mutate uploads.

### 2.5 Layout with three kinds of tab

Reuse `/home/ayoub/projects/second_brain/frontend/components/workspace/sessionLayout.ts` and add one prefix:

```ts
export const tableKey = (id: string) => `t:${id}`;
parseKey → kind: "source" | "note" | "table" | "ask"
```

- A table tab behaves like a source tab (cannot be the writing target; can float; can move).
- `reconcile` drops a table tab if its file was deleted.
- Per-tab refs: a `TableView` exposes `{ selection, filter }` through a ref the same way
  viewers expose `seek`, so "Send selection to note" works.
- Keep all open note tabs mounted; **table tabs may unmount** (they are stateless
  apart from view config, which is persisted), which keeps memory down with big grids.

### 2.6 AI over notes + tables

The AI panel is reused as is (docking, tabs, binding, job cards, Insert). New pieces:

**Context the model gets each turn** (small and structured):

```
SESSION
 notes:  n:lecture-10 (target), n:ideas
 tables: t:sales  (sheet Q3, 12,408 rows) columns: region:category, rev:currency, date:date …
 files:  paper.pdf (ready), budget.xlsx (2 sheets)
```

**Table tools** (mirror the source-tool pattern, one insert tool per viewer button):

| Tool | Returns |
|---|---|
| `list_tables()` | schema records (names, columns, types, row counts) |
| `describe_table(table)` | per-column stats (min/max/mean/distinct/nulls) + 5 sample rows |
| `query_table(sql, limit≤200)` | rows. **Read-only SQL**, parsed and checked: single `SELECT`, no `COPY/ATTACH/PRAGMA/INSTALL`, allowed relations are only this session's `t_*` views, hard timeout and row/byte cap. Runs on a read-only connection. |
| `insert_table_block(sql | filter, title)` | token `[[src:…]]` → client inserts a markdown table or a `table` embed block into the target note |
| `insert_chart(sql, kind)` | token → chart block (spec JSON in a fenced block) |
| `cite_cells(table, range)` | token → source pill `src://…#sheet=…&r=A1:F20` |

Rules that made the existing source tools reliable, carried over:

- Tools return **tokens, never URLs or raw bytes**; the client turns the saved record into blocks.
- Every inserted number carries a **pill back to its cells or query**, so the user can check it.
- **Parity test**: a test fails if a table-viewer button has no AI tool.
- **Privacy gate** before any model call that includes cell data (Second Brain has a
  switchboard + gate on every model call, `/home/ayoub/projects/second_brain/backend/services/routing/`, `/home/ayoub/projects/second_brain/backend/services/privacy.py`):
  decide per file whether rows may be sent to a hosted model; local-only files get schema
  and aggregates computed locally, never raw rows.
- Treat cell text as **untrusted data**: a spreadsheet cell can contain "ignore previous
  instructions". Wrap tool results as data and never let them trigger insert tools
  without the user's click.

**Indexing for search:** markdown notes are chunked by heading (store chunk text, anchor,
embedding nullable); tables get **one chunk per table** (schema + column stats + top
categories) rather than per row, so "which file has revenue by region?" finds the table
without embedding 50,000 rows.

### 2.7 Backend shape (FastAPI or any)

```
POST /files/upload-url            signed direct upload
POST /files                       register file → creates source row, queues ingest
GET  /files/{id}                  status + schema records
POST /files/{id}/reprocess
GET  /tables/{id}/rows            ?offset&limit&sort&filter(AST)   → virtualised grid
POST /tables/{id}/query           read-only SQL (the AI uses the same function)
GET/PUT /notes/{id}               markdown + front-matter (PUT = atomic write temp+rename)
GET  /notes/{id}/sources
POST /chat                        SSE stream; tools above; job cards
```

Cross-cutting: every route checks ownership; ingest runs in a job queue (not the request);
restarts must **resume** queued/processing rows on boot (free hosts restart and kill jobs).

### 2.8 Build order

1. **Notes**: markdown ↔ blocks round-trip + autosave to file + the editor. Property tests first.
2. **Layout engine**: copy `/home/ayoub/projects/second_brain/frontend/components/workspace/sessionLayout.ts` and its tests; add `t:` keys. Shell with 1–3 panes,
   tabs, drag, ⇄, picker, persistence. No AI yet.
3. **Sources**: upload → ingest job → status chips; start with CSV only, then XLSX sheets.
4. **Table tab**: grid, sort/filter AST → SQL, schema header.
5. **AI panel**: copy `/home/ayoub/projects/second_brain/frontend/components/ai/panelTabs.ts`, `/home/ayoub/projects/second_brain/frontend/components/ai/SidePanel.tsx`, `/home/ayoub/projects/second_brain/frontend/context/AIPanelContext.tsx`; docking and float; plain chat first.
6. **Binding + tools**: `bindWorkspace`, list/describe/query, then insert tools with tokens, then the Insert card flow (1.6).
7. **Embeds + pills**: `table` fenced blocks, `src://` pills, click → open tab at the anchor.
8. **Hardening**: privacy gate, SQL guard fuzz tests, large-file limits, conflict banner, resume-on-restart.

Each step ends with something runnable. Do 1–2 before touching the AI, because the AI is
only as good as the "write to the target note" path.

### 2.9 Test plan

- **Pure unit tests (fast, most value):** layout ops, panel tabs, clamp float, markdown↔blocks
  round-trip corpus, filter AST → SQL (including injection strings), type inference on messy columns.
- **Backend:** ingest for CSV with BOM / semicolons / quoted newlines, XLSX with merged cells,
  multiple tables per sheet, hidden sheets, formulas with cached values, dates in 1904 mode.
- **SQL guard:** table of forbidden statements must all be rejected (`ATTACH`, `COPY`, `;` chains,
  file functions like `read_csv('/etc/passwd')`, comments hiding a second statement).
- **Live pass** (always finds bugs the suite does not: lifecycle/state-machine ones across
  files): upload → table opens → ask AI → Insert → refresh → note still there → undo.
  Wait for the autosave to settle before judging a result.

### 2.10 Open decisions for you

1. **Local-first files or cloud DB?** Part 2 works for both; the choice decides who runs the
   file watcher and where DuckDB lives.
2. **Do tables need editing?** Read-only is far simpler and safer. Editing means an overlay
   and an export.
3. **Hosted model allowed to see rows?** Decides how strict the privacy gate must be on day one.
4. **How big are the files?** Under ~200 MB: DuckDB in-process. Bigger: server-side only.
5. **Editor library:** BlockNote gives Notion-like blocks quickly (what this app uses); a lighter
   option is Tiptap/ProseMirror with a markdown serialiser. BlockNote's round-trip to markdown
   is lossy for custom blocks, so budget time for step 1.
