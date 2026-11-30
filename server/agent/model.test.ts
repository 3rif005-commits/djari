// @vitest-environment node
// The model client: which provider and model, against a local stand-in of the API.
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { modelFromEnv, pickNemotron } from "./model";

let server: Server, base = "", seen: { url: string; auth: string; body: Record<string, unknown> }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen.push({ url: req.url!, auth: String(req.headers.authorization), body: b ? JSON.parse(b) : {} });
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer good") { res.statusCode = 401; res.end("{}"); return; }
      if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "meta-llama/Llama-3.3-70B-Instruct" }, { id: "nvidia/Nemotron-3-Nano-30B" }, { id: "nvidia/Nemotron-3-Super-120B" }, { id: "nvidia/nemotron-embed-1b" }] }));
      else res.end(JSON.stringify({ choices: [{ message: { content: "hi" } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
afterAll(() => server.close());
const KEYS = ["NEBIUS_API_KEY", "NVIDIA_API_KEY", "DJARI_MODEL", "DJARI_MODEL_URL"];
afterEach(() => { for (const k of KEYS) delete process.env[k]; seen = []; });

describe("the model the agent uses", () => {
  it("prefers a Nemotron chat model, super first, then bigger", () => {
    expect(pickNemotron(["nvidia/Nemotron-3-Nano-30B", "nvidia/Nemotron-3-Super-120B", "nvidia/Nemotron-3-Ultra-550B", "nvidia/nemotron-embed"])).toBe("nvidia/Nemotron-3-Super-120B");
    expect(pickNemotron(["meta-llama/Llama-3.3-70B"])).toBeNull();
  });
  it("no key: no model", () => expect(modelFromEnv()).toBeNull());
  it("Nebius key: asks which models the key has, once, then uses the Nemotron one", async () => {
    Object.assign(process.env, { NEBIUS_API_KEY: "good", DJARI_MODEL_URL: base });
    const m = modelFromEnv()!;
    expect(m.name).toContain("Nebius");
    expect((await m.complete([{ role: "user", content: "x" }], [])).content).toBe("hi");
    await m.complete([{ role: "user", content: "y" }], []);
    expect(m.name).toBe("nvidia/Nemotron-3-Super-120B");
    expect(seen.map((s) => s.url)).toEqual(["/v1/models", "/v1/chat/completions", "/v1/chat/completions"]);
    expect(seen[1].body).toMatchObject({ model: "nvidia/Nemotron-3-Super-120B", temperature: 0 });
  });
  it("DJARI_MODEL names it; a refused key says which key to check", async () => {
    Object.assign(process.env, { NEBIUS_API_KEY: "bad", DJARI_MODEL_URL: base, DJARI_MODEL: "x/y" });
    const m = modelFromEnv()!;
    expect(m.name).toBe("x/y");
    await expect(m.complete([], [])).rejects.toThrow("Nebius refused the key: check NEBIUS_API_KEY.");
  });
});
