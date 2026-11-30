// Starts Djari's local server on localhost.
//   DJARI_WORKSPACE  the workspace folder (default: ./workspace)
//   DJARI_PORT       the port (default: 5174; Vite proxies /api to it)
//   DJARI_HOST      the address to listen on (default: 127.0.0.1, this computer only)
//   DJARI_PASSWORD, DJARI_STATIC   for a hosted copy: see server/web.ts
//   NEBIUS_API_KEY or NVIDIA_API_KEY, DJARI_MODEL, DJARI_MODEL_URL   the agent's model (server/agent/model.ts)
// Values can also be put in ./.env (not committed).
import { resolve } from "node:path";
import { loadDotEnv } from "./agent/model";

loadDotEnv(resolve(".env"));
const { createServer } = await import("./app");
const { requirePassword, serveApp } = await import("./web");

const root = resolve(process.env.DJARI_WORKSPACE || "workspace");
const port = Number(process.env.DJARI_PORT || 5174);

const { app } = await createServer(root, { logger: true, online: !!process.env.DJARI_STATIC });
if (process.env.DJARI_PASSWORD) requirePassword(app, process.env.DJARI_PASSWORD);
if (process.env.DJARI_STATIC) serveApp(app, resolve(process.env.DJARI_STATIC));
await app.listen({ host: process.env.DJARI_HOST || "127.0.0.1", port });
app.log.info(`workspace: ${root}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void app.close().then(() => process.exit(0)); });
