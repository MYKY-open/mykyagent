/**
 * Context eviction: deterministic paging of old tool output out of the model's
 * view.
 *
 * Nothing is summarized and no model call is made. A large tool result becomes
 * a stub (head + error lines + tail) and, once it ages further, a one-line
 * receipt. The original stays in the append-only session and stays readable by
 * entry ID through `context_compact({ action: "read", id })`, so nothing is lost
 * and nothing can be misstated.
 *
 * Only tool results are touched: user messages, assistant prose and the working
 * set (the last WORKING_SET tool results) are never edited. Edits are applied in
 * one batch at a turn boundary, because rewriting a prefix invalidates prompt
 * cache — one batch per crossing, not one edit per turn.
 */
import { COMPACTION_TYPE } from "./selective_compaction.ts";
import { effectiveWindow } from "./ctxbudget.ts";
import { isFeatureEnabled } from "./toggles.ts";

export const EVICTION_TYPE = "mykyagent-context-eviction";

/** Aim: keep the projection at or under this fraction of the context window. */
export const TARGET_FRACTION = 0.4;
/** The last N tool results are the working set: never evicted. */
export const WORKING_SET = 6;
/** Below this, a stub would save nothing worth the marker. */
export const MIN_CHARS = 240;
/** Hard cap per pass, so one turn cannot rewrite a whole session. */
export const MAX_BLOCKS = 60;
const STUB_HEAD = 2;
const STUB_TAIL = 3;
const STUB_ERRORS = 6;

const ERROR_RE = /error|exception|fail|traceback|denied|not found|cannot|warning|\bFAIL\b|✗/i;

interface Options {
  target: number;
  workingSet: number;
  minChars: number;
  maxBlocks: number;
}

const DEFAULTS: Options = {
  target: TARGET_FRACTION,
  workingSet: WORKING_SET,
  minChars: MIN_CHARS,
  maxBlocks: MAX_BLOCKS,
};

type Manager = any;
interface Row {
  sourceEntry: { id: string; type: string; [k: string]: any };
  messages: any[];
}

export interface EvictionEdit {
  id: string;
  replacement: { content: { type: "text"; text: string }[] };
  tier: 1 | 2;
  beforeChars: number;
  afterChars: number;
}

export interface EvictionOutcome {
  edits: EvictionEdit[];
  savedChars: number;
  stubs: number;
  receipts: number;
  tokensBefore: number | null;
  tokensAfter: number | null;
  budgetTokens: number;
  contextWindow: number;
  considered: number;
  reason?: string;
}

/** Text of an original message, ignoring images (which keep their own bytes). */
function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: any) => (block && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function kb(chars: number): string {
  return chars < 1024 ? `${chars}B` : `${(chars / 1024).toFixed(1)}KB`;
}

function errorLines(lines: string[]): string[] {
  return lines.filter((line) => ERROR_RE.test(line)).slice(0, STUB_ERRORS);
}

/**
 * Tier 1 stub: keeps the shape of the output — a couple of leading lines, every
 * error-ish line and the tail — and names the entry so the original can be read.
 */
export function stubText(id: string, toolName: string, text: string): string {
  const lines = text.split("\n");
  const omitted = lines.length - STUB_HEAD - STUB_TAIL;
  if (lines.length <= STUB_HEAD + STUB_TAIL + 2) {
    const head = text.slice(0, 160);
    return `[${toolName || "tool"} result, ${kb(text.length)} stubbed · read id=${id}]\n${head}`;
  }
  const errs = errorLines(lines.filter((line) => line.length < 500));
  const tail = lines.slice(-STUB_TAIL);
  const kept = new Set(lines.slice(0, STUB_HEAD).concat(errs, tail));
  return [
    `[${toolName || "tool"} result stubbed · ${lines.length} lines · ${kb(text.length)} · full output: read id=${id}]`,
    "first lines:",
    ...lines.slice(0, STUB_HEAD),
    ...(errs.length ? ["error/warning lines:", ...errs] : []),
    "last lines:",
    ...tail,
    `[… ${Math.max(0, lines.filter((l) => !kept.has(l)).length)} lines omitted]`,
  ].join("\n");
}

/** Tier 2: one line. An already-stubbed block ages into an address. */
export function receiptText(id: string, toolName: string, text: string): string {
  const lines = text.split("\n").length;
  return `[${toolName || "tool"} result paged out · ${lines} lines · ${kb(text.length)} · read id=${id}]`;
}

/** Tiers already applied per entry ID, rebuilt from the append-only branch. */
export function evictionTiers(branch: any[]): Map<string, 1 | 2> {
  const tiers = new Map<string, 1 | 2>();
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== EVICTION_TYPE) continue;
    const data = entry.data;
    for (const record of Array.isArray(data?.records) ? data.records : []) {
      const id = record?.id;
      const tier = record?.tier;
      if (typeof id !== "string" || (tier !== 1 && tier !== 2)) continue;
      if ((tiers.get(id) ?? 0) < tier) tiers.set(id, tier);
    }
  }
  return tiers;
}

