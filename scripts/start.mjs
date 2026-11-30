// Djari on this computer, for someone who downloaded it: start.bat (Windows) and
// start.sh (Mac, Linux) run this. The first time it asks for the AI key and installs
// what Djari needs; every time it prepares the app if the code changed, starts it and
// opens it in the browser. Ctrl+C (or closing the window) stops it.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

process.chdir(join(dirname(fileURLToPath(import.meta.url)), ".."));
const win = process.platform === "win32";
const PORT = Number(process.env.DJARI_PORT || 5174);
const URL_ = `http://localhost:${PORT}`;
const stop = (msg) => { console.error(`\n${msg}`); process.exit(1); };
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: win });
  if (r.status !== 0) stop(`« ${cmd} ${args.join(" ")} » n'a pas fonctionné (voir ci-dessus).`);
};

if (Number(process.versions.node.split(".")[0]) < 20) stop("Djari a besoin de Node.js 20 ou plus récent : https://nodejs.org (version LTS), puis relancez.");

// 1. The AI key, asked once and kept in .env (on this computer only).
if (!existsSync(".env")) copyFileSync(".env.example", ".env");
let env = readFileSync(".env", "utf8");
if (/^DJARI_MODEL_KEY=\s*$/m.test(env)) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const key = (await rl.question("\nCollez la clé de l'IA (DJARI_MODEL_KEY), ou Entrée pour continuer sans l'IA : ")).trim();
  rl.close();
  if (key) { env = env.replace(/^DJARI_MODEL_KEY=.*$/m, `DJARI_MODEL_KEY=${key}`); writeFileSync(".env", env); console.log("Clé enregistrée dans .env."); }
}

// The sample files the user guide uses, the first time (kept if already there).
const SAMPLES = ["demo/kit/livres_2026-08.csv", "demo/kit/livres_2026-09.csv", "demo/kit/livres_2026-10.xlsx", "fixtures/k7/clients_prod.csv", "fixtures/k7/clients_formation.csv", "fixtures/k7/header_row3.csv"];
if (!existsSync("workspace")) {
  mkdirSync("workspace/files", { recursive: true });
  for (const f of SAMPLES) if (existsSync(f)) copyFileSync(f, join("workspace/files", f.split("/").pop()));
}

// 2. Install (the first time), then build the app when the code is newer than the last build.
if (!existsSync("node_modules")) { console.log("\nInstallation (la première fois seulement, quelques minutes)…"); run("npm", ["ci", "--no-audit", "--no-fund"]); }
const newest = (p) => { const s = statSync(p); return s.isDirectory() ? Math.max(0, ...readdirSync(p).map((f) => newest(join(p, f)))) : s.mtimeMs; };
const built = existsSync("dist/index.html") ? statSync("dist/index.html").mtimeMs : 0;
if (Math.max(newest("src"), newest("shared"), newest("index.html")) > built) { console.log("\nPréparation de l'app…"); run("npx", ["vite", "build", "--logLevel", "error"]); }

// 3. Start, and open the browser once it answers.
console.log(`\nDjari démarre… il s'ouvrira dans le navigateur (${URL_}).\nPour l'arrêter : Ctrl+C ou fermez cette fenêtre.\n`);
const server = spawn("npx", ["tsx", "server/index.ts"], {
  stdio: ["ignore", "ignore", "inherit"], shell: win,
  env: { ...process.env, DJARI_PORT: String(PORT), DJARI_STATIC: "dist", DJARI_LOCAL: "1", NODE_NO_WARNINGS: "1" },
});
server.on("exit", (code) => { if (code) stop(`Djari s'est arrêté (code ${code}). Le port ${PORT} est peut-être déjà utilisé : fermez l'autre fenêtre Djari.`); process.exit(0); });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.kill(sig));
for (let i = 0; i < 90; i++) {
  if (await fetch(`${URL_}/api/workspace`).then((r) => r.ok, () => false)) {
    const open = win ? ["cmd", ["/c", "start", "", URL_]] : process.platform === "darwin" ? ["open", [URL_]] : ["xdg-open", [URL_]];
    spawn(open[0], open[1], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    console.log(`Djari est prêt : ${URL_}`);
    break;
  }
  await new Promise((r) => setTimeout(r, 1000));
}
