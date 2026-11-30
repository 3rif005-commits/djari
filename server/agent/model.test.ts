// @vitest-environment node
// The model client: the three settings, against a local stand-in of the API.
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { modelFromEnv } from "./model";

let server: Server, base = "", seen: { url: string; auth: string; body: Record<string, unknown> }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ url: req.url!, auth: String(req.headers.authorization), body: b ? JSON.parse(b) : {} });
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer good") { res.statusCode = 401; res.end("{}"); return; }
      res.end(JSON.stringify({ choices: [{ message: { content: "hi" } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(() => server.close());
const KEYS = ["DJARI_MODEL_KEY", "DJARI_MODEL", "DJARI_MODEL_URL"];
afterEach(() => { for (const k of KEYS) delete process.env[k]; seen = []; });

describe("the model the agent uses", () => {
  it("no model unless all three settings are there", () => {
    expect(modelFromEnv()).toBeNull();
    Object.assign(process.env, { DJARI_MODEL_KEY: "good", DJARI_MODEL_URL: base });
    expect(modelFromEnv()).toBeNull();
  });
  it("sends the named model to the given address, with the key", async () => {
    Object.assign(process.env, { DJARI_MODEL_KEY: "good", DJARI_MODEL_URL: base + "/", DJARI_MODEL: "Qwen/Qwen3.8-27B" });
    const m = modelFromEnv()!;
    expect(m.name).toBe("Qwen/Qwen3.8-27B");
    expect((await m.complete([{ role: "user", content: "x" }], [])).content).toBe("hi");
    expect(seen.map((s) => s.url)).toEqual(["/v1/chat/completions"]);
    expect(seen[0].auth).toBe("Bearer good");
    expect(seen[0].body).toMatchObject({ model: "Qwen/Qwen3.8-27B", temperature: 0 });
  });
  it("a refused key says which setting to check", async () => {
    Object.assign(process.env, { DJARI_MODEL_KEY: "bad", DJARI_MODEL_URL: base, DJARI_MODEL: "x/y" });
    await expect(modelFromEnv()!.complete([], [])).rejects.toThrow("refused the key: check DJARI_MODEL_KEY.");
  });
});
