// Running Djari online (a hosted test copy), set by the environment in server/index.ts:
//   DJARI_PASSWORD  one shared password: every page and API call needs the sign-in cookie
//   DJARI_STATIC    the built app (dist/), served by this server instead of Vite
// Nothing here runs on a local install where neither is set.
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import type { FastifyInstance } from "fastify";

const COOKIE = "djari_session";
const DAYS = 30;

const page = (failed: boolean) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Djari · connexion</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6f8;font:16px/1.5 system-ui,"Segoe UI",sans-serif;color:#102030}
form{background:#fff;border:1px solid #dfe5ea;border-radius:12px;padding:32px;width:min(360px,90vw);display:grid;gap:14px}
h1{margin:0;font-size:1.4rem}p{margin:0;color:#586776;font-size:.92rem}
input{font:inherit;padding:10px 12px;border:1px solid #c9d2da;border-radius:8px}
input:focus{outline:2px solid #0e6170;outline-offset:1px}
button{font:inherit;font-weight:600;padding:10px;border:0;border-radius:8px;background:#0e6170;color:#fff;cursor:pointer}
.err{color:#b42318}</style></head><body>
<form method="post" action="/login"><h1>Djari</h1><p>Version de test. Saisissez le mot de passe reçu.</p>
<input type="password" name="password" aria-label="Mot de passe" placeholder="Mot de passe" autofocus required>
${failed ? '<p class="err">Mot de passe incorrect.</p>' : ""}<button type="submit">Entrer</button></form></body></html>`;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff",
  ".ttf": "font/ttf", ".wasm": "application/wasm", ".json": "application/json", ".map": "application/json",
};

/** Ask for one shared password before anything else answers. */
export function requirePassword(app: FastifyInstance, password: string) {
  // Derived from the password: a restart keeps people signed in; changing the password signs everyone out.
  const secret = createHmac("sha256", "djari-session").update(password).digest();
  const sign = (exp: number) => `${exp}.${createHmac("sha256", secret).update(String(exp)).digest("hex")}`;
  const valid = (v: string | undefined) => {
    if (!v) return false;
    const [exp] = v.split(".");
    const want = Buffer.from(sign(Number(exp))), got = Buffer.from(v);
    return Number(exp) > Date.now() && want.length === got.length && timingSafeEqual(want, got);
  };
  const cookieOf = (h: string | undefined) => /(?:^|;\s*)djari_session=([^;]+)/.exec(h ?? "")?.[1];
  const same = (a: string, b: string) => { const x = createHmac("sha256", secret).update(a).digest(), y = createHmac("sha256", secret).update(b).digest(); return timingSafeEqual(x, y); };

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
  app.get("/login", async (_req, reply) => reply.type("text/html; charset=utf-8").send(page(false)));
  app.post<{ Body: { password?: string } }>("/login", async (req, reply) => {
    if (!same(String(req.body?.password ?? ""), password)) return reply.code(401).type("text/html; charset=utf-8").send(page(true));
    const exp = Date.now() + DAYS * 86400_000;
    reply.header("set-cookie", `${COOKIE}=${sign(exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${DAYS * 86400}`);
    return reply.redirect("/", 303);
  });
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0];
    if (path === "/login" || valid(cookieOf(req.headers.cookie))) return;
    if (path.startsWith("/api/")) return reply.code(401).send({ error: "Sign in again: open the page and enter the password." });
    return reply.redirect("/login", 303);
  });
}

/** Serve the built app; any other path gets index.html (the app reads its own URL). */
export function serveApp(app: FastifyInstance, dir: string) {
  const root = normalize(dir);
  const index = join(root, "index.html");
  if (!existsSync(index)) throw new Error(`DJARI_STATIC: no index.html in ${dir} (run npm run build).`);
  app.setNotFoundHandler(async (req, reply) => {
    const path = decodeURIComponent(req.url.split("?")[0]);
    if (req.method !== "GET" || path.startsWith("/api/")) return reply.code(404).send({ error: "Not found." });
    const file = normalize(join(root, path));
    if (file.startsWith(root + sep) && existsSync(file) && statSync(file).isFile()) {
      const long = path.startsWith("/assets/"); // hashed names: safe to keep
      return reply.type(MIME[extname(file)] ?? "application/octet-stream").header("cache-control", long ? "public, max-age=31536000, immutable" : "no-cache").send(readFileSync(file));
    }
    return reply.type("text/html; charset=utf-8").header("cache-control", "no-cache").send(readFileSync(index));
  });
}
