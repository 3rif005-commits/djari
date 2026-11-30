// Djari on this computer, for someone who downloaded it: start.bat (Windows) and
// start.sh (Mac, Linux) run this. Each time it:
//   1. looks on GitHub for a newer version and, if the person agrees, downloads and installs it
//   2. the first time, asks for the AI key
//   3. installs what Djari needs, and prepares the app when the code changed
//   4. starts Djari and opens it in the browser (Ctrl+C or closing the window stops it)
// The person's files and settings are kept outside the app folder, in Documents/Djari
// (DJARI_DATA moves it), so an update replaces the code and never touches them.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

const REPO = "3rif005-commits/djari";
process.chdir(join(dirname(fileURLToPath(import.meta.url)), ".."));
const win = process.platform === "win32";
const PORT = Number(process.env.DJARI_PORT || 5174);
const URL_ = `http://localhost:${PORT}`;
const stop = (msg) => { console.error(`\n${msg}`); process.exit(1); };
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: win });
  if (r.status !== 0) stop(`« ${cmd} ${args.join(" ")} » n'a pas fonctionné (voir ci-dessus).`);
};
const ask = async (q) => { const rl = createInterface({ input: process.stdin, output: process.stdout }); const a = await rl.question(q); rl.close(); return a.trim(); };

if (Number(process.versions.node.split(".")[0]) < 20) stop("Djari a besoin de Node.js 20 ou plus récent : https://nodejs.org (version LTS), puis relancez.");

// Where the person's files and settings live: outside the app folder.
const docs = join(homedir(), "Documents");
const DATA = process.env.DJARI_DATA || join(existsSync(docs) ? docs : homedir(), "Djari");
const WORKSPACE = join(DATA, "workspace"), ENV = join(DATA, ".env");
mkdirSync(DATA, { recursive: true });
const move = (from, to) => { if (!existsSync(from) || existsSync(to)) return; try { renameSync(from, to); } catch { cpSync(from, to, { recursive: true }); rmSync(from, { recursive: true, force: true }); } };
move("workspace", WORKSPACE); // from a version that kept them in the app folder
move(".env", ENV);

// 1. A newer version on GitHub: say so, and install it only if the person agrees.
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
/** The installed packages, without Djari's own version number. */
const deps = () => { const l = JSON.parse(readFileSync("package-lock.json", "utf8")); delete l.version; if (l.packages?.[""]) delete l.packages[""].version; return JSON.stringify(l); };
if (!process.env.DJARI_NO_UPDATE) {
  const rel = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { signal: AbortSignal.timeout(6000), headers: { accept: "application/vnd.github+json" } })
    .then((r) => (r.ok ? r.json() : null), () => null); // offline, or GitHub not answering: start as is
  const latest = rel?.tag_name?.replace(/^v/, "");
  if (latest && newer(latest, version)) {
    console.log(`\nNouvelle version de Djari disponible : ${latest} (vous avez ${version}).`);
    if (rel.body?.trim()) console.log(rel.body.trim().split(/\r?\n/).slice(0, 12).map((l) => `  ${l}`).join("\n"));
    if (/^(o|oui|y|yes)$/i.test(await ask("Mettre à jour maintenant ? (O/N) : "))) {
      console.log("Téléchargement…");
      const tmp = mkdtempSync(join(tmpdir(), "djari-update-"));
      try {
        const res = await fetch(rel.tarball_url, { signal: AbortSignal.timeout(300000) });
        if (!res.ok) throw new Error(`GitHub a répondu ${res.status}`);
        const parts = []; let got = 0, shown = 0;
        for await (const part of res.body) {
          parts.push(part); got += part.length;
          if (got - shown > 256 * 1024) { shown = got; process.stdout.write(`\r  ${(got / 1048576).toFixed(1)} Mo`); }
        }
        process.stdout.write(`\r  ${(got / 1048576).toFixed(1)} Mo\n`);
        writeFileSync(join(tmp, "djari.tar.gz"), Buffer.concat(parts));
        const x = spawnSync("tar", ["-xzf", "djari.tar.gz"], { cwd: tmp, stdio: "inherit" });
        if (x.status !== 0) throw new Error("le fichier téléchargé n'a pas pu être ouvert");
        const top = readdirSync(tmp).find((f) => f !== "djari.tar.gz" && statSync(join(tmp, f)).isDirectory());
        if (!top || !existsSync(join(tmp, top, "package.json"))) throw new Error("le fichier téléchargé n'est pas Djari");
        console.log("Installation…");
        const src = join(tmp, top), lock = deps();
        for (const name of readdirSync(src)) {
          if (["node_modules", "dist", "workspace", ".env"].includes(name)) continue;
          const from = join(src, name);
          // start.bat runs while this happens: Windows reads it as it goes, so leave it alone when unchanged.
          if (statSync(from).isFile() && existsSync(name) && statSync(name).isFile() && readFileSync(from).equals(readFileSync(name))) continue;
          rmSync(name, { recursive: true, force: true });
          cpSync(from, name, { recursive: true });
        }
        rmSync("dist", { recursive: true, force: true }); // prepared again below, from the new code
        if (deps() !== lock) run("npm", ["ci", "--no-audit", "--no-fund"]); // only when the packages changed, not just the version
        console.log(`Djari est à jour (${latest}).`);
      } catch (e) {
        console.error(`La mise à jour n'a pas pu se faire (${e.message}). Djari démarre dans sa version actuelle.`);
      } finally { rmSync(tmp, { recursive: true, force: true }); }
      // Start again with the new code (this file may have changed too).
      const again = spawnSync(process.execPath, ["scripts/start.mjs"], { stdio: "inherit", env: { ...process.env, DJARI_NO_UPDATE: "1" } });
      process.exit(again.status ?? 0);
    }
  }
}

