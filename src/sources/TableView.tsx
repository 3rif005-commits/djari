// D2.10 · The `t:` tab: a read-only table.
//
// - Virtualised: only the rows on screen are drawn, and rows are fetched from the
//   server a page at a time (D2.9), so 50k rows scroll like 50.
// - Column menu (▾ on a header): sort, and a filter whose operators fit the
//   column's type. Click a header's name to sort; drag its right edge to resize.
// - Cells show the original strings; sorting and filtering use the parsed values.
// - Select cells by dragging (or click, then Shift+click). The status bar shows
//   the count and the sum of the numeric cells, computed by the server, so a
//   selection taller than what is loaded is still summed exactly.
// - Sheet tabs at the bottom switch between the tables of one file.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Calendar, ChevronDown, Clock, Filter, Hash, NotebookPen, Table2, ToggleLeft, Type, X, type LucideIcon } from "lucide-react";
import type { ColumnType, Comparison, FileRecord, FilterNode, RowsQuery, RowsResult, SortKey, SumQuery, SumResult, TableSchema } from "../../shared/types";
import { tableKey, usePanels, useWritingTarget, type ViewerProps } from "../panels";
import { text, type Block, type Inline } from "../notes/blocks";
import { insertIntoNote, type Inserted } from "../notes/insert";
import { toast } from "../ui/toast";
import { useAnchor } from "./anchors";
import { buildRef, rangeText, type CellRange } from "./sourceRef";
import { getRows, getSum } from "./api";
import { tableTitle } from "./catalog";
import { useSources } from "./SourcesContext";
import { StatusChip } from "./StatusChip";
import { ExportMenu } from "../workbench/ExportMenu";

export const ROW_H = 28;
const HEAD_H = 32;
const GUTTER_W = 56;
const PAGE = 200;
const OVERSCAN = 8;
const MAX_PAGES = 40;

export interface ColFilter { op: Comparison; value?: string }
interface Sel { r0: number; c0: number; r1: number; c1: number }
const norm = (s: Sel) => ({ top: Math.min(s.r0, s.r1), bottom: Math.max(s.r0, s.r1), left: Math.min(s.c0, s.c1), right: Math.max(s.c0, s.c1) });

const NUMERIC: ColumnType[] = ["integer", "decimal"];
const OPS: Record<"text" | "ordered" | "boolean", [Comparison, string][]> = {
  text: [["contains", "contains"], ["eq", "is"], ["ne", "is not"], ["starts_with", "starts with"], ["ends_with", "ends with"], ["is_empty", "is empty"], ["not_empty", "is not empty"]],
  ordered: [["eq", "="], ["ne", "≠"], ["gt", ">"], ["ge", "≥"], ["lt", "<"], ["le", "≤"], ["is_empty", "is empty"], ["not_empty", "is not empty"]],
  boolean: [["eq", "is"], ["is_empty", "is empty"], ["not_empty", "is not empty"]],
};
const opsFor = (t: ColumnType) => (t === "text" ? OPS.text : t === "boolean" ? OPS.boolean : OPS.ordered);
const NO_VALUE: Comparison[] = ["is_empty", "not_empty"];
const TYPE_ICON: Record<ColumnType, LucideIcon> = { integer: Hash, decimal: Hash, boolean: ToggleLeft, date: Calendar, datetime: Clock, text: Type };

/** The filter tree for the column filters (all of them must match). */
export function filterTree(filters: Record<string, ColFilter>, columns: TableSchema["columns"]): FilterNode | null {
  const parts: FilterNode[] = Object.entries(filters).map(([column, f]) => {
    const type = columns.find((c) => c.name === column)?.type;
    if (NO_VALUE.includes(f.op)) return { column, op: f.op };
    const value = type === "boolean" ? f.value === "true" : NUMERIC.includes(type!) ? Number(f.value) : f.value ?? "";
    return { column, op: f.op, value };
  });
  return parts.length === 0 ? null : parts.length === 1 ? parts[0] : { and: parts };
}

/** The column filters a tree came from (filterTree's inverse), or null if it isn't one. */
export function filtersFromTree(tree: FilterNode | null | undefined, columns: TableSchema["columns"]): Record<string, ColFilter> | null {
  if (!tree) return {};
  const leaves = "and" in tree ? tree.and : [tree];
  const out: Record<string, ColFilter> = {};
  for (const n of leaves) {
    if (!n || !("column" in n) || !columns.some((c) => c.name === n.column)) return null;
    out[n.column] = NO_VALUE.includes(n.op) ? { op: n.op } : { op: n.op, value: String(n.value ?? "") };
  }
  return out;
}

