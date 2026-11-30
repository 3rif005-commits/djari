// D2.3 · Ingest job queue: queued → processing → ready / failed.
//
// The job state lives on the file's registry record, so it survives a restart:
// at start, a file left "processing" (the app stopped mid-read) goes back to
// "queued" and is read again. Files are read one at a time, oldest upload first.
// Retry puts a failed file back in the queue.
import type { Engine } from "./engine";
import { ingestFile, ReadError } from "./ingest";
import type { Workspace } from "./workspace";

export class IngestQueue {
  private running = false;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly ws: Workspace, private readonly engine: Engine, private readonly log: (msg: string) => void = () => {}) {}

  /** After a restart: unfinished work goes back in the queue, then the queue runs. */
  async resume(): Promise<void> {
    for (const r of this.ws.list()) if (r.status === "processing") await this.ws.update(r.id, { status: "queued", progress: undefined });
    this.kick();
  }

  /** A file was queued: start reading if idle. */
  wake(): void {
    this.kick();
  }

  /** Put a failed file back in the queue. False when it isn't failed. */
  async retry(id: string): Promise<boolean> {
    const r = this.ws.get(id);
    if (!r || r.status !== "failed") return false;
    await this.ws.update(r.id, { status: "queued", error: undefined, progress: undefined });
    this.kick();
    return true;
  }

  /** Resolves when nothing is queued or processing (for tests and shutdown). */
  idle(): Promise<void> {
    if (!this.running && !this.next()) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  private next() {
    return this.ws.list().filter((r) => r.status === "queued").sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt))[0];
  }

  private kick(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  private async loop(): Promise<void> {
    try {
      for (let r = this.next(); r; r = this.next()) {
        await this.ws.update(r.id, { status: "processing", progress: 0, attempts: r.attempts + 1, error: undefined });
        const started = Date.now();
        try {
          const { tables, readAs } = await ingestFile(this.engine, r, this.ws.pathOf(r), (p) => {
            void this.ws.update(r!.id, { progress: Math.min(1, Math.max(0, p)) }, false);
          });
          await this.ws.update(r.id, { status: "ready", tables, readAs, progress: undefined });
          this.log(`ingest ${r.name}: ${tables.length} table(s) in ${Date.now() - started} ms`);
        } catch (e) {
          // Shown to the user: our own message, or a plain one. Never a cell value (P1).
          const message = e instanceof ReadError ? e.message : "Djari couldn't read this file. Retry, or check that it opens in a spreadsheet app.";
          this.log(`ingest ${r.name} failed: ${(e as Error).stack ?? e}`);
          await this.engine.dropFile(r.id).catch(() => {});
          await this.ws.update(r.id, { status: "failed", error: message, progress: undefined, tables: [] });
        }
      }
    } finally {
      this.running = false;
      if (this.next()) this.kick();
      else this.idleWaiters.splice(0).forEach((f) => f());
    }
  }
}
