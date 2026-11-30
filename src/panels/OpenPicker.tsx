// D1.6 · The open picker: "+" on a pane or Ctrl+K anywhere. Type to filter,
// ↑/↓ to choose, Enter opens in the pane it was opened for, Shift+Enter opens
// beside it, Esc closes. Lists what is in this session first (open or closed),
// then everything else the workspace has.
import { useEffect, useMemo, useRef, useState } from "react";
import type { TabKey, Where } from "../layout/sessionLayout";
import { TabIcon } from "./TabStrip";
import type { CatalogItem } from "./catalog";

interface OpenPickerProps {
  items: CatalogItem[];
  members: TabKey[];
  openKeys: TabKey[];
  target: string;
  /** The pane it opens into, for the heading. */
  paneLabel: string;
  canBeside: boolean;
  onPick(key: TabKey, where: Where): void;
  onClose(): void;
}

interface Row { item: CatalogItem; group: "session" | "other" }

export function filterItems(items: CatalogItem[], members: TabKey[], query: string): Row[] {
  const q = query.trim().toLowerCase();
  const hit = (i: CatalogItem) => !q || i.title.toLowerCase().includes(q) || i.key.toLowerCase().includes(q);
  const inSession = new Set(members);
  const session = members.map((k) => items.find((i) => i.key === k)).filter((i): i is CatalogItem => !!i && hit(i));
  const other = items.filter((i) => !inSession.has(i.key) && hit(i));
  return [...session.map((item) => ({ item, group: "session" as const })), ...other.map((item) => ({ item, group: "other" as const }))];
}

export function OpenPicker({ items, members, openKeys, target, paneLabel, canBeside, onPick, onClose }: OpenPickerProps) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const rows = useMemo(() => filterItems(items, members, query), [items, members, query]);

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => { setSel(0); }, [query]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const pick = (i: number, beside: boolean) => {
    const r = rows[i];
    if (r) onPick(r.item.key, beside && canBeside ? "beside" : "here");
  };

  return (
    <div className="picker-backdrop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="picker" role="dialog" aria-modal="true" aria-label="Open">
        <div className="picker-head">
          <input
            ref={input}
            className="picker-input"
            placeholder="Open a note, a source, a table…"
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="picker-list"
            aria-activedescendant={rows[sel] ? `pick-${sel}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(s + 1, rows.length - 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
              else if (e.key === "Enter") { e.preventDefault(); pick(sel, e.shiftKey); }
              else if (e.key === "Escape") { e.preventDefault(); onClose(); }
            }}
          />
          <span className="picker-where">into {paneLabel}</span>
        </div>
        <ul ref={list} id="picker-list" role="listbox" className="picker-list">
          {rows.length === 0 && <li className="picker-empty">Nothing matches “{query}”.</li>}
          {rows.map((r, i) => (
            <li key={r.item.key} className="picker-li">
              {(i === 0 || rows[i - 1].group !== r.group) && (
                <div className="picker-group">{r.group === "session" ? "In this session" : "Everything else"}</div>
              )}
              <div
                id={`pick-${i}`}
                data-i={i}
                role="option"
                aria-selected={i === sel}
                className={`picker-row${i === sel ? " sel" : ""}`}
                onPointerMove={() => setSel(i)}
                onClick={(e) => pick(i, e.shiftKey)}
              >
                <TabIcon t={{ ...r.item, isTarget: r.item.key === `n:${target}` }} />
                <span className="picker-title">{r.item.title}</span>
                {openKeys.includes(r.item.key) && <span className="picker-badge">open</span>}
                {canBeside && (
                  <button type="button" className="picker-beside" tabIndex={-1}
                    onClick={(e) => { e.stopPropagation(); onPick(r.item.key, "beside"); }}>
                    beside
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
        <div className="picker-foot">
          <span><kbd>↵</kbd> open here</span>
          {canBeside && <span><kbd>⇧</kbd><kbd>↵</kbd> beside</span>}
          <span><kbd>Esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}