const MAX_ADD_ROWS = 200;

/** What "Add to note" puts in the note: the cells as a table (one cell: its value), and a link back to them. */
export function cellsToBlocks(opts: { header: string[]; rows: (string | null)[][]; label: string; ref: string }): Block[] {
  const pill: Inline = { type: "source", label: opts.label, ref: opts.ref };
  if (opts.rows.length === 1 && opts.header.length === 1) {
    return [{ type: "paragraph", content: [text(opts.rows[0][0] ?? ""), text(" "), pill] }];
  }
  return [
    { type: "table", rows: [opts.header, ...opts.rows.map((r) => r.map((v) => v ?? ""))].map((r) => r.map((v) => (v ? [text(v)] : []))) },
    { type: "paragraph", content: [text("Source: "), pill] },
  ];
}

function undoToast(target: string, inserted: Inserted) {
  toast({
    text: `Added to ${target}`,
    action: {
      label: "Undo",
      run: () => {
        const r = inserted.undo();
        return r === "undone" ? `Removed from ${target}.` : r === "edited" ? "Can't undo: the note was edited since." : "Can't undo: that part of the note is gone.";
      },
    },
  });
}

function defaultWidth(c: { name: string; type: ColumnType }) {
  return Math.round(Math.max(NUMERIC.includes(c.type) ? 100 : 120, Math.min(260, c.name.length * 8 + 56)));
}

function readWidths(tableId: string, columns: TableSchema["columns"]): number[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(`djari:colw:${tableId}`) ?? "null");
    if (Array.isArray(v) && v.length === columns.length && v.every((x) => Number.isFinite(x))) return v;
  } catch { /* fall through */ }
  return columns.map(defaultWidth);
}

const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });

/**
 * K7 · What the grid shows: a workspace table, or a result (r_12). A workspace table
 * also has its file (citations, embeds, the file's other tables, its status).
 */
export interface GridSource {
  key: string;
  title: string;
  columns: TableSchema["columns"];
  rowCount: number;
  rows(q: RowsQuery, signal?: AbortSignal): Promise<RowsResult>;
  sum(q: SumQuery, signal?: AbortSignal): Promise<SumResult>;
  table?: { schema: TableSchema; file: FileRecord };
  /** Buttons for the bar (a result's Export, Keep…). */
  actions?: ReactNode;
}

export function TableView({ id, tabKey }: ViewerProps) {
  const { table } = useSources();
  const t = table(id);
  const source = useMemo<GridSource | null>(() => (t ? {
    key: t.schema.tableId, title: tableTitle(t.schema), columns: t.schema.columns, rowCount: t.schema.rowCount,
    rows: (q, signal) => getRows(t.schema.tableId, q, signal), sum: (q, signal) => getSum(t.schema.tableId, q, signal),
    table: { schema: t.schema, file: t.file },
    // D7.3 · the whole table (not only the rows on screen) as a file.
    actions: <ExportMenu table={t.schema.name} name={tableTitle(t.schema)} compact />,
  } : null), [t?.schema, t?.file]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!t || !source) return <div className="src-empty">This table is no longer in the workspace.</div>;
  // A new read of the file starts a fresh grid.
  return <Grid key={`${t.schema.tableId}:${t.file.attempts}:${t.schema.rowCount}`} source={source} tabKey={tabKey} />;
}

