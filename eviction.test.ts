/** Offline tests for deterministic tool-output eviction (no model, no network). */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { COMPACTION_TYPE } from "./selective_compaction.ts";
import {
  EVICTION_TYPE,
  MIN_CHARS,
  WORKING_SET,
  evictNow,
  evictionDrafts,
  evictionTiers,
  planEviction,
  receiptText,
  registerEviction,
  stubText,
} from "./eviction.ts";

const DIR = mkdtempSync(join(tmpdir(), "mykyagent-evict-"));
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
function assistant(content: any[], stopReason = "stop"): any {
  return { role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture", usage, stopReason, timestamp: ++seq };
}

/** A log with real newlines, one error line in the middle. */
function log(size: number, marker: string): string {
  const lines: string[] = [];
  for (let i = 0; i < size; i++) lines.push(`${marker} line ${i} keepalive detail`);
  lines.splice(Math.floor(size / 2), 0, `ERROR ${marker} quota exceeded on /var/lib/app`);
  return lines.join("\n");
}

/** n (assistant tool call + tool result) rounds, oldest first. */
function session(rounds: number, size = 60) {
  const manager = SessionManager.inMemory(DIR);
  manager.appendMessage({ role: "user", content: "Do not change public APIs.", timestamp: ++seq });
  const ids: string[] = [];
  for (let i = 0; i < rounds; i++) {
    const callId = `call-${i}-${seq}`;
    manager.appendMessage(assistant([{ type: "toolCall", id: callId, name: "bash", arguments: { command: `make test-${i}` } }], "toolUse"));
    const id = manager.appendMessage({
      role: "toolResult",
      toolCallId: callId,
      toolName: "bash",
      content: [{ type: "text", text: log(size, `round${i}`) }],
      isError: false,
      timestamp: ++seq,
    } as any);
    ids.push(id);
  }
  manager.appendMessage(assistant([{ type: "text", text: "Done reviewing the build output." }]));
  return { manager, ids };
}

function rows(manager: SessionManager) {
  return manager.buildSessionProjection().entries.filter((e: any) => e.messages.length > 0);
}

function apply(manager: SessionManager, drafts: any[]) {
  for (const draft of drafts) {
    if (draft.type === "context_edit") manager.appendContextEdit(draft.targetId, draft.replacement);
    else if (draft.type === "custom") manager.appendCustomEntry(draft.customType, draft.data);
  }
}

const projectionText = (manager: SessionManager) => JSON.stringify(manager.buildSessionProjection().messages);

/** Small fixture: 12 rounds, ~4.4k chars total; 9k tokens usage on a 32k window. */
function overBudget(rounds = 12) {
  const s = session(rounds);
  // 50% of a 32k window: 3.2k tokens over the 40% budget.
  const usage = { tokens: 16000, contextWindow: 32000, percent: 50 };
  return { ...s, usage, opts: { target: 0.4, workingSet: 3, minChars: MIN_CHARS } };
}

try {
  await test("stubText keeps head, error line and tail, and names the entry", () => {
    const text = stubText("e1", "bash", log(80, "build"));
    assert.match(text, /stubbed/);
    assert.match(text, /read id=e1/);
    assert.match(text, /build line 0/);
    assert.match(text, /ERROR build quota exceeded/);
    assert.match(text, /line 79 keepalive detail/);
    assert.ok(text.length < log(80, "build").length / 4, "stub must be much smaller than the log");
  });

  await test("receiptText is a single line with the address", () => {
    const text = receiptText("e2", "bash", log(10, "x"));
    assert.equal(text.split("\n").length, 1);
    assert.match(text, /read id=e2/);
    assert.match(text, /paged out/);
  });

  await test("under budget: no edits and a reason, no projection change", () => {
    const { manager, ids, opts } = overBudget();
    const before = projectionText(manager);
    const outcome = evictNow(manager, { tokens: 5000, contextWindow: 32000, percent: 15 }, opts);
    assert.equal(outcome.edits.length, 0);
    assert.equal(outcome.reason, "under budget");
    assert.equal(projectionText(manager), before);
    assert.equal(evictionTiers(manager.getBranch()).size, 0);
    assert.ok(ids.length > 0);
  });

  await test("unknown usage or window: refuses to guess", () => {
    const { manager, opts } = overBudget();
    assert.equal(evictNow(manager, undefined, opts).edits.length, 0);
    assert.equal(evictNow(manager, { tokens: null, contextWindow: 32000 }, opts).reason, "context usage unknown");
    assert.equal(evictNow(manager, { tokens: 9000, contextWindow: 0 }, opts).reason, "context window unknown");
  });

  await test("over budget: oldest tool results stubbed, working set and prose untouched", () => {
    const { manager, ids, usage, opts } = overBudget();
    const outcome = evictNow(manager, usage, opts);
    assert.ok(outcome.edits.length > 0, "expected evictions");
    const touched = new Set(outcome.edits.map((e) => e.id));
    // Never the last WORKING_SET tool results.
    for (const id of ids.slice(-opts.workingSet!)) assert.ok(!touched.has(id), `${id} is working set`);
    // Oldest first.
    assert.ok(touched.has(ids[0]));
    // Only tool results: no assistant, no user entry.
    for (const edit of outcome.edits) {
      const entry: any = manager.getEntry(edit.id);
      assert.equal(entry.type, "message");
      assert.equal(entry.message.role, "toolResult");
    }
    const userEntries = manager.getBranch().filter((e: any) => e.type === "message" && e.message.role === "user");
    for (const entry of userEntries) assert.ok(!touched.has(entry.id));
    for (const edit of outcome.edits) assert.equal(edit.tier, 1);
    assert.ok(outcome.savedChars > 0);
    assert.ok(outcome.tokensAfter! < outcome.tokensBefore!);
  });

  await test("edits apply at a turn boundary and the original entry keeps its bytes", () => {
    const { manager, ids, usage, opts } = overBudget();
    const original = JSON.stringify(manager.getEntry(ids[0]));
    const outcome = evictNow(manager, usage, opts);
    apply(manager, evictionDrafts(outcome));
    const projected = projectionText(manager);
    assert.match(projected, /read id=/);
    assert.equal(JSON.stringify(manager.getEntry(ids[0])), original, "originals must stay in the session");
    assert.equal(evictionTiers(manager.getBranch()).size, outcome.edits.length);
  });

  await test("second pass pages a stub down to a one-line receipt", () => {
    // Usage far above budget: tier-1 stubs alone cannot get there.
    const { manager, ids, opts } = overBudget();
    const usage = { tokens: 30000, contextWindow: 32000, percent: 94 };
    apply(manager, evictionDrafts(evictNow(manager, usage, opts)));
    const firstStub = JSON.stringify(manager.buildSessionProjection().messages).length;
    const second = evictNow(manager, usage, opts);
    assert.ok(second.edits.length > 0, "second pass should still be over budget");
    for (const edit of second.edits) assert.equal(edit.tier, 2);
    apply(manager, evictionDrafts(second));
    assert.ok(JSON.stringify(manager.buildSessionProjection().messages).length < firstStub);
    const tiers = evictionTiers(manager.getBranch());
    assert.equal(tiers.get(ids[0]), 2);
  });

  await test("third pass is a no-op: nothing below tier 2", () => {
    const { manager, opts } = overBudget();
    const usage = { tokens: 30000, contextWindow: 32000, percent: 94 };
    apply(manager, evictionDrafts(evictNow(manager, usage, opts)));
    const second = evictNow(manager, usage, opts);
    assert.ok(second.edits.length > 0 && second.edits.every((e) => e.tier === 2));
    apply(manager, evictionDrafts(second));
    const third = evictNow(manager, usage, opts);
    assert.equal(third.edits.length, 0, "tier-2 entries must never be rewritten again");
    assert.equal(third.reason, "nothing evictable");
  });

  await test("stops once the budget is met instead of evicting everything", () => {
    const { manager, ids, usage, opts } = overBudget(20);
    const outcome = evictNow(manager, usage, opts);
    assert.ok(outcome.edits.length > 0);
    assert.ok(outcome.edits.length < ids.length - opts.workingSet!, "must not evict every candidate");
    // Slack of one block on either side of the measured requirement.
    const need = 6400;
    assert.ok(outcome.savedChars >= need, `saved ${outcome.savedChars} should reach ${need}`);
    assert.ok(outcome.savedChars <= need + 3000, `saved ${outcome.savedChars} should not overshoot ${need}`);
  });

  await test("fresh stubs are preferred over demoting an existing stub", () => {
    const { manager, ids, opts } = overBudget(20);
    const first = evictNow(manager, { tokens: 13500, contextWindow: 32000 }, { ...opts, maxBlocks: 1 });
    assert.equal(first.edits.length, 1, "one block budget");
    assert.equal(first.edits[0].tier, 1);
    apply(manager, evictionDrafts(first));
    const second = evictNow(manager, { tokens: 20000, contextWindow: 32000 }, { ...opts, maxBlocks: 3 });
    assert.equal(second.edits.length, 3);
    for (const edit of second.edits) assert.equal(edit.tier, 1, "new logs get stubbed before old stubs shrink");
    assert.ok(!second.edits.some((e) => e.id === first.edits[0].id), "the existing stub keeps its tier");
    assert.ok(ids.length > 0);
  });

  await test("selective-compaction summaries are never evicted", () => {
    const { manager, ids, usage, opts } = overBudget();
    manager.appendCustomEntry(COMPACTION_TYPE, { version: 2, id: "compact:x", ranges: [{ ids: [ids[0]], summary: "earlier work" }] });
    const outcome = evictNow(manager, usage, opts);
    assert.ok(!outcome.edits.some((e) => e.id === ids[0]), "archived entry must be off limits");
    assert.ok(outcome.edits.length > 0);
  });

  await test("small results are left alone", () => {
    const s = session(4, 8); // ~57 chars per result, below MIN_CHARS
    const outcome = evictNow(s.manager, { tokens: 12000, contextWindow: 16000 }, { target: 0.4, workingSet: 1, minChars: MIN_CHARS });
    assert.equal(outcome.edits.length, 0);
  });

  await test("planEviction is pure: same input, same plan, no mutation", () => {
    const { manager, usage, opts } = overBudget();
    const branch = manager.getBranch();
    const snapshot = JSON.stringify(branch);
    const active = rows(manager);
    const a = planEviction(active, branch, 5000, opts);
    const b = planEviction(active, branch, 5000, opts);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(branch), snapshot);
  });

  await test("turn_end handler is gated by the context_evict toggle", () => {
    const toggles = join(DIR, "toggles.json");
    const { manager, usage, opts } = overBudget();
    const hooks: Record<string, any> = {};
    const ctx: any = { sessionManager: manager, getContextUsage: () => usage, ui: { notify: () => {} } };
    registerEviction({ on: (name: string, fn: any) => (hooks[name] = fn) });
    assert.equal(typeof hooks.turn_end, "function");

    process.env.MYKYAGENT_TOGGLES_FILE = toggles;
    try {
      writeFileSync(toggles, JSON.stringify({ features: { context_evict: false } }));
      assert.equal(hooks.turn_end({ entries: [], outcome: "completed" }, ctx), undefined);

      writeFileSync(toggles, JSON.stringify({ features: { context_evict: true } }));
      const out = hooks.turn_end({ entries: [], outcome: "completed" }, ctx);
      assert.ok(out?.entries?.length, "expected drafts when enabled");
      assert.ok(out.entries.every((d: any) => ["context_edit", "custom"].includes(d.type)));
      apply(manager, out.entries);
      assert.match(projectionText(manager), /read id=/);
      assert.ok(opts.workingSet! > 0);
    } finally {
      delete process.env.MYKYAGENT_TOGGLES_FILE;
    }
  });

  await test("chat-only turns do not rewrite history", () => {
    const toggles = join(DIR, "toggles3.json");
    writeFileSync(toggles, JSON.stringify({ features: { context_evict: true } }));
    process.env.MYKYAGENT_TOGGLES_FILE = toggles;
    try {
      const { manager, usage } = overBudget();
      const hooks: Record<string, any> = {};
      registerEviction({ on: (name: string, fn: any) => (hooks[name] = fn) });
      const ctx: any = { sessionManager: manager, getContextUsage: () => usage, ui: { notify: () => {} } };
      assert.equal(hooks.turn_end({ entries: [], outcome: "completed", toolResults: [] }, ctx), undefined);
      // A working turn still evicts.
      const out = hooks.turn_end({ entries: [], outcome: "completed", toolResults: [{ toolCallId: "x" }] }, ctx);
      assert.ok(out?.entries?.length);
    } finally {
      delete process.env.MYKYAGENT_TOGGLES_FILE;
    }
  });

  await test("chains onto drafts already proposed by other turn_end handlers", () => {
    const toggles = join(DIR, "toggles2.json");
    writeFileSync(toggles, JSON.stringify({ features: { context_evict: true } }));
    process.env.MYKYAGENT_TOGGLES_FILE = toggles;
    try {
      const { manager, usage } = overBudget();
      const hooks: Record<string, any> = {};
      registerEviction({ on: (name: string, fn: any) => (hooks[name] = fn) });
      const ctx: any = { sessionManager: manager, getContextUsage: () => usage, ui: { notify: () => {} } };
      const existing = { type: "custom_message", customType: "other", content: "keep me", display: false };
      const out = hooks.turn_end({ entries: [existing], outcome: "completed" }, ctx);
      assert.equal(out.entries[0], existing, "prior drafts must be preserved and stay first");
    } finally {
      delete process.env.MYKYAGENT_TOGGLES_FILE;
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
} catch (e) {
  console.error(e);
  process.exit(1);
}
