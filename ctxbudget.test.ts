/** Offline tests for the self-calibrating context budget (no server, no model). */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  budgetFor,
  effectiveWindow,
  probeContextWindow,
  recutPreparation,
  registerContextBudget,
  resetBudget,
  looksLocal,
  serverRoot,
  setLiveBudget,
  syncModelsFile,
} from "./ctxbudget.ts";

const DIR = mkdtempSync(join(tmpdir(), "mykyagent-budget-"));
let passed = 0;
let failed = 0;
let seq = 0;
async function test(name: string, fn: () => any) {
  try {
    await fn();
    passed++;
    console.log(` PASS  ${name}`);
  } catch (e) {
    failed++;
    console.error(` FAIL  ${name}: ${e instanceof Error ? e.stack : e}`);
  }
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function assistant(text: string): any {
  return { role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason: "stop", timestamp: ++seq };
}

/** A session of `turns` user+assistant pairs, ~`chars` per message. */
function session(turns: number, chars = 2000) {
  const manager = SessionManager.inMemory(DIR);
  for (let i = 0; i < turns; i++) {
    manager.appendMessage({ role: "user", content: `task ${i}`, timestamp: ++seq });
    manager.appendMessage(assistant(`round ${i} ` + "x".repeat(chars)));
  }
  return manager;
}

try {
  await test("budget table: 8K / 32K / 128K / 1M", () => {
    const eight = budgetFor(8000)!;
    assert.equal(eight.reserve, 4000);
    assert.equal(eight.trigger, 4000);
    assert.equal(eight.keepRecent, 2048);

    const thirtyTwo = budgetFor(32000)!;
    assert.equal(thirtyTwo.reserve, 8000);
    assert.equal(thirtyTwo.trigger, 24000);
    assert.equal(thirtyTwo.keepRecent, 8000);

    for (const window of [128000, 1000000]) {
      const b = budgetFor(window)!;
      assert.equal(b.reserve, 16384);
      assert.equal(b.trigger, window - 16384);
      assert.equal(b.keepRecent, 20000);
    }
  });

  await test("keepRecent is always smaller than the trigger (anti-thrash invariant)", () => {
    for (const window of [2000, 4000, 8000, 16000, 32000, 65536, 128000, 200000, 1000000]) {
      const b = budgetFor(window)!;
      assert.ok(b.keepRecent < b.trigger, `${window}: keepRecent ${b.keepRecent} must be < trigger ${b.trigger}`);
      assert.ok(b.reserve < window, `${window}: reserve must fit`);
      assert.ok(b.keepRecent > 0);
    }
  });

  await test("absurd windows are refused instead of guessed", () => {
    for (const bad of [0, -1, NaN, Infinity, undefined as any]) assert.equal(budgetFor(bad), null);
  });

  await test("only local endpoints are probed", () => {
    for (const url of [
      "http://127.0.0.1:9931/v1",
      "http://localhost:8080/v1",
      "http://192.168.0.147:8080/v1",
      "http://10.1.2.3/v1",
      "http://172.20.0.5/v1",
      "http://box.local/v1",
    ]) assert.equal(looksLocal(url), true, url);
    for (const url of ["https://api.openai.com/v1", "https://api.anthropic.com/v1", "", undefined as any]) {
      assert.equal(looksLocal(url), false, String(url));
    }
  });

  await test("serverRoot strips /v1 and trailing slashes", () => {
    assert.equal(serverRoot("http://127.0.0.1:9931/v1"), "http://127.0.0.1:9931");
    assert.equal(serverRoot("http://127.0.0.1:9931/v1/"), "http://127.0.0.1:9931");
    assert.equal(serverRoot("http://host:8080"), "http://host:8080");
  });

  await test("probe: llama.cpp /props wins", async () => {
    const calls: string[] = [];
    const fakeFetch: any = async (url: string) => {
      calls.push(url);
      if (url.endsWith("/props")) {
        return { ok: true, json: async () => ({ default_generation_settings: { params: {}, n_ctx: 32000 }, total_slots: 1 }) };
      }
      throw new Error("should not fall through");
    };
    assert.equal(await probeContextWindow("http://127.0.0.1:9931/v1", fakeFetch), 32000);
    assert.deepEqual(calls, ["http://127.0.0.1:9931/props"]);
  });

  await test("probe: falls back to /v1/models meta.n_ctx", async () => {
    const fakeFetch: any = async (url: string) => {
      if (url.endsWith("/props")) return { ok: false, json: async () => ({}) };
      if (url.endsWith("/v1/models")) return { ok: true, json: async () => ({ data: [{ id: "hidden", meta: { n_ctx: 32000, n_ctx_train: 1048576 } }] }) };
      throw new Error(`unexpected ${url}`);
    };
    assert.equal(await probeContextWindow("http://127.0.0.1:9931/v1", fakeFetch), 32000);
  });

  await test("probe: vLLM max_model_len is accepted", async () => {
    const fakeFetch: any = async (url: string) => {
      if (url.endsWith("/props")) return { ok: false, json: async () => ({}) };
      return { ok: true, json: async () => ({ data: [{ id: "m", max_model_len: 131072 }] }) };
    };
    assert.equal(await probeContextWindow("http://h:8000/v1", fakeFetch), 131072);
  });

  await test("probe: cloud endpoint that answers nothing returns null, no throw", async () => {
    const fakeFetch: any = async () => {
      throw new Error("ECONNREFUSED");
    };
    assert.equal(await probeContextWindow("https://api.openai.com/v1", fakeFetch), null);
    assert.equal(await probeContextWindow(undefined, fakeFetch), null);
    assert.equal(await probeContextWindow("http://127.0.0.1:9/v1", fakeFetch, 50), null);
    // A dead server must not cost two timeouts.
    const slowFetch: any = (_url: string, init: any) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const started = Date.now();
    assert.equal(await probeContextWindow("http://127.0.0.1:9/v1", slowFetch, 120), null);
    assert.ok(Date.now() - started < 400, `probe took ${Date.now() - started}ms; the deadline must bound both attempts`);
  });

  await test("probe: missing baseUrl means the declaration stands", async () => {
    resetBudget();
    assert.equal(await probeContextWindow(""), null);
  });

  await test("models.json sync rewrites only the loaded model, with a backup", () => {
    const file = join(DIR, "models.json");
    writeFileSync(file, JSON.stringify({
      providers: {
        "llama-local": { baseUrl: "http://127.0.0.1:9931/v1", models: [{ id: "qwen" }, { id: "default", contextWindow: 128000 }, { id: "other", contextWindow: 262144 }] },
      },
    }));
    const first = syncModelsFile(file, "llama-local", "default", 32000);
    assert.equal(first.changed, true);
    assert.equal(first.declared, 128000);
    assert.equal(first.probed, 32000);
    const saved = JSON.parse(readFileSync(file, "utf-8"));
    assert.equal(saved.providers["llama-local"].models[1].contextWindow, 32000);
    assert.equal(saved.providers["llama-local"].models[2].contextWindow, 262144, "other models untouched");
    assert.equal(saved.providers["llama-local"].models[0].contextWindow, undefined);
    assert.ok(readFileSync(`${file}.bak`, "utf-8").includes("128000"), "backup keeps the original");

    const again = syncModelsFile(file, "llama-local", "default", 32000);
    assert.equal(again.changed, false, "idempotent");

    assert.equal(syncModelsFile(file, "llama-local", "missing", 32000).changed, false);
    assert.equal(syncModelsFile(file, "llama-local", "default", 99).changed, false, "implausible window refused");
    assert.equal(syncModelsFile(join(DIR, "nope.json"), "llama-local", "default", 32000).changed, false);
  });

  await test("recut keeps fewer recent tokens than Pi's default of 20000", () => {
    const manager = session(40, 4000); // ~160K chars total
    const branch = manager.getBranch();
    const prepared = {
      firstKeptEntryId: branch[0].id,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 40000,
    };
    const ok = recutPreparation(prepared, branch, budgetFor(32000)!);
    assert.equal(ok, true);
    assert.notEqual(prepared.firstKeptEntryId, branch[0].id);
    const index = branch.findIndex((e: any) => e.id === prepared.firstKeptEntryId);
    assert.ok(index > 0 && index < branch.length, "cut lands inside the branch");
    assert.ok(prepared.messagesToSummarize.length > 0);
    const keptChars = branch.slice(index).reduce((n: number, e: any) => n + JSON.stringify(e.message?.content ?? "").length, 0);
    const keptTokens = keptChars / 4;
    // Keeps about keepRecent (8000) and must stay well under the old 20k default.
    assert.ok(keptTokens < 20000, `kept ${Math.round(keptTokens)} tokens should be < 20000`);
    assert.ok(keptTokens <= 8000 * 1.5, `kept ${Math.round(keptTokens)} tokens should approximate keepRecent`);
  });

  await test("recut never summarizes less than Pi had prepared", () => {
    const manager = session(20, 4000);
    const branch = manager.getBranch();
    const prepared = {
      firstKeptEntryId: branch[branch.length - 2].id,
      messagesToSummarize: new Array(200).fill({ role: "user", content: "x" }),
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 1000,
    };
    assert.equal(recutPreparation(prepared, branch, budgetFor(32000)!), false);
    assert.ok(prepared.messagesToSummarize.length === 200, "preparation untouched on refusal");
  });

  await test("stale-small window: the fallback cut still compacts instead of no-op", () => {
    // Server grew to 64K but Pi still believes 32K, so it fires at 15.6K while
    // our keepRecent for 64K is 16K: the plain cut cannot fit, the fallback must.
    const manager = session(20, 2800);
    const branch = manager.getBranch();
    const current = branch.reduce((n: number, e: any) => n + JSON.stringify(e.message?.content ?? "").length, 0) / 4;
    const prepared: any = { firstKeptEntryId: branch[0].id, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: Math.round(current) };
    assert.ok(budgetFor(64000)!.keepRecent > current, "precondition: the plain keepRecent does not fit");
    assert.equal(recutPreparation(prepared, branch, budgetFor(64000)!), true, "fallback must produce a usable cut");
    assert.notEqual(prepared.firstKeptEntryId, branch[0].id);
    assert.ok(prepared.messagesToSummarize.length > 0);
  });

  await test("recut is a no-op on a tiny session", () => {
    const manager = session(2, 100);
    const branch = manager.getBranch();
    const prepared = { firstKeptEntryId: branch[0].id, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 100 };
    assert.equal(recutPreparation(prepared, branch, budgetFor(32000)!), false);
  });

  await test("calibration probes the server and adopts its window", async () => {
    resetBudget();
    const hooks: Record<string, any> = {};
    const notes: string[] = [];
    const file = join(DIR, "models2.json");
    writeFileSync(file, JSON.stringify({ providers: { local: { models: [{ id: "m", contextWindow: 128000 }] } } }));
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      if (String(url).endsWith("/props")) return { ok: true, json: async () => ({ default_generation_settings: { n_ctx: 32000 } }) };
      throw new Error("no");
    }) as any;
    try {
      const controller = registerContextBudget({ on: (name: string, fn: any) => (hooks[name] = fn) }, { modelsFile: file, notify: true });
      const ctx: any = {
        model: { provider: "local", id: "m", contextWindow: 128000, baseUrl: "http://127.0.0.1:9/v1" },
        ui: { notify: (m: string) => notes.push(m) },
      };
      await controller.calibrate(ctx);
      assert.equal(effectiveWindow(128000), 32000, "probed window wins");
      assert.equal(JSON.parse(readFileSync(file, "utf-8")).providers.local.models[0].contextWindow, 32000);
      assert.match(notes[0] || "", /server reports 32000/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await test("calibration adopts the probed window for the session via setModel", async () => {
    resetBudget();
    const hooks: Record<string, any> = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ default_generation_settings: { n_ctx: 65536 } }) })) as any;
    try {
      const controller = registerContextBudget({ on: (n: string, f: any) => (hooks[n] = f) }, { modelsFile: null, notify: true });
      const calls: any[] = [];
      const ctx: any = {
        model: { provider: "local", id: "m", contextWindow: 32000, baseUrl: "http://127.0.0.1:9931/v1" },
        ui: { notify: () => {} },
        setModel: async (m: any) => { calls.push(m); return true; },
      };
      await controller.calibrate(ctx);
      assert.equal(calls.length, 1, "setModel called once");
      assert.equal(calls[0].contextWindow, 65536);
      assert.equal(calls[0].id, "m", "model identity preserved");
      assert.equal(effectiveWindow(32000), 65536);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await test("calibration leaves cloud models alone", async () => {
    resetBudget();
    const hooks: Record<string, any> = {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("blocked");
    }) as any;
    try {
      const controller = registerContextBudget({ on: (name: string, fn: any) => (hooks[name] = fn) }, { modelsFile: null, notify: true });
      const notes: string[] = [];
      await controller.calibrate({ model: { provider: "openai", id: "m", contextWindow: 200000 }, ui: { notify: (m: string) => notes.push(m) } });
      assert.equal(effectiveWindow(200000), 200000);
      assert.equal(notes.length, 0);
      assert.equal(budgetFor(200000)!.keepRecent, 20000);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await test("compaction hook mutates the preparation and never cancels", async () => {
    resetBudget();
    setLiveBudget(budgetFor(32000)!);
    const hooks: Record<string, any> = {};
    registerContextBudget({ on: (name: string, fn: any) => (hooks[name] = fn) }, { modelsFile: null, probe: false });
    const manager = session(30, 4000);
    const branch = manager.getBranch();
    const preparation: any = { firstKeptEntryId: branch[0].id, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 30000 };
    const result = await hooks.session_before_compact({ preparation, branchEntries: branch, reason: "threshold" }, { model: { contextWindow: 32000 } });
    assert.equal(result, undefined, "hook must not cancel or supply its own summary");
    assert.notEqual(preparation.firstKeptEntryId, branch[0].id);
    resetBudget();
  });

  await test("eviction uses the probed window over the declared one", async () => {
    resetBudget();
    const { evictNow } = await import("./eviction.ts");
    const manager = SessionManager.inMemory(DIR);
    manager.appendMessage({ role: "user", content: "go", timestamp: ++seq });
    for (let i = 0; i < 8; i++) {
      const callId = `c${i}-${seq}`;
      manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: callId, name: "bash", arguments: {} }], api: "openai-completions", provider: "f", model: "f", usage, stopReason: "toolUse", timestamp: ++seq });
      manager.appendMessage({
        role: "toolResult", toolCallId: callId, toolName: "bash", isError: false, timestamp: ++seq,
        content: [{ type: "text", text: Array.from({ length: 60 }, (_, n) => `line ${n} detail`).join("\n") }],
      } as any);
    }
    // Declared 128K says "plenty of room"; the server's 8K says otherwise.
    const declared = { tokens: 6000, contextWindow: 128000, percent: 4.7 };
    assert.equal(evictNow(manager, declared).edits.length, 0, "declared window would not evict");
    setLiveBudget(budgetFor(8000)!, 8000);
    const { effectiveWindow: ew } = await import("./ctxbudget.ts");
    const patched = { ...declared, contextWindow: ew(declared.contextWindow) };
    assert.ok(evictNow(manager, patched).edits.length > 0, "probed window evicts");
    resetBudget();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