/** IDs already replaced by a selective-compaction summary: not ours to touch. */
function archivedIds(branch: any[]): Set<string> {
  const archived = new Set<string>();
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== COMPACTION_TYPE) continue;
    for (const range of Array.isArray(entry.data?.ranges) ? entry.data.ranges : []) {
      for (const id of Array.isArray(range?.ids) ? range.ids : []) archived.add(id);
    }
  }
  return archived;
}

function toolResultRows(active: Row[]): Row[] {
  return active.filter(
    (row) =>
      row.sourceEntry?.type === "message" &&
      row.messages.length === 1 &&
      row.messages[0]?.role === "toolResult"
  );
}

/**
 * Pure planning step: decide what to page out. No I/O, no model, no mutation.
 * Evicts oldest-first, one tier per pass, stopping as soon as the budget is met.
 *
 * `needChars` is derived by the caller from measured usage; when it is 0 nothing
 * is evicted.
 */
export function planEviction(
  active: Row[],
  branch: any[],
  needChars: number,
  options: Partial<Options> = {}
): Omit<EvictionOutcome, "tokensBefore" | "tokensAfter" | "budgetTokens" | "contextWindow"> & { edits: EvictionEdit[] } {
  const opts = { ...DEFAULTS, ...options };
  const empty = { edits: [] as EvictionEdit[], savedChars: 0, stubs: 0, receipts: 0, considered: 0 };
  if (!(needChars > 0)) return empty;

  const byId = new Map<string, any>(branch.map((entry) => [entry.id, entry]));
  const archived = archivedIds(branch);
  const tiers = evictionTiers(branch);
  const toolRows = toolResultRows(active);
  const working = new Set(toolRows.slice(-opts.workingSet).map((row) => row.sourceEntry.id));

  // Fresh stubs come first: turning a 40-line log into a stub frees ~2KB, while
  // demoting an old stub to a receipt frees ~250B. Same pass, only when exhausted.
  const fresh: Array<{ row: Row; tier: 0 }> = [];
  const aging: Array<{ row: Row; tier: 1 }> = [];
  for (const row of toolRows) {
    const id = row.sourceEntry.id;
    if (working.has(id) || archived.has(id)) continue;
    const tier = tiers.get(id) ?? 0;
    if (tier === 0) fresh.push({ row, tier: 0 });
    else if (tier === 1) aging.push({ row, tier: 1 });
  }

  const edits: EvictionEdit[] = [];
  let savedChars = 0;
  let stubs = 0;
  let receipts = 0;
  let considered = 0;

  for (const { row, tier } of [...fresh, ...aging]) {
    if (savedChars >= needChars) break;
    if (edits.length >= opts.maxBlocks) break;
    const id = row.sourceEntry.id;
    const entry = byId.get(id);
    const original = messageText(entry?.message);
    if (original.length < opts.minChars) continue;
    considered++;
    const toolName = String(row.messages[0]?.toolName ?? entry?.message?.toolName ?? "tool");
    const text = tier === 0 ? stubText(id, toolName, original) : receiptText(id, toolName, original);
    const beforeChars = messageText(row.messages[0]).length || original.length;
    if (text.length >= beforeChars) continue;
    edits.push({
      id,
      replacement: { content: [{ type: "text", text }] },
      tier: tier === 0 ? 1 : 2,
      beforeChars,
      afterChars: text.length,
    });
    savedChars += beforeChars - text.length;
    if (tier === 0) stubs++;
    else receipts++;
  }

  return { edits, savedChars, stubs, receipts, considered };
}

/** Token estimate from chars, calibrated against live usage when available. */
function charsPerToken(totalChars: number, tokens: number | null): number {
  if (!tokens || !totalChars) return 4;
  return Math.min(6, Math.max(2, totalChars / tokens));
}

/**
 * One eviction pass against a live session. Returns the edits to apply and the
 * numbers to report; nothing is written here.
 */