// 2. The AI key, asked once and kept in Documents/Djari/.env (on this computer only).
if (!existsSync(ENV)) copyFileSync(".env.example", ENV);
let env = readFileSync(ENV, "utf8");
if (/^DJARI_MODEL_KEY=\s*$/m.test(env)) {
  const key = await ask("\nCollez la clé de l'IA (DJARI_MODEL_KEY), ou Entrée pour continuer sans l'IA : ");
  if (key) { env = env.replace(/^DJARI_MODEL_KEY=.*$/m, `DJARI_MODEL_KEY=${key}`); writeFileSync(ENV, env); console.log(`Clé enregistrée dans ${ENV}.`); }
}
const settings = {};
for (const line of env.split(/\r?\n/)) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !line.trim().startsWith("#")) settings[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
}

// The sample files the user guide uses, the first time.
const SAMPLES = ["demo/kit/livres_2026-08.csv", "demo/kit/livres_2026-09.csv", "demo/kit/livres_2026-10.xlsx", "fixtures/k7/clients_prod.csv", "fixtures/k7/clients_formation.csv", "fixtures/k7/header_row3.csv"];
if (!existsSync(WORKSPACE)) {
  mkdirSync(join(WORKSPACE, "files"), { recursive: true });
  for (const f of SAMPLES) if (existsSync(f)) copyFileSync(f, join(WORKSPACE, "files", f.split("/").pop()));
}

// 3. Install (the first time), then prepare the app when the code is newer than the last build.
if (!existsSync("node_modules")) { console.log("\nInstallation (la première fois seulement, quelques minutes)…"); run("npm", ["ci", "--no-audit", "--no-fund"]); }
const newest = (p) => { const s = statSync(p); return s.isDirectory() ? Math.max(0, ...readdirSync(p).map((f) => newest(join(p, f)))) : s.mtimeMs; };
const built = existsSync("dist/index.html") ? statSync("dist/index.html").mtimeMs : 0;
if (Math.max(newest("src"), newest("shared"), newest("index.html")) > built) { console.log("\nPréparation de l'app…"); run("npx", ["vite", "build", "--logLevel", "error"]); }

// 4. Start, and open the browser once it answers.
console.log(`\nDjari ${version} démarre… il s'ouvrira dans le navigateur (${URL_}).\nVos fichiers : ${WORKSPACE}\nPour l'arrêter : Ctrl+C ou fermez cette fenêtre.\n`);
const server = spawn("npx", ["tsx", "server/index.ts"], {
  stdio: ["ignore", "ignore", "inherit"], shell: win,
  env: { ...settings, ...process.env, DJARI_PORT: String(PORT), DJARI_STATIC: "dist", DJARI_LOCAL: "1", DJARI_WORKSPACE: WORKSPACE, NODE_NO_WARNINGS: "1" },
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
