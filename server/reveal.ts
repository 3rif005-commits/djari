// Show a folder (or open a file) in the computer's own file manager / default app.
// The server is local (127.0.0.1), so this opens things on the user's screen.
// The path is passed as an argument, never through a shell.
import { spawn } from "node:child_process";

export function reveal(path: string, opts: { select?: boolean } = {}): boolean {
  const p = process.platform;
  const [cmd, args] =
    p === "darwin" ? ["open", opts.select ? ["-R", path] : [path]]
    : p === "win32" ? ["explorer.exe", opts.select ? [`/select,${path}`] : [path]]
    : ["xdg-open", [path]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}
