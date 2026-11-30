// Short messages at the bottom of the screen, with an optional action (Undo).
import { useEffect, useState } from "react";
import { X } from "lucide-react";

export interface Toast { id: number; text: string; action?: { label: string; run(): string | void }; tone?: "info" | "error" }

let toasts: Toast[] = [];
let next = 1;
const listeners = new Set<(t: Toast[]) => void>();
const emit = () => listeners.forEach((f) => f(toasts));

export function dismiss(id: number): void { toasts = toasts.filter((t) => t.id !== id); emit(); }

export function toast(t: Omit<Toast, "id">, ms = 6000): number {
  const id = next++;
  toasts = [...toasts, { ...t, id }];
  emit();
  if (ms > 0) window.setTimeout(() => dismiss(id), ms);
  return id;
}

export function Toasts() {
  const [list, setList] = useState(toasts);
  useEffect(() => { listeners.add(setList); return () => { listeners.delete(setList); }; }, []);
  if (!list.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast${t.tone === "error" ? " error" : ""}`}>
          <span>{t.text}</span>
          {t.action && (
            <button type="button" className="toast-action" onClick={() => {
              const followUp = t.action!.run();
              dismiss(t.id);
              if (followUp) toast({ text: followUp }, 4000);
            }}>{t.action.label}</button>
          )}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}><X size={12} /></button>
        </div>
      ))}
    </div>
  );
}
