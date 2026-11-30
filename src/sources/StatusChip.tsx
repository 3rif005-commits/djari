// D2.11 · A file's state in one chip: waiting, reading (with how far), ready,
// or failed with a Retry button.
import { useState } from "react";
import { AlertCircle, Check, RotateCw } from "lucide-react";
import type { FileRecord } from "../../shared/types";
import { useSources } from "./SourcesContext";

export function StatusChip({ file, compact = false }: { file: FileRecord; compact?: boolean }) {
  const { retry, forget } = useSources();
  const [busy, setBusy] = useState(false);
  switch (file.status) {
    case "queued":
      return <span className="chip chip-wait"><span className="chip-spin" aria-hidden />Waiting to read</span>;
    case "processing":
      return (
        <span className="chip chip-wait" role="status">
          <span className="chip-spin" aria-hidden />
          Reading{file.progress !== undefined ? ` ${Math.round(file.progress * 100)}%` : "…"}
        </span>
      );
    case "ready":
      return compact ? null : <span className="chip chip-ok"><Check size={12} aria-hidden />Ready</span>;
    case "missing":
      return (
        <span className="chip chip-fail" title="This file is no longer in the workspace's files folder. Put it back, or remove it from the list.">
          <AlertCircle size={12} aria-hidden />Missing from folder
          <button type="button" className="chip-btn" disabled={busy}
            onClick={async () => { setBusy(true); try { await forget(file.id); } finally { setBusy(false); } }}>
            Remove
          </button>
        </span>
      );
    case "failed":
      return (
        <span className="chip chip-fail" title={file.error}>
          <AlertCircle size={12} aria-hidden />Couldn't read
          <button type="button" className="chip-btn" disabled={busy}
            onClick={async () => { setBusy(true); try { await retry(file.id); } finally { setBusy(false); } }}>
            <RotateCw size={11} aria-hidden /> Retry
          </button>
        </span>
      );
  }
}
