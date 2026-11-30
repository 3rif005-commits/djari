// The CISC sandbox's worker thread (see sandbox.ts). It runs one function's code
// in QuickJS (a separate JavaScript engine, WebAssembly: no files, no network, no
// modules, no host process). Its only way out is `__host`, which asks the main
// thread to do a lib call (where the database and the SQL guard live) and waits
// for the answer. The main thread terminates this worker when time runs out.
import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSAsyncWASMModuleFromVariant, newVariant, RELEASE_ASYNC } from "quickjs-emscripten";

// The engine is loaded as soon as the worker starts, before there is code to run:
// sandbox.ts keeps one such worker ready, so a run doesn't wait for it. Each worker
// runs one function, once, and is then terminated.
// The WebAssembly is compiled once, in the main thread, and handed over: here it is
// only instantiated (a fresh memory, a fresh engine).
const ready = newQuickJSAsyncWASMModuleFromVariant(newVariant(RELEASE_ASYNC, { wasmModule: workerData.wasm }));
const pending = new Map();
let nextId = 1;

const askMain = (name, args) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  parentPort.postMessage({ type: "host", id, name, args });
});

parentPort.on("message", (m) => {
  if (m.type === "run") { void run(m); return; }
  const p = pending.get(m.id);
  if (p) { pending.delete(m.id); p(m.reply); }
});

async function run({ code, call, memoryBytes, deadline }) {
  try {
    const mod = await ready;
    const vm = mod.newContext();
    vm.runtime.setMemoryLimit(memoryBytes);
    vm.runtime.setMaxStackSize(1024 * 1024);
    vm.runtime.setInterruptHandler(() => Date.now() > deadline);
    const fn = vm.newAsyncifiedFunction("__host", async (nameH, argsH) => {
      const reply = await askMain(vm.getString(nameH), vm.getString(argsH));
      return vm.newString(reply);
    });
    vm.setProp(vm.global, "__host", fn);
    fn.dispose();
    const r = await vm.evalCodeAsync(`${code}\n${call}`, "function.js");
    if (r.error) {
      const err = vm.dump(r.error);
      r.error.dispose();
      parentPort.postMessage({ type: "error", error: typeof err === "string" ? err : `${err?.name ?? "Error"}: ${err?.message ?? ""}` });
    } else {
      const out = vm.getString(r.value);
      r.value.dispose();
      parentPort.postMessage({ type: "done", out });
    }
    vm.dispose();
  } catch (e) {
    parentPort.postMessage({ type: "error", error: `Error: ${e?.message ?? e}` });
  }
}