export function evictNow(manager: Manager, usage: any, options: Partial<Options> = {}): EvictionOutcome {
  const opts = { ...DEFAULTS, ...options };
  const contextWindow = Number(usage?.contextWindow) || 0;
  const tokensBefore = typeof usage?.tokens === "number" ? usage.tokens : null;
  const budgetTokens = contextWindow ? contextWindow * opts.target : 0;
  const base: EvictionOutcome = {
    edits: [],
    savedChars: 0,
    stubs: 0,
    receipts: 0,
    tokensBefore,
    tokensAfter: tokensBefore,
    budgetTokens,
    contextWindow,
    considered: 0,
  };
  if (!contextWindow) return { ...base, reason: "context window unknown" };
  if (tokensBefore === null) return { ...base, reason: "context usage unknown" };
  const over = tokensBefore - budgetTokens;
  if (!(over > 0)) return { ...base, reason: "under budget" };

  const active: Row[] = manager.buildSessionProjection().entries.filter((e: Row) => e.messages.length > 0);
  const branch = manager.getBranch();
  const totalChars = active.reduce((n: number, row: Row) => n + messageText(row.messages[0]).length, 0);
  const needChars = Math.ceil(over * charsPerToken(totalChars, tokensBefore));
  const plan = planEviction(active, branch, needChars, opts);
  return {
    ...base,
    ...plan,
    tokensAfter: tokensBefore - plan.savedChars / charsPerToken(totalChars, tokensBefore),
    reason: plan.edits.length ? undefined : "nothing evictable",
  };
}

function summary(outcome: EvictionOutcome): string {
  const parts: string[] = [];
  if (outcome.stubs) parts.push(`${outcome.stubs} stubbed`);
  if (outcome.receipts) parts.push(`${outcome.receipts} paged to receipts`);
  const freed = outcome.savedChars ? `${kb(outcome.savedChars)} freed` : "nothing freed";
  const tokens =
    outcome.tokensBefore !== null && outcome.tokensAfter !== null
      ? ` · ~${Math.round(outcome.tokensBefore / 1000)}k → ~${Math.round(outcome.tokensAfter / 1000)}k tok`
      : "";
  return `Context eviction: ${parts.length ? parts.join(", ") : "no edits"} · ${freed}${tokens} (budget ${Math.round(
    outcome.budgetTokens / 1000
  )}k).`;
}

/** The turn_end drafts that apply one pass, plus its bookkeeping entry. */
export function evictionDrafts(outcome: EvictionOutcome): any[] {
  if (!outcome.edits.length) return [];
  return [
    ...outcome.edits.map((edit) => ({
      type: "context_edit",
      targetId: edit.id,
      replacement: edit.replacement,
    })),
    {
      type: "custom",
      customType: EVICTION_TYPE,
      data: {
        version: 1,
        records: outcome.edits.map((edit) => ({ id: edit.id, tier: edit.tier })),
        savedChars: outcome.savedChars,
      },
    },
  ];
}

/**
 * Automatic pass at every turn boundary, gated by the opt-in `context_evict`
 * feature. Retrieval uses `context_compact`'s `read` action, so that tool must
 * be enabled for paged output to be readable again.
 */
export function registerEviction(pi: any): { run: typeof evictNow; lastOutcome: () => EvictionOutcome | undefined } {
  let last: EvictionOutcome | undefined;
  // "Nothing left to page out" is worth saying once, not every turn.
  let warned: { sessionId: string; turnIndex: number } | undefined;
  pi.on("turn_end", (event: any, ctx: any) => {
    if (!isFeatureEnabled("context_evict")) return;
    const manager = ctx?.sessionManager;
    if (typeof manager?.buildSessionProjection !== "function") return;
    if (event?.outcome && event.outcome !== "completed") return;
    // Only working turns: a chat-only turn would rewrite old entries and burn
    // prompt cache without touching the mass we care about.
    if (Array.isArray(event?.toolResults) && event.toolResults.length === 0) return;
    let usage: any;
    try {
      usage = ctx?.getContextUsage?.() ?? manager.getContextUsage?.();
    } catch {
      usage = undefined;
    }
    // Trust the window the server actually serves over the declared one: a
    // models.json that says 128K on a 32K server would starve every budget.
    if (usage) {
      const window = effectiveWindow(Number(usage.contextWindow) || undefined);
      if (window && window !== usage.contextWindow) {
        usage = { ...usage, contextWindow: window, percent: usage.tokens ? (100 * usage.tokens) / window : usage.percent };
      }
    }
    const outcome = evictNow(manager, usage);
    last = outcome;
    const drafts = evictionDrafts(outcome);
    if (!drafts.length) {
      const over = outcome.tokensBefore !== null && outcome.tokensBefore > outcome.budgetTokens;
      const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "?");
      const turnIndex = Number(event?.turnIndex ?? 0);
      const quiet = warned && warned.sessionId === sessionId && turnIndex - warned.turnIndex < 5;
      if (outcome.reason === "nothing evictable" && over && !quiet) {
        warned = { sessionId, turnIndex };
        try {
          ctx?.ui?.notify?.(`${summary(outcome)} Nothing left to page out — consider /compact-context.`, "info");
        } catch {}
      }
      return;
    }
    warned = undefined;
    try {
      ctx?.ui?.notify?.(summary(outcome), "info");
    } catch {}
    // Actionable boundary: chain onto the drafts proposed so far.
    return { entries: [...(event.entries || []), ...drafts] };
  });
  return { run: evictNow, lastOutcome: () => last };
}

export default registerEviction;
