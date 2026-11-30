# Djari demo: script (about 6 minutes)

**Task your friend cares about:** the monthly consolidation of book orders
(stack the monthly exports, keep one month, export). Files: `demo/kit/`
(`livres_2026-08.csv` in Windows-1252 with `;`, `livres_2026-09.csv`, `livres_2026-10.xlsx`).

**Before recording:** start with an EMPTY workspace (new workspace folder, `npm run dev`),
window 1920x1080, browser zoom 110%. Keep the three files in a folder ready for the upload dialog.

---

## Scene 1 · Empty workspace (20 s)
Show the empty panes: no files, no notes. Say: "Nothing here. The AI will never see my data."

## Scene 2 · Settings: RISC, CISC, Skills (60 s)
Gear in the top bar (or Ctrl+,).
1. **Functions · RISC**: small, single-purpose (`filter_month`, `normalize`, `make_key`).
2. **Functions · CISC**: bigger jobs built from them (`stack_tables`, `lookup`, `compare_values`).
3. **Skills**: a skill is a recipe that tells the AI which functions to chain.
4. Say: "The AI only picks functions and parameters. The functions run on my machine."

## Scene 3 · Create a new function and test it (90 s)
Settings → Functions · CISC → **New function** → name `orders_summary`.
Ask for: "Total quantity and total amount per month of a date column."
Open **Test with the agent** → test request: "Summarise orders per month" → **Keep as a test**.
(Tip: if the model is slow, rehearse once and keep the result.)
Close with Esc ("‹ Workspace").

## Scene 4 · Upload the files (30 s)
Upload `demo/kit/*` (three files). Open one: show the Windows-1252 `;` file reads correctly
(accents fine), and the XLSX date reads as a real date.

## Scene 5 · Ask the AI, approve permission (60 s)
In the AI panel, type this prompt:

> Consolidate the three monthly files livres_2026-08.csv, livres_2026-09.csv and
> livres_2026-10.xlsx into one table, keep only October 2026 shipments (column "Expédié le"),
> then export the result as CSV for French Excel named "Livres octobre".

The AI plans `stack_tables` → `filter_month` → `export_result`.
`export_result` is a **write**, so a permission card appears: show it, click **Allow**.
Show the result: 3 rows, exported file name. Point out: the answer text has holes filled locally.

## Scene 6 · Run a function yourself with `!` (75 s)
In the AI panel type `!` and show the completion list, then:

```
!stack_tables livres_*
```
It asks for what's missing. Then chain, steering the parameter in the line editor
(use ↑ to recall the line, edit the month, Enter):

```
!stack_tables livres_* | filter_month "Expédié le" 2026-09
```
Change `2026-09` → `2026-10` with the keyboard, run again. Show the new result (rows change).
Optionally `| export_result csv separator=; name="Livres via bang"` (it asks y/N).
Say: "No AI involved, same permissions, logged as 'you, in the AI panel'."

## Scene 7 · Note page and export (60 s)
New note → title "Consolidation octobre". Write remarks, for example:

- What it does: stacks the 3 monthly exports and adds a `source` column.
- Filters the rows shipped in October 2026 only.
- August file is Windows-1252 with `;`: read correctly, no manual fix.
- Export goes to `exports/`, never overwrites.

On the result tab use **Insert into note** to drop the table in, then **Export** the note
(and the result as XLSX: Results, Summary, Parameters sheets). Open the `exports/` file at the end.

## Closing line
"The AI planned it, I approved it, my machine did it, and the AI never saw a single row."