export function Grid({ source, tabKey }: { source: GridSource; tabKey: string }) {
  const panels = usePanels();
  const cols = source.columns;
  const schema = source.table?.schema;
  const file = source.table?.file;
  const [sort, setSort] = useState<SortKey | null>(null);
  const [filters, setFilters] = useState<Record<string, ColFilter>>({});
  const [widths, setWidths] = useState(() => readWidths(source.key, cols));
  const [sel, setSel] = useState<Sel | null>(null);
  const [menu, setMenu] = useState<{ col: number; x: number; y: number } | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  /** The query whose first page has arrived. */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const writing = useWritingTarget();
  const [error, setError] = useState<string | null>(null);
  const [, bump] = useState(0);

  const filter = useMemo(() => filterTree(filters, cols), [filters, cols]);
  const query = useMemo(() => ({ sort: sort ? [sort] : [], filter }), [sort, filter]);
  const queryKey = JSON.stringify(query);

  // ── rows, a page at a time ────────────────────────────────────────────────
  const pages = useRef(new Map<number, (string | null)[][]>());
  const inflight = useRef(new Map<number, AbortController>());
  const fetchPage = useCallback((p: number) => {
    if (pages.current.has(p) || inflight.current.has(p)) return;
    const ctl = new AbortController();
    inflight.current.set(p, ctl);
    source.rows({ ...query, offset: p * PAGE, limit: PAGE }, ctl.signal)
      .then((r) => {
        pages.current.set(p, r.rows);
        setTotal(r.total);
        if (p === 0) setLoadedFor(JSON.stringify(query));
        setError(null);
        // Keep memory flat: forget the pages furthest from this one.
        if (pages.current.size > MAX_PAGES) {
          const far = [...pages.current.keys()].sort((a, b) => Math.abs(b - p) - Math.abs(a - p)).slice(0, pages.current.size - MAX_PAGES);
          far.forEach((k) => pages.current.delete(k));
        }
        bump((n) => n + 1);
      })
      .catch((e: Error) => { if (e.name !== "AbortError") setError(e.message); })
      .finally(() => inflight.current.delete(p));
  }, [source.key, query]); // eslint-disable-line react-hooks/exhaustive-deps

  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });

  useEffect(() => {
    inflight.current.forEach((c) => c.abort());
    inflight.current.clear();
    pages.current.clear();
    setTotal(null);
    setSel(null);
    scroller.current?.scrollTo({ top: 0 });
    setView((v) => ({ ...v, top: 0 }));
    fetchPage(0);
  }, [queryKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView((v) => ({ ...v, height: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // D3.7 · A source link asked for a place in this table: restore its view, then select the cells.
  const anchor = useAnchor(source.key);
  const pending = useRef<CellRange | null>(null);
  useEffect(() => {
    if (!anchor) return;
    pending.current = anchor.range ?? null;
    setSort(anchor.sort?.[0] ?? null);
    setFilters(filtersFromTree(anchor.filter, cols) ?? {});
    setMenu(null);
  }, [anchor?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const r = pending.current;
    if (!r || total === null || loadedFor !== queryKey) return;
    pending.current = null;
    const last = Math.max(0, total - 1);
    setSel({ r0: Math.min(r.r0, last), c0: Math.min(r.c0, cols.length - 1), r1: Math.min(r.r1, last), c1: Math.min(r.c1, cols.length - 1) });
    const top = Math.max(0, r.r0 * ROW_H - 3 * ROW_H);
    scroller.current?.scrollTo({ top });
    setView((v) => ({ ...v, top }));
  });

  const count = total ?? 0;
  const first = Math.max(0, Math.floor(view.top / ROW_H) - OVERSCAN);
  const last = Math.min(count, Math.ceil((view.top + view.height) / ROW_H) + OVERSCAN);
  useEffect(() => {
    if (total === null) return;
    for (let p = Math.floor(first / PAGE); p <= Math.floor(Math.max(first, last - 1) / PAGE); p++) fetchPage(p);
  }, [first, last, total, fetchPage]);


  // ── selection and its sum ─────────────────────────────────────────────────
  const dragging = useRef(false);
  useEffect(() => {
    const up = () => { dragging.current = false; };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);
  function down(e: RMouseEvent, r: number, c: number) {
    if (e.button !== 0) return;
    e.preventDefault();
    scroller.current?.focus({ preventScroll: true });
    setSel((s) => (e.shiftKey && s ? { ...s, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c }));
    dragging.current = true;
  }
  const enter = (r: number, c: number) => { if (dragging.current) setSel((s) => (s ? { ...s, r1: r, c1: c } : s)); };
  // Rows are memoised; they call the latest handlers through these refs.
  const downRef = useRef(down);
  downRef.current = down;
  const enterRef = useRef(enter);
  enterRef.current = enter;

  const [sum, setSum] = useState<{ sum: number | null; numbers: number } | null>(null);
  const box = sel ? norm(sel) : null;
  const boxKey = box ? `${box.top}:${box.bottom}:${box.left}:${box.right}` : "";
  useEffect(() => {
    setSum(null);
    if (!box) return;
    const numeric = cols.slice(box.left, box.right + 1).filter((c) => NUMERIC.includes(c.type)).map((c) => c.name);
    if (!numeric.length) return;
    const ctl = new AbortController();
    const timer = window.setTimeout(() => {
      source.sum({ ...query, columns: numeric, offset: box.top, limit: box.bottom - box.top + 1 }, ctl.signal)
        .then((r) => {
          const vals = Object.values(r.sums).filter((v): v is number => v !== null);
          setSum({ sum: vals.length ? vals.reduce((a, b) => a + b, 0) : null, numbers: Object.values(r.counts).reduce((a, b) => a + b, 0) });
        })
        .catch(() => {});
    }, 120);
    return () => { window.clearTimeout(timer); ctl.abort(); };
  }, [boxKey, queryKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── columns: resize, sort, menu ───────────────────────────────────────────
  function startResize(e: React.PointerEvent, c: number) {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX, w0 = widths[c];
    let next = widths;
    const move = (ev: PointerEvent) => { next = widths.map((w, i) => (i === c ? Math.max(56, Math.round(w0 + ev.clientX - x0)) : w)); setWidths(next); };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("dragging", "col-resize");
      try { window.localStorage.setItem(`djari:colw:${source.key}`, JSON.stringify(next)); } catch { /* private mode */ }
    };
    document.body.classList.add("dragging", "col-resize");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  const cycleSort = (name: string) =>
    setSort((s) => (s?.column !== name ? { column: name, dir: "asc" } : s.dir === "asc" ? { column: name, dir: "desc" } : null));

  const fullWidth = GUTTER_W + widths.reduce((a, b) => a + b, 0);

  const rows = [];
  for (let r = first; r < last; r++) {
    const page = pages.current.get(Math.floor(r / PAGE));
    const inSel = box && r >= box.top && r <= box.bottom;
    rows.push(
      <Row key={r} r={r} cells={page ? page[r % PAGE] : null} cols={cols} widths={widths} width={fullWidth}
        selLeft={inSel ? box!.left : -1} selRight={inSel ? box!.right : -1} down={downRef} enter={enterRef} />,
    );
  }

  const tableIndex = schema ? Number(schema.tableId.split("_")[1]) : 0;
  const [adding, setAdding] = useState(false);

  /** D3.10 · The selected cells into the note being written in. */
  async function addToNote() {
    if (!box || !writing || adding || !file || !schema) return;
    setAdding(true);
    try {
      const rows = Math.min(box.bottom - box.top + 1, MAX_ADD_ROWS);
      const r = await source.rows({ ...query, offset: box.top, limit: rows });
      const range = { c0: box.left, r0: box.top, c1: box.right, r1: box.top + rows - 1 };
      const blocks = cellsToBlocks({
        header: cols.slice(box.left, box.right + 1).map((c) => c.name),
        rows: r.rows.map((row) => row.slice(box.left, box.right + 1)),
        label: `${tableTitle(schema)} · ${rangeText(range)}`,
        ref: buildRef({ fileId: file.id, table: tableIndex, range, sort: query.sort.length ? query.sort : undefined, filter: query.filter ?? undefined }),
      });
      const inserted = await insertIntoNote(writing.noteId, blocks, { reveal: writing.reveal });
      undoToast(writing.title, inserted);
      if (box.bottom - box.top + 1 > MAX_ADD_ROWS) toast({ text: `Only the first ${MAX_ADD_ROWS} rows were added. For more, use Embed in note.` });
    } catch (e) {
      toast({ text: (e as Error).message, tone: "error" });
    } finally { setAdding(false); }
  }

  /** D3.8 · This view (sort, filters) as a live table in the note. */
  async function embedInNote() {
    if (!writing || !file) return;
    try {
      const spec = {
        file: file.name, table: tableIndex, limit: 10,
        ...(filter ? { filter } : {}), ...(sort ? { sort: [sort] } : {}),
      };
      const inserted = await insertIntoNote(writing.noteId, [{ type: "tableEmbed", spec }], { reveal: writing.reveal });
      undoToast(writing.title, inserted);
    } catch (e) {
      toast({ text: (e as Error).message, tone: "error" });
    }
  }

  const siblings = file?.tables ?? [];
  const pane = panels.whereIs(tabKey);
  const nFilters = Object.keys(filters).length;
  const selRows = box ? box.bottom - box.top + 1 : 0, selCols = box ? box.right - box.left + 1 : 0;

  return (
    <div className="grid">
      <div className="g-bar">
        <span className="g-count">
          {total === null ? "Loading…" : nFilters ? `${count.toLocaleString()} of ${source.rowCount.toLocaleString()} rows` : `${source.rowCount.toLocaleString()} row${source.rowCount === 1 ? "" : "s"}`}
          {" · "}{cols.length} columns
        </span>
        {Object.entries(filters).map(([name, f]) => (
          <span key={name} className="g-filter-chip">
            <Filter size={11} aria-hidden /> {name} {opsFor(cols.find((c) => c.name === name)!.type).find(([o]) => o === f.op)?.[1]} {NO_VALUE.includes(f.op) ? "" : f.value}
            <button type="button" aria-label={`Clear the filter on ${name}`}
              onClick={() => setFilters((fs) => { const n = { ...fs }; delete n[name]; return n; })}><X size={11} /></button>
          </span>
        ))}
        <span className="ws-spacer" />
        {file && <StatusChip file={file} compact />}
        {source.actions}
        {writing && file && (
          <button type="button" className="g-action" onClick={() => void embedInNote()} title={`Put this view (with its sort and filters) in ${writing.title} as a live table`}>
            <Table2 size={13} aria-hidden /> Embed in note
          </button>
        )}
      </div>
      {error && <p className="g-error">{error}</p>}

      <div className="g-scroll" ref={scroller} tabIndex={0} role="grid" aria-rowcount={count + 1} aria-colcount={cols.length}
        aria-label={source.title}
        onScroll={(e) => { const top = e.currentTarget.scrollTop; setView((v) => (v.top === top ? v : { ...v, top })); setMenu(null); }}
        onKeyDown={(e) => { if (e.key === "Escape") setSel(null); }}>
        <div className="g-canvas" style={{ height: HEAD_H + count * ROW_H, width: fullWidth }}>
          <div className="g-head" role="row" style={{ width: fullWidth }}>
            <div className="g-gutter g-corner" />
            {cols.map((c, ci) => {
              const sorted = sort?.column === c.name ? sort.dir : null;
              const Icon = TYPE_ICON[c.type];
              return (
                <div key={ci} role="columnheader" className={`g-hcell${filters[c.name] ? " filtered" : ""}`} style={{ width: widths[ci] }}
                  aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}>
                  <button type="button" className="g-hname" onClick={() => cycleSort(c.name)} title={`${c.name} (${c.type}). Click to sort.`}>
                    <Icon size={12} className="g-glyph" aria-hidden />
                    <span className="g-htext">{c.name}</span>
                    {sorted === "asc" && <ArrowUp size={12} aria-label="sorted ascending" />}
                    {sorted === "desc" && <ArrowDown size={12} aria-label="sorted descending" />}
                  </button>
                  <button type="button" className="g-hmenu" aria-label={`Menu for ${c.name}`}
                    onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu(menu?.col === ci ? null : { col: ci, x: r.right, y: r.bottom }); }}>
                    <ChevronDown size={13} />
                  </button>
                  <div className="g-resize" onPointerDown={(e) => startResize(e, ci)} onDoubleClick={() => setWidths((w) => w.map((x, i) => (i === ci ? defaultWidth(c) : x)))} />
                </div>
              );
            })}
          </div>
          {rows}
          {total === 0 && <div className="g-none" style={{ top: HEAD_H }}>{nFilters ? "No rows match these filters." : "This table has no rows."}</div>}
        </div>
      </div>

      <div className="g-status" aria-live="polite">
        {box ? (
          <>
            <span>{selRows === 1 && selCols === 1 ? "1 cell" : `${selRows.toLocaleString()} × ${selCols} cells`}</span>
            {sum && <span>Count <b>{sum.numbers.toLocaleString()}</b></span>}
            {sum?.sum !== null && sum && <span>Sum <b>{fmt(sum.sum!)}</b></span>}
            {writing && file && (
              <button type="button" className="g-action" disabled={adding} onClick={() => void addToNote()}
                title={`Add these cells to ${writing.title}, with a link back to them`}>
                <NotebookPen size={13} aria-hidden /> Add to {writing.title.length > 22 ? writing.title.slice(0, 21) + "…" : writing.title}
              </button>
            )}
          </>
        ) : <span className="g-hint">Drag across cells to sum them</span>}
      </div>

      {siblings.length > 1 && (
        <nav className="g-sheets" aria-label="Tables in this file">
          {siblings.map((s) => (
            <button key={s.tableId} type="button" className={`g-sheet${s.tableId === schema?.tableId ? " on" : ""}`}
              aria-current={s.tableId === schema?.tableId}
              onClick={() => panels.openTab(tableKey(s.tableId), pane >= 0 ? pane : "here")}>
              {tableTitle(s).replace(/^.*? · /, "")}
            </button>
          ))}
        </nav>
      )}

      {menu && (
        <ColumnMenu
          column={cols[menu.col]}
          at={menu}
          sort={sort}
          filter={filters[cols[menu.col].name]}
          onSort={(dir) => { setSort(dir ? { column: cols[menu.col].name, dir } : null); setMenu(null); }}
          onFilter={(f) => {
            const name = cols[menu.col].name;
            setFilters((fs) => { const n = { ...fs }; if (f) n[name] = f; else delete n[name]; return n; });
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

type Handler<A extends unknown[]> = { current: (...a: A) => void };

/** One row of the grid. Memoised: scrolling only draws the rows that come into view. */
const Row = memo(function Row({ r, cells, cols, widths, width, selLeft, selRight, down, enter }: {
  r: number;
  cells: (string | null)[] | null | undefined;
  cols: TableSchema["columns"];
  widths: number[];
  width: number;
  /** The selected column range in this row, or -1. */
  selLeft: number;
  selRight: number;
  down: Handler<[RMouseEvent, number, number]>;
  enter: Handler<[number, number]>;
}) {
  return (
    <div className={`g-row${cells ? "" : " loading"}`} style={{ top: HEAD_H + r * ROW_H, width }} role="row" aria-rowindex={r + 2}>
      <div className="g-gutter" role="rowheader">{r + 1}</div>
      {cols.map((c, ci) => {
        const v = cells?.[ci];
        return (
          <div key={ci} role="gridcell"
            className={`g-cell${NUMERIC.includes(c.type) ? " num" : ""}${ci >= selLeft && ci <= selRight ? " sel" : ""}`}
            style={{ width: widths[ci] }}
            onMouseDown={(e) => down.current(e, r, ci)} onMouseEnter={() => enter.current(r, ci)}
            title={v && v.length > 30 ? v : undefined}>
            {cells ? v : <span className="g-skel" />}
          </div>
        );
      })}
    </div>
  );
});

function ColumnMenu({ column, at, sort, filter, onSort, onFilter, onClose }: {
  column: { name: string; type: ColumnType };
  at: { x: number; y: number };
  sort: SortKey | null;
  filter?: ColFilter;
  onSort(dir: "asc" | "desc" | null): void;
  onFilter(f: ColFilter | null): void;
  onClose(): void;
}) {
  const ops = opsFor(column.type);
  const [op, setOp] = useState<Comparison>(filter?.op ?? ops[0][0]);
  const [value, setValue] = useState(filter?.value ?? (column.type === "boolean" ? "true" : ""));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc); };
  }, [onClose]);
  const needsValue = !NO_VALUE.includes(op);
  const inputType = NUMERIC.includes(column.type) ? "number" : column.type === "date" ? "date" : column.type === "datetime" ? "datetime-local" : "text";
  const isSorted = sort?.column === column.name;
  const style = { left: Math.max(8, Math.min(at.x - 260, window.innerWidth - 268)), top: Math.min(at.y + 4, window.innerHeight - 280) };

  return (
    <div className="g-menu" ref={ref} role="menu" style={style} aria-label={`${column.name} column`}>
      <button type="button" role="menuitem" className={isSorted && sort?.dir === "asc" ? "on" : ""} onClick={() => onSort("asc")}><ArrowUp size={13} /> Sort ascending</button>
      <button type="button" role="menuitem" className={isSorted && sort?.dir === "desc" ? "on" : ""} onClick={() => onSort("desc")}><ArrowDown size={13} /> Sort descending</button>
      {isSorted && <button type="button" role="menuitem" onClick={() => onSort(null)}><X size={13} /> Clear sort</button>}
      <form className="g-menu-filter" onSubmit={(e) => { e.preventDefault(); if (!needsValue || value !== "") onFilter({ op, ...(needsValue ? { value } : {}) }); }}>
        <span className="g-menu-label">Filter</span>
        <select aria-label="Condition" value={op} onChange={(e) => setOp(e.target.value as Comparison)}>
          {ops.map(([o, label]) => <option key={o} value={o}>{label}</option>)}
        </select>
        {needsValue && (column.type === "boolean"
          ? <select aria-label="Value" value={value} onChange={(e) => setValue(e.target.value)}><option value="true">true</option><option value="false">false</option></select>
          : <input aria-label="Value" type={inputType} step="any" value={value} autoFocus onChange={(e) => setValue(e.target.value)} />)}
        <div className="g-menu-actions">
          {filter && <button type="button" onClick={() => onFilter(null)}>Clear filter</button>}
          <button type="submit" className="primary" disabled={needsValue && value === ""}>Apply</button>
        </div>
      </form>
    </div>
  );
}
