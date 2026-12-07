/**
 * Self-calibrating context budget.
 *
 * Pi's compaction thresholds are static settings (`reserveTokens` 16384,
 * `keepRecentTokens` 20000) and its `contextWindow` comes from models.json. A
 * local inference server is restarted with a different `n_ctx` all the time, so
 * hard-coding either is wrong: a declared 128K window on a server serving 32K
 * means compaction never arms and the session dies on a provider error, and
 * `keepRecentTokens` 20000 on a 32K window means the cut keeps more than the
 * context holds, summarizes nothing, and re-fires every turn.
 *
 * So: ask the server when it can answer, derive the numbers from the window, and
 * hand Pi a correct cut point at compaction time. No per-server configuration.
 */
import { buildSessionProjection, findCutPoint } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface ContextBudget {
  /** Real window of the active model, in tokens. */
  window: number;
  /** Headroom kept free for the compaction summary itself. */
  reserve: number;
  /** Context size at which compaction should run. */
  trigger: number;
  /** Tokens kept verbatim after a compaction (must be smaller than the trigger). */
  keepRecent: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Derive the budget from a window. The invariant that matters is
 * `keepRecent < trigger`: if it is not, the cut walk-back never reaches the
 * budget, falls back to the first cut point, summarizes nothing, and the
 * compaction re-fires on the next turn.
 */
export function budgetFor(window: number): ContextBudget | null {
  if (!Number.isFinite(window) || window <= 0) return null;
  const w = Math.floor(window);
  // Cap the reserve at half the window so tiny models still get a usable half.
  const reserve = Math.min(clamp(Math.round(w * 0.25), 4096, 16384), Math.floor(w / 2));
  const trigger = w - reserve;
  const keepCap = Math.max(512, Math.floor(trigger * 0.6));
  const keepRecent = Math.min(clamp(Math.round(w * 0.25), 2048, 20000), keepCap);
  return { window: w, reserve, trigger, keepRecent };
}

/** `http://host:port/v1` -> `http://host:port` */
export function serverRoot(baseUrl: string): string {
  return String(baseUrl || "").replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** `http://host:port` -> `http://host:port/v1` */
function apiRoot(baseUrl: string): string {
  const trimmed = String(baseUrl || "").replace(/\/+$/, "");
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function positive(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Ask a local server how big its context really is. llama.cpp answers on
 * `/props` (`default_generation_settings.n_ctx`) and again in `/v1/models`
 * (`meta.n_ctx`); vLLM-style servers expose `max_model_len`. Cloud endpoints
 * answer nothing useful, which is not an error — the declaration stands.
 */
export async function probeContextWindow(
  baseUrl: string | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1200
): Promise<number | null> {
  if (!baseUrl || typeof fetchImpl !== "function") return null;
  const deadline = Date.now() + Math.max(50, timeoutMs);
  const attempt = async (url: string, pick: (json: any) => number | null) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await fetchImpl(url, { signal: controller.signal } as any);
      if (!response?.ok) return null;
      return pick(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const props = await attempt(`${serverRoot(baseUrl)}/props`, (json) =>
    positive(json?.default_generation_settings?.n_ctx) ?? positive(json?.n_ctx)
  );
  if (props) return props;
  return attempt(`${apiRoot(baseUrl)}/models`, (json) => {
    const first = Array.isArray(json?.data) ? json.data[0] : undefined;
    return (
      positive(first?.meta?.n_ctx) ??
      positive(first?.meta?.n_ctx_train) ??
      positive(first?.max_model_len) ??
      positive(first?.context_length)
    );
  });
}

export interface ModelSync {
  changed: boolean;
  declared?: number;
  probed?: number;
  entryId?: string;
  file?: string;
  reason?: string;
}

/**
 * Make the declaration match the server for the model that is actually loaded:
 * rewrite `contextWindow` on that one entry of `models.json`, so the *next*
 * launch gets Pi's thresholds right. The running session does not depend on it
 * — the cut point and the eviction budget are computed live.
 */
export function syncModelsFile(
  file: string,
  providerId: string,
  modelId: string,
  probed: number,
  backup = true
): ModelSync {
  if (!file || !existsSync(file)) return { changed: false, reason: "no models file" };
  if (!probed || probed < 1024 || probed > 10_000_000) return { changed: false, probed, reason: "implausible window" };
  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return { changed: false, probed, reason: "unreadable models file" };
  }
  const provider = parsed?.providers?.[providerId];
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const entry = models.find((m: any) => m?.id === modelId);
  if (!entry) return { changed: false, probed, reason: "model not in file" };
  const declared = typeof entry.contextWindow === "number" ? entry.contextWindow : undefined;
  if (declared === probed) return { changed: false, declared, probed, entryId: modelId, file };
  entry.contextWindow = probed;
  try {
    if (backup && !existsSync(`${file}.bak`)) writeFileSync(`${file}.bak`, readFileSync(file), "utf-8");
    writeFileSync(file, JSON.stringify(parsed, null, 2), "utf-8");
  } catch (error: any) {
    return { changed: false, declared, probed, entryId: modelId, file, reason: error?.message || "write failed" };
  }
  return { changed: true, declared, probed, entryId: modelId, file };
}

/** Live budget for this session, refreshed by the probe at session start. */
let live: ContextBudget | undefined;
/** The window a local server reported, when it differs from the declaration. */
let liveWindow: number | undefined;

export function liveBudget(): ContextBudget | undefined {
  return live;
}

/** Window to trust for budget math: the probed one wins over the declaration. */
export function effectiveWindow(declared: number | undefined): number | undefined {
  return liveWindow ?? declared;
}

export function setLiveBudget(budget: ContextBudget | undefined, probedWindow?: number): void {
  live = budget;
  liveWindow = probedWindow;
}

/** Test seam: forget the cached probe. */
export function resetBudget(): void {
  live = undefined;
  liveWindow = undefined;
}

/**
 * Replace Pi's cut point with one derived from the real window.
 *
 * The `session_before_compact` event carries the live `preparation` object and
 * `compact()` reads it after the hook, so mutating it changes the cut while Pi
 * still writes the summary itself. We only ever summarize *more* than Pi would
 * have (ours keeps fewer recent tokens), never less.
 */
export function recutPreparation(preparation: any, branchEntries: any[], budget: ContextBudget): boolean {
  if (attemptRecut(preparation, branchEntries, budget.keepRecent)) return true;
  // The window may have grown since the declared one, so Pi can fire while the
  // branch is still smaller than our keepRecent. Compacting anyway with the
  // smaller-of plan beats a no-op that re-fires every turn.
  const current = Number(preparation?.tokensBefore) || 0;
  if (current > 0) {
    const fallback = Math.max(1024, Math.floor(current * 0.5));
    if (fallback < budget.keepRecent && attemptRecut(preparation, branchEntries, fallback)) return true;
  }
  return false;
}

function attemptRecut(preparation: any, branchEntries: any[], keepRecentTokens: number): boolean {
  if (!preparation || !Array.isArray(branchEntries) || !branchEntries.length) return false;
  const projection = buildSessionProjection(branchEntries);
  const projected = projection.entries.filter((entry: any) => entry.messages.length > 0);
  if (!projected.length) return false;
  let boundaryStart = 0;
  const previous = projected.findIndex((entry: any) => entry.sourceEntry?.type === "compaction");
  if (previous >= 0) boundaryStart = previous + 1;
  if (boundaryStart >= projected.length) return false;

  const cut = findCutPoint(
    projected.map((entry: any) => entry.sourceEntry),
    boundaryStart,
    projected.length,
    keepRecentTokens
  );
  const keptIndex = cut.firstKeptEntryIndex;
  const historyEnd = cut.isSplitTurn ? cut.turnStartIndex : keptIndex;
  if (keptIndex <= boundaryStart || historyEnd <= boundaryStart) return false;
  const kept = projected[keptIndex]?.sourceEntry?.id;
  if (typeof kept !== "string" || !kept) return false;

  const messages = projected
    .slice(boundaryStart, historyEnd)
    .flatMap((entry: any) => entry.messages);
  if (!messages.length) return false;
  const turnPrefix = cut.isSplitTurn
    ? projected.slice(cut.turnStartIndex, keptIndex).flatMap((entry: any) => entry.messages)
    : [];
  // Guard: the replacement must actually summarize more than Pi had prepared,
  // otherwise leaving its plan alone is the safer choice.
  const preparedCount = Array.isArray(preparation.messagesToSummarize) ? preparation.messagesToSummarize.length : 0;
  if (messages.length < preparedCount) return false;

  preparation.firstKeptEntryId = kept;
  preparation.messagesToSummarize = messages;
  preparation.turnPrefixMessages = turnPrefix;
  preparation.isSplitTurn = cut.isSplitTurn && turnPrefix.length > 0;
  return true;
}

export interface ContextBudgetOptions {
  /** models.json to keep in sync (default: ~/.pi/agent/models.json). */
  modelsFile?: string | null;
  /** Probe the endpoint at session start (default: true). */
  probe?: boolean;
  /** Notify the human when the declaration and the server disagree. */
  notify?: boolean;
}

function defaultModelsFile(): string | null {
  const home = process.env.HOME || "";
  const candidates = [
    process.env.MYKYAGENT_MODELS_FILE,
    home ? `${home}/.pi/agent/models.json` : null,
    home ? `${home}/.config/pi/models.json` : null,
  ].filter(Boolean) as string[];
  return candidates.find((file) => existsSync(file)) ?? null;
}

/**
 * Register the session-start probe and the compaction cut override.
 * `session_start` fires for every launch, so swapping servers needs no config.
 */
/** loopback / RFC1918 / mDNS: the only endpoints worth a /props probe. */
export function looksLocal(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".local") || host === "::1" || host === "[::1]") return true;
  if (/^127\./.test(host) || /^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

/**
 * Calibrate this session: probe a local endpoint, adopt the window it reports,
 * sync models.json for the next launch, and keep the derived budget in memory.
 * Cheap for cloud models (no probe, no delay).
 */
export async function calibrateSession(ctx: any, options: ContextBudgetOptions = {}): Promise<ContextBudget | undefined> {
  const notify = options.notify !== false;
  const modelsFile = options.modelsFile === undefined ? defaultModelsFile() : options.modelsFile;
  const model = ctx?.model;
  const declared = Number(model?.contextWindow) || undefined;
  let window = declared;
  if (options.probe !== false && looksLocal(model?.baseUrl)) {
    const probed = await probeContextWindow(model?.baseUrl);
    if (probed && probed !== declared) {
      window = probed;
      const synced =
        modelsFile && model?.provider && model?.id ? syncModelsFile(modelsFile, model.provider, model.id, probed) : undefined;
      if (notify) {
        const tail = synced?.changed
          ? `models.json updated for ${model.provider}/${model.id}; takes effect next launch.`
          : synced?.reason
            ? `models.json not updated: ${synced.reason}.`
            : "";
        try {
          ctx?.ui?.notify?.(
            `Context window: server reports ${probed}, ${model?.provider ?? "model"}/${model?.id ?? "?"} declares ${declared ?? "unknown"}. Using ${probed}. ${tail}`.trim(),
            "info"
          );
        } catch {}
      }
    }
  }
  const budget = budgetFor(window ?? 0) ?? undefined;
  setLiveBudget(budget, window !== declared ? window : undefined);
  // Adopt the real window for this session too, so Pi's own threshold fires at
  // the right size instead of the stale declaration. Best effort: a runtime that
  // refuses the swap still gets the cut override and the eviction budget.
  if (window && window !== declared && budget && typeof ctx?.setModel === "function" && ctx?.model) {
    try {
      await ctx.setModel({ ...ctx.model, contextWindow: window });
      notify && ctx?.ui?.notify?.(`Adopted ${window} tokens for this session.`, "info");
    } catch {}
  }
  return budget;
}

/**
 * Register the compaction cut override. The session probe is exposed as
 * `calibrate` rather than registered here, because index.ts already owns the
 * single session_start handler (RP greeting, status refresh) and chains into it.
 */
export function registerContextBudget(pi: any, options: ContextBudgetOptions = {}): {
  calibrate: (ctx: any) => Promise<ContextBudget | undefined>;
  budget: () => ContextBudget | undefined;
} {
  pi.on("session_before_compact", async (event: any, ctx: any) => {
    const declared = Number(ctx?.model?.contextWindow) || undefined;
    const budget = live ?? budgetFor(effectiveWindow(declared) ?? 0);
    if (!budget) return;
    // Mutating the preparation is enough: Pi reads it after this hook, and it
    // keeps the summary generation. Cancel is never used — a wrong cut is
    // better than no compaction at all.
    recutPreparation(event?.preparation, event?.branchEntries, budget);
    return undefined;
  });
  return { calibrate: (ctx: any) => calibrateSession(ctx, options), budget: () => live };
}

export default registerContextBudget;
