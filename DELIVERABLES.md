# Djari: scope and deliverables

This file sets the project scope. The design is in `WORKSPACE_DESIGN_FOR_NEW_PROJECT.md`,
and the screens are on the canvas: https://claude.ai/artifact/2NRFatxi4sGWwoGr6jAjoP

**Where this file and the design doc disagree, this file wins.** In particular, the
principles below replace the design doc's 2.6 on what the AI may see. The AI never
reads rows, and `query_table` does not return rows to the model.

The work is split into **kits**. A kit is a self-contained package with one job, a fixed
list of deliverables, and a clear interface the next kits build on. Kits are built in
order. A kit is closed when every item in its "Done when" list passes.

| # | Kit | Its job | Built on |
|---|---|---|---|
| K1 | **Panels** | Panes, tabs, windows, and how the user controls them | nothing |
| K2 | **Sources (tabular first)** | Upload CSV/XLSX, read them, show them as tables | K1 |
| K3 | **Notes** | Markdown notes edited as blocks, saved to files | K1, K2 |
| K4 | **Functions** | The local function library (RISC + CISC), permissions, and the Function Studio tabs to build and test functions | K2, K3 |
| K5 | **AI agent** | A data-blind AI that plans with functions, asks permission, and uses skills; the Skills tab of the studio | K1–K4 |
| K6 | **Integration & hardening** | End-to-end pass, limits, security tests | K1–K5 |
| K7 | **Workbench** | Reconcile lists across files and consolidate monthly exports: functions you run yourself or through the AI, results exported as files | K1–K6 |
| — | **Parking lot** | Every idea that is not in K1–K6 | — |

---

## Principles (apply to every kit)

### P1 · The AI never sees the data

- **The model sees only:** file names, table names, **column names and column types**,
  row counts, the function catalog, and the *shape* of results.
- **The model never sees:** cell values, sample rows, statistics (min, max, mean), the
  distinct values of a column, or file bytes.
- **All work on data is done by local functions.** The model only chooses which function
  to call and with which parameters.
- **Results stay local.** A function returns a **result handle** (`r_12`) that points to a
  table kept in local DuckDB. The model gets back only
  `{ ref: "r_12", rows: 4, columns: [region:category, rev:currency] }`.
- **Answers are templates.** The model writes text with holes, for example
  "The highest revenue is `{{r_12.rev}}` in `{{r_12.region}}`". The app fills the holes on
  the user's device, so the numbers appear on screen but never reach the model.
- **Values the user types are allowed.** If the user writes "only APAC", the model can pass
  `"APAC"` as a parameter, because the user gave it. A local function checks the value exists
  (`column_has_value`) and returns only yes or no.
- **Disclosure levels, per file.** Messy data (two spellings of one region, dates stored
  as text) can't be fixed by an AI that sees nothing, so each file has a level the user can
  raise:

  | Level | The AI may see | Default |
  |---|---|---|
  | **0** | File, column and type names, row counts, result shapes | **yes, every file** |
  | **1** | Level 0 + the distinct values of category columns, and totals (sum, min, max, count) | no |
  | **2** | Level 1 + a few sample rows (max 20) | no |

  A level is stored as a permission rule (see P3: `Disclose(file:sales.csv, level:1)`).
  Raising a level **always asks**, in every mode, and the shape filter (D4.6) enforces the
  level on every result.

### P2 · Two kinds of function: RISC and CISC

- **RISC = atomic.** One small, simple step that does one thing, for example
  `read_columns`, `filter`, `sort`, `max`, `compare_columns`, `join`. The model can chain
  them to do something new. More model round-trips, so slower, but flexible.
- **CISC = a complex function with its own code** (decided 2026-11-19). Like a RISC
  function, but it does a bigger job in one go, for example `merge_files` or `find_highest`:
  its own implementation (usually one SQL query plus its own checks), not a chain of RISC
  steps. It runs **locally in one call**. CISC functions are JavaScript, written and edited in
  the studio, and run in a sandbox (QuickJS in its own worker thread: no files, no network,
  a time and a memory limit); their only access to data is `lib`, whose every query passes
  the SQL guard, and they return a result handle, so values can't leave. Their code may call
  RISC functions (`lib.risc.sort(…)`), and can stop with a message (`lib.stop(…)`).
- **The AI sends one plan per task, not one call at a time.** For a task no recipe
  covers, the model writes the whole chain of RISC steps in one answer (a *pipeline*,
  for example `read_columns → filter → group_by → sort → limit`). The pipeline is checked
  against the permission rules (P3), approved once, and run locally in one go. So new tasks
  are fast too; CISC is kept for reliability and reuse.
- **Save as CISC (the agent's job).** When a RISC pipeline worked, the AI agent writes a new
  CISC function from it: its own implementation (for example one proper query), not the
  steps stitched together. It arrives in the studio as a draft; you read the code, change it
  if needed, test and validate it. You don't compose steps or create functions by hand.
- Both kinds share one **function manifest**: id, tier (`risc`/`cisc`), description
  (what the model reads), typed parameters, result shape, effect (`read`, `compute`
  or `write`), default permission, version, and test cases.

Examples:

| CISC function | What its code does |
|---|---|
| `merge_files(a, b, name)` | checks both tables have the same columns and types, then one `UNION ALL BY NAME` query, kept under the name |
| `find_highest(table, column, n)` | checks the column is a number, then one query: `ORDER BY column DESC LIMIT n` |
| `totals_by(table, group, value)` | checks the value column, then one query: `GROUP BY group`, `sum(value)`, largest first |
| `compare_periods(table, date, value, p1, p2)` | one query: the total in period 2 minus the total in period 1 |
| `dedupe(table)` | one query: `SELECT DISTINCT *` |

### P3 · Permissions: an exact copy of Claude Code's system

Checked against the official docs on 2026-11-19 (code.claude.com/docs/en/permissions,
/settings, /permission-modes). Claude Code checks **tool** calls; Djari checks **function**
calls. Everything else is copied as is. The left column says what it is in Claude Code.

**Where rules live** (same files, same merge)

| Claude Code | Djari | Who it affects |
|---|---|---|
| `~/.claude/settings.json` | `~/.djari/settings.json` | the user, every workspace |
| `.claude/settings.json` | `<workspace>/.djari/settings.json` | everyone who opens this workspace |
| `.claude/settings.local.json` | `<workspace>/.djari/settings.local.json` | the user, this workspace only |
| managed settings | parking lot (no organisations in v1) | — |

```json
{ "permissions": {
    "defaultMode": "default",
    "allow": ["read_columns", "aggregate", "Skill(monthly-report)"],
    "ask":   ["save_table(name:final_*)"],
    "deny":  ["delete_table", "read_columns(file:files/hr/**)"]
} }
```

- **Precedence:** local > shared > user for single values such as `defaultMode`.
- **Lists merge:** `allow`, `ask` and `deny` from all files are combined, not replaced.
- **A deny in any file blocks** an allow in any other file.
- **Edits apply live:** settings files are watched; a change applies from the next call.

**Rule syntax:** `Function` or `Function(specifier)`, like `Tool` / `Tool(specifier)`.

- `aggregate` matches every call of `aggregate`. `aggregate(*)` is the same thing.
- `filter(table:sales)` matches only calls whose parameter `table` is `sales`.
- `*` matches any text: `save_table(name:report_*)`.
- File paths use gitignore patterns, like Claude Code's `Read(...)`:
  `read_columns(file:files/hr/**)`. As in the docs: `/x` is anchored at the workspace (at
  `~/.djari` in the user file), `//x` at the filesystem root, `~/x` at home; a bare name
  (`.env`, `*.csv`) matches at any depth; `dir/**` as an **allow** rule is anchored, as a
  **deny or ask** rule it matches `dir` at any depth. `file:!pattern` carves an exception out
  of an earlier rule in the same list, but not out of a folder that rule excluded.
- `name:report *` also matches `report` (a trailing ` *` that is the only wildcard), while
  `name:report*` matches `reports`; the old `:*` suffix equals ` *`. A rule on a parameter the
  call leaves unset doesn't match it. An allow glob that starts with `*` (`"*"`) approves nothing.
- A result keeps the files it came from, so `file:` rules apply to results too (deny or ask:
  any source file; allow: every source file).
- `Skill(name)` matches a skill, like `Agent(name)`. `Disclose(file:…, level:n)` holds a
  disclosure level (P1).

**Evaluation order:** **deny → ask → allow; the first match in that order decides**, and a
more specific rule does not change the order. So `deny: ["save_table"]` blocks
`save_table(name:x)` even if `allow` has `save_table(name:x)`.

**When no rule matches**, the default depends on the function's effect, like Claude Code's
table where reads need no approval:

| Effect | Claude Code equivalent | Default |
|---|---|---|
| `read` (`list_tables`, `read_columns`) | Read, Grep | no approval |
| `compute` | Bash outside the read-only set | ask |
| `write` (`save_table`, `insert_result_into_note`) | Edit / Write | ask |

**Pipelines and recipes** (like a compound shell command, `a && b`):
- **Every step of a pipeline must be allowed** for it to run without a prompt. A deny or ask
  on any step applies to the whole pipeline.
- The prompt lists only the steps that need approval.
- A CISC recipe is checked as **one** call, by its own rule.

**Modes** (same names, same behaviour; switch with **Shift+Tab** or the mode menu; the
default comes from `defaultMode`):

| Mode | What it does |
|---|---|
| `default` (shown as **Manual**) | `read` runs; everything else asks unless an allow rule matches |
| `acceptEdits` | also runs `write` functions on **notes** of this session without asking; writes to files still ask |
| `plan` | the AI may only read and propose a pipeline; nothing else runs until the user approves the plan |
| `auto` | a **classifier** (a second model call) reviews each call that would ask, and allows or blocks it. It sees only the function, parameters and shapes, never data. Broad allow rules such as `*` are switched off while in auto. After 3 blocks in a row or 20 in total, it goes back to asking. |
| `dontAsk` | anything that would ask is **denied** instead; only allow rules and `read` run |
| `bypassPermissions` | no prompts, except the protected actions below and **explicit `ask` rules** (the docs list "tools matched by an explicit ask rule" among actions no mode auto-approves); **deny rules still block**; allow rules have no effect |

Shift+Tab cycles `default → acceptEdits → plan` (and `auto` when it's enabled). `dontAsk`
and `bypassPermissions` must be chosen explicitly, and `bypassPermissions` and `auto` can only
be the default from the **user** settings file, never from a workspace file, as in Claude Code.

**The prompt** (same options as Claude Code's Bash prompt):
1. **Yes**: run once.
2. **Yes, and don't ask again for `<rule>`**: saves the rule into
   `<workspace>/.djari/settings.local.json`. For a pipeline, it saves one rule per step,
   max 5.
3. **Yes, and switch to auto mode** (only when auto is available, and never on a prompt
   forced by an `ask` rule).
4. **No**: the call is refused. The user can add a comment, and it is sent to the AI as the
   reason, so it can try another way.

**Esc** cancels. **Tab** edits the parameters before approving.

**Protected actions:** these always ask, in every mode, including `bypassPermissions` and
`auto`. Allow rules can't pre-approve them; this is the same idea as Claude Code's protected
paths.
- raising a disclosure level
- deleting or overwriting a saved table or a note
- writing to the workspace's `.djari/` settings

**Call log:** every call is kept locally, with its parameters, the rule or person that
approved it, the mode, and how long it took.

### P4 · The user grows the system from the app

The **Function Studio** is a screen with three tabs: **RISC**, **CISC** and **Skills**. Each
tab follows the same cycle, like Google's AI Studio, where you write and test on one screen:

```
draft  →  test (in the same screen)  →  validate  →  available to the AI
```

- **Draft:** the left side of the screen is where you write or edit.
- **Test:** the right side is where you run the draft on a chosen test file and see the
  result, the steps and the time it took.
- **Validate:** possible only after the tests pass. Validating saves a new version; the old
  version stays and can be restored.
- **Only validated versions** are offered to the AI.

---

## Scope rules

1. **One kit at a time.** Don't start a kit before the one before it is closed.
   The only exception is a stub that a kit needs in order to run.
2. **New idea = parking lot.** Anything not listed in a kit goes to the parking lot with
   a date. It only moves into a kit by an explicit decision, and then something of the same
   size moves out or the kit's end date moves.
3. **Each kit ends with a demo** you can run and click, plus its tests passing.
4. **Kits talk only through their interface** (the "Exposes" line in each kit).
5. **"Out of scope" lists are part of the scope.** They are what we promise *not* to build
   now.

---

## K1 · Panels kit

**Goal:** a session screen with 1–3 panes of tabs that the user can arrange, move, float and
reopen, with the layout restored after a reload. Tab content is a placeholder in this kit.

| ID | Deliverable | Doc ref |
|---|---|---|
| D1.1 | **Layout model**: `sessionLayout.ts` as pure functions (tab keys `n:` `s:` `t:` `studio`, `openTab`, `moveTab`, `closeTab`, `activate`, `focusPane`, `fitPanes`, `reconcile`, `readLayout`) | 1.1, 2.5 |
| D1.2 | **Unit tests** for every layout function | 1.1, 2.9 |
| D1.3 | **Shell**: 1–3 panes, resizable dividers, responsive modes `one` < 700 px ≤ `two` < 1180 px ≤ `wide` | 1.2 |
| D1.4 | **Tab strip**: activate, close, drag between panes, ⇄ move, "+" button, icons for each tab kind and state | 1.3 |
| D1.5 | **Floating windows**: float/dock, drag, resize, front-most window, max 4 | 1.1 |
| D1.6 | **Open picker** (Ctrl+K) | 1.3 |
| D1.7 | **Writing target** (pen icon) and its rules | 1.1 |
| D1.8 | **Persistence** of the layout per session | 1.1 |
| D1.9 | **Viewer registry**: tab kind → component | — |

**Exposes:** `TabKey`, layout operations, `registerViewer(kind, Component)`,
`useWritingTarget()`, `openTab(key, where)`.

**Out of scope:** real content, upload, the AI panel, the studio, sync.

**Status (2026-11-19): accepted.** You moved on to K2 ("go with K2"); your own manual pass
at 921×649 and 1600 px was not reported back, so it is still worth doing once. Code is in
`src/layout/` (pure: `sessionLayout.ts`, `geometry.ts`) and `src/panels/` (React, public
interface in `src/panels/index.ts`). `npm test`: 66 tests pass (51 layout, 8 geometry, 7 shell).
A scripted browser pass at 921×649 and 1600×900 (open with Ctrl+K, open beside, ⇄, drag
between panes, float two windows, move, resize, divider, close, reload, narrow to `one` and
back) restored the same layout after reload, with no console errors.
Notes on how it was built:
- Tab content is `PlaceholderViewer` until a kit calls `registerViewer(kind, …)`.
- D1.8 saves to `localStorage` through a `LayoutStore` interface. With decision 1 = local
  files, K2's server can supply a store backed by `.index/layout.json` (parking lot).
- The `ask` tab of the reference app is gone. The AI panel is a dock in K5, not a tab.

**Done when:** all layout tests pass. A manual pass at 921×649 and at 1600 px works:
open, move, float, close, reload, and the layout comes back.

---

## K2 · Sources kit (tabular first)

**Goal:** drop a CSV or XLSX file → it is read in the background → it opens as a fast,
read-only table tab that can be sorted and filtered.

| ID | Deliverable | Doc ref |
|---|---|---|
| D2.1 | **File storage**: originals in `files/`, never modified; a file registry | 2.2 |
| D2.2 | **Upload**: drop zone and file picker | 2.4 |
| D2.3 | **Ingest job queue**: `queued → processing → ready / failed`, retry, resume after restart | 1.5, 2.7 |
| D2.4 | **CSV/TSV reader**: detect encoding, delimiter and header row | 2.4 |
| D2.5 | **XLSX reader**: one table per visible sheet, split at blank rows, values as displayed | 2.4 |
| D2.6 | **Type inference** per column; keep the original string beside the parsed value | 2.4 |
| D2.7 | **Schema record** per table: column names, types, row count. This is **the only thing the AI will ever see** (P1). Sample values stay out of it. | 2.4 |
| D2.8 | **Table engine**: DuckDB in `.index/`, one view `t_<id>` per table | 2.4 |
| D2.9 | **Rows API** with offset, limit, sort, filter (a JSON tree, compiled to SQL) | 2.7 |
| D2.10 | **Table tab**: virtualised grid, column menu, sheet tabs, cell selection with sum | 2.4 |
| D2.11 | **Status chips** (reading, ready, failed + Retry) | 1.3 |

**Exposes:** `getSchema(tableId)`, `getRows(tableId, query)`, the local DuckDB connection
that K4's functions run on.

**Out of scope:** editing cells, charts, PDF, video and web sources.

**Done when:** these test files import correctly: CSV with a BOM, semicolons, quoted
newlines; XLSX with merged cells, several tables in one sheet, a hidden sheet, formulas,
dates in 1904 mode. A 50k-row file scrolls smoothly.

**Status (2026-11-19): accepted.** You moved on to K3 ("go with K3"); your own pass with your
own files was not reported back.
Code: `server/` (the local server: `ingest/` readers and inference, `engine.ts`, `query.ts`,
`jobs.ts`, `workspace.ts`, `app.ts`), `shared/types.ts`, `src/sources/` (upload, source and
table tabs, chips). `npm run dev` starts the app and the server; the workspace folder is
`./workspace` (set `DJARI_WORKSPACE` to use another). `npm test`: 106 tests pass, 47 of them
for K2 (9 inference, 13 readers, 15 end to end on the server, 3 app-side, plus the K1 suite).
- **Done-when files** are made by `scripts/make-fixtures.ts` in `fixtures/`: BOM + semicolons
  + quoted newline (`bom-semicolon.csv`), quoted commas/quotes/newlines, Windows-1252 TSV,
  UTF-16 CSV, no header; `budget.xlsx` (merged cells, two tables in one sheet, a hidden and a
  very hidden sheet, formulas), `dates-1904.xlsx`. All read with the right types and values.
- **50k rows** (`sales-50k.csv`, generated): read in about 2 s. Measured in headless
  Chromium, whose idle baseline is 60 fps: 60 fps at wheel speed, 52 fps on a fast fling,
  26 fps when sweeping all 50k rows in 3 s; no placeholder rows left when scrolling stops.
- **The AI-facing schema record** (D2.7) is checked by a test that fails if any cell value
  of any fixture appears in it.
Choices made while building (no deliverable said otherwise):
- A table stores each column twice: the parsed value and the original string. The view
  `t_<id>` (typed) is what K4 runs on; `t_<id>_raw` has the strings; the grid shows the strings.
- Day-first or month-first dates: the values decide; when every value fits both, a
  `;`-separated file means day-first, otherwise month-first. A column mixing `1.5` and
  `1,5` stays text. Integers with leading zeros (`00123`) stay text.
- A one-row block in a sheet (a title) is not a table. A merged cell repeats its value.
- Uploading the same bytes twice gives back the first file. Once a new upload is read, its
  table tab takes the place of its source tab; a failed file keeps its source tab (Retry).
- The server never sends engine error text to the app (it could quote a value, P1).
- K1's interface gained three small things K2 needed: `Workspace` `actions` and `children`,
  and `usePanels().whereIs(key)`.

---

## K3 · Notes kit

**Goal:** notes are `.md` files, edited as blocks, saved automatically, and able to receive
inserts without ever losing the user's text.

| ID | Deliverable | Doc ref |
|---|---|---|
| D3.1 | **Block vocabulary**, including source link, table embed and `opaque` | 2.3 |
| D3.2 | **Markdown ↔ blocks** converter with front-matter | 2.3 |
| D3.3 | **Round-trip test corpus** | 2.3, 2.9 |
| D3.4 | **Editor** (BlockNote or Tiptap) with `/` menu and drag handles | 2.10 #5 |
| D3.5 | **Autosave**: 2 s delay, atomic write, explicit `edited` flag | 2.3, 1.7 |
| D3.6 | **Outside changes**: conflict banner (Compare / Keep mine) | 2.3 |
| D3.7 | **Source link block** (`src://file#sheet=Q3&r=A1:F20`); click opens the tab there | 2.3 |
| D3.8 | **Table embed block** (` ```table ` fence) that can also show a saved result | 2.3 |
| D3.9 | **Insert API** into the live editor: replace only if empty, otherwise append; undo refused after edits | 1.6 |
| D3.10 | **"Add to note"** from a table selection | 2.5 |

**Exposes:** `insertIntoNote(noteId, blocks) → { undo }`, note viewer `n:`.

**Out of scope:** collaboration, version history, backlinks, templates.

**Done when:** the round-trip corpus passes; type → reload → still there; outside edit →
banner; insert → undo works, and undo is refused after the user edits.

**Status (2026-11-19): accepted.** You moved on to K4 ("go with K4"); your own pass was not
reported back.
Code: `src/notes/` (vocabulary `blocks.ts`, converter `markdown.ts`, editor mapping
`editorBlocks.ts`, schema and custom blocks, `docStore.ts`, `NoteViewer.tsx`, `insert.ts`),
`server/notes.ts`, `src/sources/sourceRef.ts` and `anchors.ts`. 474 tests pass, 368 of them new
for K3: 328 for the converter (7 corpus notes byte for byte, 12 normalisations, 300 random
notes), 28 through a real BlockNote editor, 8 for notes on the server, 4 for links and the diff.
The random-note check also passed over 3,000 seeds while building it. A scripted browser pass
did every "Done when" step: typed → saved in 2 s → reload → still there; outside edit to a
clean note → loaded; outside edit with unsaved changes → banner → Compare → Keep mine; Add to
note → Undo removed it; insert, edit, Undo → "Can't undo: the note was edited since".
Choices made while building:
- Notes are `notes/<slug>.md`; the id is the front-matter `id`. Renaming a note changes its
  title, not its file name. Writes are atomic and checked against the version they started
  from; a changed file is never overwritten without "Keep mine".
- The converter is Djari's own (not a Markdown library), so what it writes reads back the
  same; Markdown it doesn't know becomes an `opaque` block, kept exactly. A file written by
  another tool is normalised once on its first save (bullets to `-`, list numbers, `~~~`
  fences, table alignment, image titles). Emphasis that changes inside a word, which Markdown
  can't express, is written as `<strong>`/`<em>`/`<del>`.
- In the editor, code can't also be bold, italic or struck (BlockNote's code style excludes
  the others), so `**`x`**` loses its bold the first time that note is saved.
- Only list items nest under list items, and anything nests in a toggle; other children
  (Tab on a paragraph) are written after their parent, since Markdown can't nest them.
- A source link is `[label](src://<fileId>#table=0&r=B2:E4)`, plus `sort`/`filter` when cited
  from a sorted or filtered view; clicking it restores that view and selects the cells.
- A table embed (```table) names the file, the table, filter, sort and row limit. A
  `result: r_12` embed shows a placeholder until K4 makes saved results.
- On closing the page, unsaved changes are sent with `keepalive`, which browsers cap at
  64 KB: a note bigger than that, closed within 2 s of typing, can lose those last seconds.

---

## K4 · Functions kit (RISC + CISC + permissions + studio)

**Goal:** a library of local functions that do all the work on data, with permissions,
and a studio where the user can see, build and test RISC and CISC functions. This kit
needs **no AI model**: everything can be run and tested by hand.

| ID | Deliverable | Principle |
|---|---|---|
| D4.1 | **Function manifest** format and **registry** (versioned, draft / validated) | P2 |
| D4.2 | **Result handles**: results kept as local DuckDB tables `r_<n>`, with their shape | P1 |
| D4.3 | **Built-in RISC set, v1** (about 20): `list_tables`, `read_columns`, `column_has_value`, `select`, `filter`, `sort`, `limit`, `aggregate` (sum/min/max/mean/count), `group_by`, `distinct_count`, `compare_columns`, `join`, `union`, `rename_column`, `cast_type`, `derive_column` (allowed operators only), `diff`, `save_table`, `insert_result_into_note`, `cite_cells` | P2 |
| D4.4 | **CISC sandbox**: runs a CISC function's code locally in one call, with `lib`, stop messages, and every `lib` call traced with its SQL and time | P2 |
| D4.5 | **Built-in CISC set, v1**: `merge_files`, `find_highest`, `totals_by`, `compare_periods`, `dedupe` | P2 |
| D4.6 | **Shape filter**: the only path from a function result to the model; it strips all values and keeps `{ref, rows, columns}`. A test fails if any value gets through. | P1 |
| D4.7 | **Settings files**: the three `settings.json` files, merging lists, precedence, live reload | P3 |
| D4.7b | **Rule matcher**: `Function(param:value)` syntax, `*`, gitignore paths, deny → ask → allow, no-match defaults by effect, pipeline = every step allowed. **Unit tests copied from the docs' examples.** | P3 |
| D4.7c | **Modes**: `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions` (with `auto` delivered in K5), Shift+Tab cycle, protected actions | P3 |
| D4.8 | **Call log**: every call, its parameters, what approved it, the mode, its duration | P3 |
| D4.9 | **Function Studio shell**: a `studio` tab with tabs RISC / CISC / Skills (Skills is empty until K5) | P4 |
| D4.10 | **RISC tab**: list (search, effect, permission rule), each function's exact code shown read-only, and **Test** on a chosen file. Built-in steps are read-only; **New RISC function** adds one of your own (JavaScript in the sandbox), with Edit → Save / Cancel, accepted only if it meets the RISC acceptance criteria below (amended 2026-11-20, your request). | P4 |
| D4.15 | **Permissions screen** in the studio: the merged allow/ask/deny rules with the file each comes from, add or remove a rule, and the disclosure level of each file | P3 |
| D4.11 | **CISC tab**: each CISC function's code, readable and editable (the doc comment gives what it does, its inputs, what it returns and its effect), with `lib` and the RISC functions as a reference, and **Test** next to it showing every `lib` call's shape, time and SQL. New functions come from the agent (D5.12) | P4 |
| D4.12 | **Tests are requests to the agent** (amended 2026-11-20, your request): the Test panel is a chat; you ask for something in words and see each call the agent makes (function, inputs, result shape, time, SQL) and its answer. A cell where it got the task done with the function can be kept as a test: the request, plus the rows / columns that function's result must have. A version is used only when the agent gets every test done with it. Plain input → output tests are now developer checks of the built-ins (vitest only). | P4 |
| D4.13 | **SQL guard**: a single `SELECT`, only `t_*` and `r_*` relations, no file functions, timeout, row cap | — |

**Exposes:** `listFunctions(filter)`, `call(fnId, params, approval) → ResultRef`,
`toShape(ResultRef)`, `checkPermission(fnId, mode)`.

**Out of scope:** user-written RISC functions and Python functions (parking lot), sharing
functions between users. (JavaScript CISC functions, in the sandbox, are in scope since
2026-11-19.)

**Done when:** each built-in function has passing tests. A user can change `find_highest`'s
code in the CISC tab, test it on `sales.csv`, validate the new version, and see it in the
list (amended 2026-11-19: new CISC functions are written by the agent in K5, not built by
hand). The shape-filter test proves no value leaves through a result at level 0. The rule
matcher passes a test table built from every example in Claude Code's permission docs
(rewritten for functions), including "deny beats a more specific allow" and "a pipeline
needs every step allowed".

**Status (2026-11-20): accepted.** You moved on to K5 ("go to the next deliverables").
Earlier status: **built; waiting for your manual pass to close it.**
Code: `server/functions/` (types, `risc.ts` the 20 RISC, `cisc.ts` runner and the 5 CISC,
`registry.ts`, `results.ts`, `shape.ts`, `sqlGuard.ts`, `testRunner.ts`, `callLog.ts`,
`service.ts`), `server/permissions/` (`rules.ts`, `decide.ts`, `settings.ts`), `src/studio/`.
597 tests pass, 123 of them new for K4. 59 for functions: every built-in's saved tests,
15 SQL-guard refusals, the shape-filter leak test, building and validating `find_highest`,
calls through rules into the log. 64 for permissions: the docs' examples (the Bash wildcard
table, deny/ask/allow order, path anchoring and depth, `!` exceptions, name globs,
compound commands as pipelines), every mode, protected actions, Shift+Tab, disclosure, and
the settings files. The rule examples come from `code.claude.com/docs/en/permissions.md`,
read on 2026-11-19. A browser pass built `find_highest` from scratch in the CISC tab (three
steps and a guard), ran it on `sales.csv`, turned two runs into tests, validated it as v2 and
saw it in the list (v1 still restorable).
Choices made while building:
- Functions run in the local server, on the DuckDB file from K2. Every query passes the SQL
  guard (D4.13), which judges DuckDB's own parse tree: one SELECT, only `t_*`/`r_*`, no table
  functions, scalar functions from a fixed list.
- Results are `r_<n>` tables in `.index/tables.duckdb`, listed in `.index/results.json`.
  "Saved tables" are results kept under a name, not a third kind of table.
- `sort` takes one column; `filter` takes one condition or a whole tree; `group_by` makes a
  grouping that the next `aggregate` totals per group; an aggregate keeps the column's name
  (`count` of rows: `n_rows`). `dedupe` is group_by(*) → count → drop the count.
- `insert_result_into_note` returns an action that the app performs in the live editor (K3's
  insert API); the embed `result: r_12` now shows the result (it was a placeholder in K3).
- Tests run with writes off. A built-in CISC can get new versions from the studio:
  `find_highest` v2 above is one.
- Test runs in the studio are your own clicks: a call that asks shows the reason and a "Run
  it" button in the page. The real permission prompt (four options, Esc, Tab) is K5's D5.5.
- Recipes live in `.djari/functions/`, the call log in `.djari/log/calls.jsonl`.
- **Transparency (your feedback, 2026-11-19):** each function's exact code is shown in its
  own tab (RISC: the real source, read from `server/functions/risc.ts`; CISC and RISC you
  add: their code). The separate Overview tab was removed on 2026-11-20 (your request); the
  studio opens on RISC. Every run, and every
  step of a recipe, records the exact SQL it executed with its bound values; the Test panel
  and the Calls tab show it. Built-in RISC stay read-only; editing them (e.g. as SQL
  templates) stays in the parking lot until you decide.
- **CISC are raw functions (your decision, 2026-11-19):** each CISC function is its own
  JavaScript code, edited in the CISC tab with line numbers, live problems and `lib` beside
  it, run in the sandbox (`server/functions/sandbox.ts`, `sandboxWorker.mjs`). The five
  built-ins are one query each. Creating CISC functions is the agent's job (K5, D5.12); the
  studio has no "new function" or step composer. Versions saved earlier as chains of steps
  are dropped on load.
- **The agent, pulled into K4 for the chat tests (2026-11-20):** `server/agent/` (model client,
  agent loop, judge). The model sees the request, the functions' doc comments, the tables'
  names, columns, types and row counts, and each result's shape; never a value (a test
  checks this). In a test, calls that would ask are approved and writes keep nothing; denied
  calls stay denied. K5 builds the user-facing chat on this same loop.
- **RISC functions you add (your request, 2026-11-20).** Accepted (used by calls and offered
  to the AI) only when: (1) the doc comment gives what it does, @param, @returns and
  `@effect read` or `compute` (writing stays with the built-ins); (2) it is one step: at most
  one `lib.result`, no `lib.risc`, no `lib.save`; (3) it returns a result handle, never values;
  (4) it has at least one test (a request) and the agent gets each done using it; (5) each of
  its calls runs in under 1 s; (6) its name is
  its own. Rules 2–3 are enforced at run time too, with a 5 s limit per call. Built-in steps
  stay read-only (they are Djari's own code, outside the sandbox).
- **Sandbox speed (2026-11-20):** the engine's WebAssembly is compiled once and two workers
  are kept ready, so a sandboxed call costs about 60–170 ms instead of 250–450 ms (a built-in
  step: 20–50 ms). Each call still gets a fresh engine, used once.
- **Settings files (2026-11-20):** the Permissions tab shows the three settings files as
  written, read-only with Edit → Save / Cancel; a save that isn't valid JSON, or holds
  something that isn't a rule or a mode, is refused with the reason and nothing is written.
  Skills (K5) follow the same pattern: shown read-only, Edit → Save / Cancel.
- **Read first, then edit (your feedback, 2026-11-19):** a CISC function's code is shown
  read-only with an **Edit** button; editing gives **Save** and **Cancel**. Save stores a new
  version and runs its tests at once: it is used only if they pass (otherwise the version in
  use stays, and the failing one can be dropped). Tests are shown once, in the Test panel,
  in plain words; "Keep as a test" under a run adds one (and re-checks the same way).
  Sandbox tests: no files, network, modules or host process; stopped when too long (the
  worker is terminated) or too big; every query still passes the SQL guard; only a result
  handle can leave; replacing a saved table inside the code needs a person's approval.

---

## K5 · AI agent kit (data-blind)

**Goal:** one AI panel that plans with functions, asks permission, never sees data, and
can be taught new skills from the studio.

| ID | Deliverable | Principle |
|---|---|---|
| D5.1 | **AI panel shell**: mounted once; docks right, bottom or floating | 1.4 |
| D5.2 | **Conversation tabs** (`panelTabs.ts`, max 8, one mounted chat per tab) | 1.4 |
| D5.3 | **Model context builder**: session summary from schema records only (P1), plus the catalog of validated functions | P1 |
| D5.4 | **Agent loop, plan first**: the model sends one pipeline (or one CISC call) → permission check of every step → local run → shapes back → the model writes the templated answer. A single step at a time is still allowed for follow-ups. | P1, P2, P3 |
| D5.5 | **Permission prompt** in the panel with Claude Code's four options (Yes / Yes, and don't ask again for … / Yes, and switch to auto / No + comment), Esc and Tab; the mode indicator and Shift+Tab | P3 |
| D5.5b | **Auto mode classifier**: a second model call that sees only the function, parameters and shapes; allow or block with a reason; falls back to asking after 3 blocks in a row or 20 in total | P3 |
| D5.12 | **Save as CISC** on the result card: the agent writes a CISC function's implementation from a pipeline that worked; it lands in the studio as a draft to read, test and validate | P2 |
| D5.13 | **Disclosure levels 1 and 2**: when the AI needs category values or samples, it asks to raise the file's level (a protected action); the shape filter applies the level | P1 |
| D5.6 | **Templated answers**: the model's `{{r_12.col}}` holes are filled on the device | P1 |
| D5.7 | **Result card** with Insert into the target note (uses D3.9) and undo | 1.6 |
| D5.8 | **Citations**: every value shown links back to its result and its source cells | 1.4 |
| D5.9 | **Skills**: name, "when to use", instructions, the list of functions it may use, and its trigger (`/name`) | P4 |
| D5.10 | **Skills tab** of the studio: instructions on the left, a **test chat** on the right on a chosen test file, showing every call and its permission; **Validate** saves a version | P4 |
| D5.14 | **Attach a note** (Decision 6): `@note` in the request adds that note's text; the panel shows exactly what will be sent before it goes; embedded tables are sent as their shape only | P1 |
| D5.11 | **Outbound check**: a last check on every model request that it holds no cell values (a test sends known values and fails if they appear) | P1 |

**Exposes:** `AIPanelControls` (`open`, `ask`, `bindWorkspace`), `runSkill(id, input)`.

**Out of scope:** the model reading a note you didn't attach (decision 6), MCP tools, priced
jobs, voice, attaching files from the panel.

**Done when:** the user asks "which region has the highest revenue?" → the model calls
`find_highest` after one permission prompt → the answer shows the value, filled in locally
→ Insert → reload → the value is still in the note. The outbound check shows that no value
from `sales.csv` was in any model request. A skill made in the Skills tab can be tested,
validated, and then called with `/name`.

**Status (2026-11-20): accepted.** You moved on to K6 ("go ahead with k6").
Earlier status: **built; waiting for your manual pass to close it.**
Code: `server/agent/` (`model.ts` Nebius or NVIDIA, `agent.ts` the loop for tests,
`conversation.ts` the panel's conversations, `skills.ts`, `writeCisc.ts`), `shared/skill.ts`,
`src/ai/` (`AIPanel.tsx`, `Chat.tsx`, `panelTabs.ts`), `src/studio/SkillsTab.tsx`.
Checked with the real model (`nvidia/nemotron-3-super-120b-a12b` on Nebius):
- the "Done when" question: one prompt for a 3-step plan, the answer "North" filled in on the
  device and linked to its result and source, Insert, reload: still in the note; outbound check
  "2 requests, 21 values looked for, none found";
- a skill written in the Skills tab, tested in its chat, validated, then `/top_region` in the
  panel: "North has the highest total revenue of 1200";
- docked right, at the bottom and floating; `@q3-review` showing "691 characters will be sent".
Notes on what was built:
- D5.4 plan first: `run_pipeline` with `"$s1"` references; one prompt covers every step. For
  permission rules, `"$s1"` is read as the table step s1 started from (a result answers to its
  source files' names), so "don't ask again" saves rules that match next time.
- D5.5b auto mode: the check sees the request, the calls, their effect and the result shapes;
  protected actions and ask rules never go to it; after 3 blocks in a row (or 20 in total) it
  falls back to asking.
- D5.8 citations: a value links to the exact source cell when the result keeps the file's rows
  (filter, sort, top rows…); for totals and other computed values, it links to its result and
  the source table.
- D5.11 outbound check: before every model request, the values of every table and result the
  conversation touched (2,000 rows each) are looked for in what would be sent, except the
  person's own words and attached notes. It found a real weakness while being built: an example
  in the function catalog used a value from `sales.csv`; examples now use placeholders.
- D5.13: levels 1 (category values: text columns with at most 30 values) and 2 (also the first
  5 rows); `raise_disclosure` always asks, in every mode; the outbound check stops looking for
  what a level discloses.
- Each chat cell is one request with its own context in tests; a conversation in the panel keeps
  its history (shapes and templates only).

---

## K6 · Integration & hardening

| ID | Deliverable |
|---|---|
| D6.1 | Live end-to-end pass: upload → table → ask → permission → result → Insert → reload → undo |
| D6.2 | Fuzz tests: SQL guard, filter compiler, parameters of user-made functions |
| D6.3 | Leak tests: the outbound check under every function and every error path (error messages must not quote cell values either) |
| D6.4 | Size limits for large files and clear errors |
| D6.5 | Fixes for what the live pass finds |

**Status (2026-11-20): built; waiting for your manual pass to close it.**
Code: `server/hardening.test.ts` (fuzz, leak and limit tests, seeded so a failure repeats),
`server/functions/redact.ts` (the value filter), `scripts/stress.ts` (large-file measures, run by
hand). 660 automated tests pass; the build is clean.

- **D6.1, in the app with the real model.** Uploaded a new `orders.csv` (240 rows) → its table
  opened → asked "Which product has the highest total amount in orders.csv?" → one prompt for a
  4-step plan → **Desk**, filled in on the device (checked by hand: 16,461.48) → Insert into Q3
  review → reload: still there, its link opens `orders` → Undo on a second insert removed it.
  Outbound check: 2 requests, 686 values looked for, none found.
- **D6.2, fuzz.** SQL guard: 600 file/catalog-reaching queries written 11 ways and obfuscated,
  300 forbidden functions and statements, 1,000 random token strings. Filter compiler: 400
  random trees checked row for row against SQL's own three-valued logic, 1,000 hostile trees.
  Parameters: 1,500 calls with odd values over every function, built-in and user-made.
- **D6.3, leaks.** Every function's normal and error paths, and code that tries to leak: a
  value in `lib.stop`, in a thrown error, in a `lib.column` name, as a result's column name, in
  DuckDB's own cast error, rounded before it's told, a computed total. Test chats are checked.
- **D6.4, limits.** Measured on this machine (4 cores, 3.8 GB): a 200 MB CSV (3.25 million
  rows) reads in 2 min 50 s at 503 MB peak; calls on it take 0.2 to 1.5 s. XLSX: 300,000 rows ×
  8 columns (37 MB, 94 MB of sheet XML) read in 41 s at 1.1 GB; 600,000 rows stopped the
  server before. New limits C4–C6 below.

What the fuzz, leak, stress and live runs found, and the fixes (D6.5):
1. **SQL guard: a WITH name could read a file.** `WITH "/x/a.csv" AS (…)` in one scope made the
   guard accept `"/x/a.csv"` in another, where DuckDB read the file from disk. WITH names are now
   plain words, and DuckDB runs with file and network access off and its settings locked, so
   even a query that got past the guard can't reach a file. Also refused now: `DESCRIBE`,
   `SHOW`, `SUMMARIZE`, catalog-qualified functions.
2. **`filter` with contains / starts_with / ends_with always failed** through the function
   layer: the guard didn't know the function DuckDB uses for `ILIKE … ESCAPE`.
3. **A call could crash** on a parameter like `{"toString": 1}` (valid JSON from a model). Calls
   now never throw; odd parameters end as an error the model can read.
4. **Values could leave through what a function says**: a message from `lib.stop` or a thrown
   error, a column named after a value. The function layer now replaces values in messages with
   "…" (values of the tables touched, and anything `lib.read` returned, rounded forms too) and
   fails a call whose result names a column after a value. The studio's test chats and the
   auto-mode check now get the outbound check too.
5. **XLSX: a 300,000-row workbook failed** (a stack overflow in the reader) and **a 600,000-row
   one stopped the local server** (out of memory). Fixed, and a workbook is now refused before
   it is unpacked when its sheets are too big (C6). A sheet whose stated range runs past its
   cells (one formatted cell at row 1,000,000) now reads only the cells.
6. **Two Djari tabs overwrote each other's layout**: a tab re-saved its own copy on every file
   refresh, so a new table tab vanished on reload. A tab now saves only real changes and
   follows the layout another tab saves.
7. **Result cards showed 16461.480000000003**: decimals are shown to 15 digits.
8. **"inorders.csvis"**: the model wrote narrow no-break spaces; they are made plain.
9. **The floating AI panel's input was cut off** in a short window: the panel stays inside it.

---

## K7 · Workbench kit (reconcile and consolidate)

**Why (2026-11-20):** two tools built by a colleague show the need: *Comparaison_Excel*
(compare client lists exported from several systems: which values are where, an XLOOKUP on
composite keys, fuzzy matches checked by a person, export) and *Myapp* (a toolbox whose
target is a monthly consolidator: stack many exports, keep one month of a date column, keep
some columns, add the source file, export). K7 does those jobs **the Djari way**: each step
is a function (code, tests, versions, the same permissions and call log), run by **the
person from a form** or by the AI, which still never sees a value. Results leave as files.

**Goal:** both jobs, end to end, without the AI and with it.

| ID | Deliverable | Principle |
|---|---|---|
| D7.1 | **Run mode in the AI panel** (replaces the Run tab, 2026-11-21): `!` then a function and its inputs runs it on this device without the AI, like `!` in Claude Code. Completion for functions, tables (with counts), columns of the chosen table, choices, yes/no, months; a hint line with the current input; what's left out is asked one input at a time; `|` hands a result on, `$` is the last result, `livres_*` stands for several tables; `help`, `open`, `review`; ↑ for earlier lines. Deny rules apply; replacing something kept asks (y/N); logged as "you, in the AI panel". The AI is then told the call and the result's shape, never a value | P1, P2, P3, P4 |
| D7.2 | **Result tabs**: any table result opens as a full tab (grid, sort, filters, drag-to-sum), with Export, Insert into note and Keep as a named table | 1.4 |
| D7.3 | **Export** a result or a table view to **XLSX** (Results, Summary and Parameters sheets; filters on the header, column widths) or **CSV** (UTF-8 with BOM; `;` for French Excel) in `<workspace>/exports/`, never overwriting. By the person: a button. By the AI: `export_result`, a write that asks (P3) | P3 |
| D7.4 | **New parameter types** for functions: `tables` (several), `choice` (a fixed list), `month` (YYYY-MM) | P2 |
| D7.5 | **`normalize`** (RISC): a column made comparable: trim, single spaces, ignore case, ignore accents, ignore punctuation; the original column is kept | P2 |
| D7.6 | **`make_key`** (RISC): a key from several columns in order, with a separator; a key with an empty part is empty (or uses a marker) | P2 |
| D7.7 | **`compare_values`** (CISC): one column per table across 2+ tables, normalized; each value with present/absent and count per table and a status (in all · only in X · in some) | P2 |
| D7.8 | **`lookup`** (CISC, XLOOKUP): key columns of the source ↔ key columns of the target (names may differ, same order), columns brought back, duplicates first / last / flag / all, a "not found" text, a status per row; can use the accepted pairs of a review (D7.10) | P2 |
| D7.9 | **`match_candidates`** (CISC): for values with no exact match, the closest values of the other table with a score (Jaro-Winkler, 0–100), above a threshold, top N; never accepted automatically | P2 |
| D7.10 | **Review in the panel** (`!review $`, replaces the Review tab): pair by pair, keys 1 accept / 2 reject / ↑ ↓ / Enter done; decisions kept on disk; the accepted pairs become a kept table `lookup` takes as its review | 1.4 |
| D7.11 | **`stack_tables`** (CISC): N tables into one, columns matched by name (a missing one is empty), a `source` column with each row's file | P2 |
| D7.12 | **`filter_month`** (RISC): the rows of one month of a date column; **`profile_columns`** (CISC): per column, filled, empty and distinct counts | P2 |
| D7.13 | **Header row by hand**: per file, "Read with header on row N" (or no header), then the file is read again | 1.3 |

**Exposes:** `runFunction(id, params)` from the UI, `exportResult(ref, format)`.

**Out of scope:** writing back into the source files, Python functions, Windows packaging,
fuzzy matching on more than two tables at once.

**Done when:**
1. *Reconcile:* two client exports (one with accents and case differences) → in the Run tab,
   `compare_values` on the e-mail columns → statuses → `lookup` on name + city with
   duplicates flagged → `match_candidates` for the ones not found → two accepted in the
   Review tab → `lookup` again with the review → Export XLSX with its three sheets.
2. *Consolidate:* three monthly exports (one CSV in Windows-1252 with `;`, one XLSX) →
   `stack_tables` → `filter_month` on the shipping date → keep 4 columns → Export CSV.
3. The same two jobs asked to the AI in one request each; the outbound check finds nothing.
4. A file whose header is on row 3 reads right after choosing it.

**Revision (2026-11-21), on your request ("no separate tab with a lot of graphics; run them
directly from the AI panel, like a terminal"):** mockups first
(https://claude.ai/artifact/W84TLLGf7V4z5KtgkewkYo, approved), then built. The Run tab, the Run
button and the Review tab are gone; result tabs stay (open on demand). Code: `shared/command.ts`
(reads a line and completes it, shared by panel and server), `server/agent/conversation.ts`
(`command()`), `POST /api/conversations/:id/run`, `src/ai/RunMode.tsx`. Tests:
`shared/command.test.ts`, `server/runmode.test.ts`; 705 pass. Checked in the app: completion,
asking for what's missing, a 3-step pipeline with export, a review by keyboard, help and errors,
then the real model building on the commands' results; outbound check: none found. Found while
building: the outbound check would have stopped the AI from writing "not found" or "found" (the
words lookup's code writes into its status column); the fixed words of the functions a
conversation used are now allowed, being code, not data.

**Revision (2026-11-21): the Function Studio becomes Settings.** On your request ("pages like the
studio shouldn't open as a tab in the workspace; it belongs to the job; it should be like
settings"), after mockups (same canvas, row "The Function Studio becomes Settings"): no studio tab
in the panes; Settings opens over the whole window (the gear in the top bar, Ctrl+,), Esc or
"‹ Workspace" goes back. Sections: AI (Functions RISC, Functions CISC, Skills, AI model) and
Access (Permissions, Call log), with a search that jumps to a function or a skill. "Run it
yourself" closes Settings and types `!name` in the AI panel. Code: `src/studio/Studio.tsx`
(`Settings`), `src/studio/SettingsContext.tsx`.

**Status (2026-11-20): built; waiting for your manual pass to close it.**
Code: `server/functions/builtin/*.js` (the five new CISC functions, kept as plain code
files), `server/functions/risc.ts` (`normalize`, `make_key`, `filter_month`,
`export_result`), `server/exporter.ts`, `server/reviews.ts`, `src/workbench/` (Run, result
and review tabs, Export), `server/k7.test.ts` (fixtures in `fixtures/k7`, made up). 685
automated tests pass; the build is clean.

- **Done when 1 and 2, in the app** (a scripted browser, its own session): two client exports
  and three monthly exports uploaded → `compare_values` on Email / Mail → `lookup` on Nom +
  Ville with duplicates flagged and "(absent)" for not found → Export XLSX → `match_candidates`
  proposed "Luc Petitt" for "Luc Petit" (98) → accepted in the Review tab → "reviewed names" →
  `lookup` again: "found through the review" → `stack_tables` (CSV in Windows-1252 with `;`,
  CSV in UTF-8, an XLSX) → `filter_month` 2026-10 → Export CSV for French Excel. No browser
  errors.
- **Done when 3, with the real model** (Nemotron on Nebius, the studio's test chat): "compare
  the e-mails of clients_prod and clients_formation" → `compare_values` (7 values); "consolidate
  the three monthly files, keep October" → `stack_tables` then `filter_month` (3 rows). The
  scripted-model test checks that no value of the files was in any request.
- **Done when 4:** `header_row3.csv` read with "Export du 31/10/2026" as its header; after
  "Header: on row 3" it reads as Commande, Titre, Quantité (2 rows). Same for a workbook.

Notes on what was built:
- The person runs a function in the Run tab: tables and columns are picked from the
  workspace, not typed; "one column per table" when a function takes several tables. The
  call goes through the permission rules like the AI's (a deny still denies) and is logged as
  "you, in the Run tab". The studio has "Run it yourself" on each function.
- Comparisons trim spaces and, by default, ignore case and accents; an empty key never matches.
  `lookup` keeps the source's rows in order and says per row: found, not found, empty key,
  duplicate (first / last / flagged / all), found through the review.
- `match_candidates` scores every unmatched key against every target key (Jaro-Winkler); it
  refuses more than 25 million pairs ("filter the tables first").
- `stack_tables`: a column typed differently across months (date in one, date-time in another)
  stacks as date-time; anything else mixed stacks as text, so stacking never fails on types.
- The SQL guard now also allows `strip_accents`, `regexp_replace` (RE2: linear time),
  `concat_ws` and the similarity functions.
- A result's call (function, parameters, who ran it) is kept with it, for the export's Summary
  and Parameters sheets. It is never sent to the model.
- Found while building: a CSV export with `;` quoted decimals like `7,9` (it quoted any
  comma); fixed. An XLSX date-time mixed with a CSV date made the month filter refuse the
  column; fixed by the stacking rule above.

---

## Decisions needed before each kit

| Decision | Needed before | Answer |
|---|---|---|
| 1. Local files or cloud database? | K1 | **Local files** (2026-11-19). Workspace folder on disk (`notes/`, `files/`, `.index/`). Stack: Vite + React + TypeScript, Vitest; a local Node server arrives with K2. |
| 2. How big are the files? | K2 | **Up to 200 MB per file** (2026-11-19). A documented constraint, see "Constraints" below. |
| 3. Do tables need editing? (default: no, read-only) | K2 | **No, read-only** (2026-11-19). Editing stays in the parking lot. |
| 4. Editor: BlockNote or Tiptap? | K3 | **BlockNote** (2026-11-19). Only its MPL-licensed core packages (`@blocknote/core`, `react`, `mantine`); no GPL `xl-*` packages. |
| 5. Which model runs the agent: a hosted model, or a local one (e.g. Ollama)? With P1 a hosted model is possible, because it sees only names and types. | K5 | **For building and testing: an NVIDIA open model (Nemotron)**, through Nebius Token Factory (`NEBIUS_API_KEY`, used first) or NVIDIA's API (`NVIDIA_API_KEY`); both OpenAI-compatible with tool calling. Without `DJARI_MODEL`, the Nemotron model is picked from the models the key can use. Keys are also read from `./.env`. Other options tested later. (2026-11-20) |
| 6. Does "the AI never sees the data" also cover **note text**? If yes, the AI can't summarise or rewrite notes. | K5 | **Only when you attach it** (2026-11-20): note text is never read on its own; the model sees a note only when you add it to a request (`@note`), and you see what will be sent before it goes. Table values inside a note (embedded tables) are never sent. → D5.14 |
| 7. Where do exports go, and may the AI export? | K7 | **Default chosen (2026-11-20), say if not:** files go to `<workspace>/exports/`, never overwritten; the person exports with a button; the AI may export through `export_result`, a write that asks first (P3). |

---

## Constraints

Limits the product promises, decided with the user. A change here is a decision, like the ones above.

| # | Constraint | Why | Where it is enforced |
|---|---|---|---|
| C1 | **One uploaded file is at most 200 MB** (CSV, TSV or XLSX; an XLSX is also held to C5–C6). Bigger files are refused at upload with a message that names the limit and the file's size. | Decision 2: up to 200 MB DuckDB can read a whole file in the local server, so no streaming ingest is needed. | Upload (D2.2) refuses it; K6 (D6.4) adds the stress tests and the other limits. |
| C2 | **XLSX files are read whole into memory.** An XLSX near 200 MB unpacks to several times that, so large data should come as CSV. | The XLSX reader (D2.5) is not streaming. | Measured in K6: about 12 bytes of memory per byte of sheet XML (2.4 million cells: 1.1 GB). Enforced by C5–C6. |
| C4 | **At most 2,000 columns per table, and 1,000,000 characters per cell.** A longer cell is usually a quote never closed; the message says so. | (2026-11-20, K6) Beyond that a file is almost always read wrong (wrong separator, broken quote). | CSV reader (`MAX_COLUMNS`, `MAX_CELL_CHARS`), XLSX reader. |
| C5 | **An XLSX sheet spans at most 3,000,000 cells** (rows × columns of the area its cells use). | (2026-11-20, K6) Measured: 2.4 million cells took 1.1 GB of the server's ~2 GB. | XLSX reader (`MAX_XLSX_CELLS`); the message says to save as CSV. |
| C6 | **An XLSX's sheets unpack to at most 100 MB of XML**, checked from the zip's directory before anything is unpacked. | (2026-11-20, K6) A 75 MB workbook (189 MB of XML) stopped the local server. | XLSX reader (`MAX_XLSX_XML_BYTES`). In practice an XLSX of up to about 300,000 rows × 8 columns. |
| C3 | **Tables are read-only.** The original upload is never changed. | Decision 3. | D2.1 keeps originals in `files/` untouched; no write path exists in K2. |

---

## Parking lot (not in scope until decided)

- (2026-11-20, from K7) A bold, frozen header in XLSX exports (needs a styling writer; SheetJS's
  free edition writes filters and widths only).
- (2026-11-20, from K7) Export a table view with its sort and filters (today: the whole table,
  or a result made with `filter` / `sort`).
- (2026-11-20, from K7) Remove a kept table, and clean old results.
- (2026-11-20, from K6) Undo an AI insert after a reload (today Undo is in the toast, in the
  same session; after a reload the sentence is edited away by hand).
- (2026-11-20, from K6) Faster CSV reading: a 200 MB file takes about 3 minutes (two passes in
  JavaScript); DuckDB's own reader would be much faster but needs file access, which K6 shut off.
- (2026-11-20, from K6) A streaming XLSX reader, to lift C5–C6.

- (2026-11-20, from K5) Citations of computed values (totals): link to the rows that were added
  up, not only to the table.
- (2026-11-20, from K5) Planning: let the model see a step's output columns before writing the
  next step (a dry run of the plan's shapes), instead of guessing column names.
- (2026-11-20, from K5) Answers the model writes in markdown beyond `code` and **bold** (lists,
  tables) are shown as plain text.

- ~~Users writing their own RISC functions~~ → moved into K4 on 2026-11-20 (JavaScript in the sandbox; see D4.10). Python stays here.
- Pre-call hooks (user scripts that can allow or block a call, like Claude Code's
  PreToolUse hooks)
- Managed settings for organisations
- ~~Loops and branches in CISC recipes~~ (2026-11-19: CISC functions are code, so they have them)
- Sharing or importing functions and skills between users
- PDF, video, YouTube and website sources, and the capture bar
- Editing tables (edit overlay + export an edited copy)
- Charts
- Multi-device sync, collaboration
- Note templates, backlinks, graph view
- *(2026-11-19, from K1)* Save the layout to `<workspace>/.index/layout.json` through the
  local server instead of `localStorage` (one more `LayoutStore`; needs K2's server)
- *(2026-11-19, from K1)* Reorder tabs by dragging inside a strip; drag a tab out of the
  strip to float it
- *(2026-11-19, from K1)* Tab keyboard shortcuts (Ctrl+W close, Ctrl+Tab next, Ctrl+1–3 focus a pane)
- *(2026-11-19, from K1)* Keep a tab's viewer mounted when it moves to another pane (today it
  remounts; matters for K3 editors with unsaved state and K2 media)
- *(2026-11-19, from K2)* Remove a file from the workspace from the app (today: delete it
  from `files/`; the registry drops it at the next start)
- *(2026-11-19, from K2)* Change a column's type, or the date order, by hand when inference
  guessed wrong
- *(2026-11-19, from K2)* Sort by several columns in the grid (the rows API already takes up
  to 8 sort keys), keyboard moves in the grid, copy cells
- *(2026-11-19, from K2)* Draw only the visible columns of very wide tables (rows are
  virtualised, columns are not)
- *(2026-11-19, from K2)* Keep a table tab's sort and filters after a reload (column widths
  are kept; sort and filters reset)
- *(2026-11-19, from K2)* Watch `files/` while the app runs (today a file copied in by hand is
  found at the next start)
- *(2026-11-19, from K3)* Delete a note from the app; rename its file when its title changes
- *(2026-11-19, from K3)* Edit an embed's columns and filter from the embed itself (today:
  rows shown and Open; the view comes from the table tab's Embed in note)
- *(2026-11-19, from K3)* Images uploaded into notes (today: images by URL only)
- *(2026-11-19, from K3)* Edit `opaque` blocks in the app (today: shown read-only, kept as written)
- *(2026-11-19, from K3)* Save big notes reliably when the page closes (beyond the 64 KB
  `keepalive` limit)
- *(2026-11-19, from K4)* Clean up old results (`r_<n>` tables are kept until `.index/` is
  deleted)
- *(2026-11-19, from K4)* Sort by several columns in the `sort` RISC function
- *(2026-11-19, from K4)* Edit a saved test's expected values in the CISC tab (today: add the
  last run, rename or remove a test)
- *(2026-11-19, from K1)* A session list and creating sessions (K1 runs one demo session;
  `?session=<id>` opens another one with its own saved layout)

---

## Canvas → kit map

| Canvas board | Shows parts of |
|---|---|
| Wide · 3 panes + AI right | K1, K2 (D2.10), K3 (D3.7, D3.8), K5 (D5.1, D5.5, D5.6, D5.7) |
| Laptop 921×649 | K1, K2 (column menu), K3 (D3.6), K5 (floating panel, undo) |
| Narrow · AI bottom | K1 (`one` mode), K5 (bottom dock) |
| Studio · RISC | K4 (D4.9, D4.10, D4.12) |
| Studio · CISC | K4 (D4.4, D4.11) |
| Studio · Skills | K5 (D5.9, D5.10) |
| Parts & states | Tab states (K1), status chips (K2), links and embeds (K3), result cards and permission prompt (K5) |
