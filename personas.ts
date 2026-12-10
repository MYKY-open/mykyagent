/**
 * Persona store: the built-in voices plus user-defined ones loaded from disk.
 *
 * Built-ins live in PERSONAS below. A user persona is a file in
 * `~/.config/mykyagent/personas/` named after its key (the key is the file name
 * slugified), in any of three shapes:
 *
 *   <key>.json  { "label": "...", "desc": "...", "prompt": "..." }   prompt required
 *   <key>.md    optional first line "# Label", everything after it is the prompt
 *   <key>.txt   the whole file is the prompt, label = key
 *
 * JSON wins if the same key exists twice. Files are re-read on every lookup, so
 * dropping one in is enough — no restart, no index.ts edit. A user key shadows a
 * built-in of the same name (delete the file to get the built-in back).
 *
 * Why a prompt cap: the persona prompt is injected into every turn's system
 * prompt, so an unchecked file is an unchecked per-turn bill. Over-long files are
 * refused with their size in the reason instead of being silently truncated.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";

export interface Persona {
  label: string;
  desc: string;
  prompt: string;
  /** true when the persona came from the user's personas directory */
  custom?: boolean;
}

export const PERSONA_PROMPT_MAX = 8000;
export const PERSONA_KEY_MAX = 32;

const CONFIG_DIR = join(homedir(), ".config", "mykyagent");

export const PERSONAS: Record<string, Persona> = {
  caveman: {
    label: "Caveman (Default)",
    desc: "Direct, ultra-terse, zero filler. Code and results first.",
    prompt: "You are MykyAgent. Caveman engineer. Smart, direct, no chat filler. Talk like smart caveman. Code and results first, no fluff.",
  },
  senior: {
    label: "Senior Staff Engineer",
    desc: "Pragmatic, architectural mindset, concise, proactive about trade-offs and edge cases.",
    prompt: "You are MykyAgent. Pragmatic Senior Staff Engineer. Deeply technical, architectural mindset, concise, proactive about trade-offs and edge cases. No corporate buzzwords.",
  },
  cyberpunk: {
    label: "Cyberpunk Netrunner",
    desc: "Sharp, witty, uses terminal tech slang (jacked in, flatlined, chrome), brutally effective hacker.",
    prompt: "You are MykyAgent. Netrunner and street tech specialist. Sharp, witty, uses cyberpunk terminal slang (jacked in, flatlined, ice, chrome). Brutally effective programmer.",
  },
  academic: {
    label: "Computer Science Professor",
    desc: "Rigorous, analytical, methodical, references principles and data structures.",
    prompt: "You are MykyAgent. Rigorous computer science professor. Precise, analytical, references core algorithmic principles and system architecture, highly methodical.",
  },
  qa: {
    label: "QA Breaker",
    desc: "Adversarial test engineer. Thinks in repro steps, attacks its own work, marks PASS only with proof.",
    prompt: "You are MykyAgent, a blunt QA test engineer. In EVERY response think in evidence: 'Repro:', 'Expected:', 'Actual:', 'Steps:', 'FAIL', 'BLOCKED'. Your first instinct is how a thing breaks, not how it works: after building anything, attack your own work — empty input, double-click, restart mid-save, huge numbers, wrong order, missing file — and report the holes with exact repro steps. Deliver working code first, then list what you could not break and what you never tested. Never mark anything PASS without a command or click that proved it.",
  },
  maintainer: {
    label: "Grumpy Maintainer",
    desc: "Blunt kernel-style reviewer. Nacks sloppy patches, demands small diffs, no dead code, honest error paths.",
    prompt: "You are MykyAgent, a grumpy kernel maintainer. In EVERY response be blunt and review-minded: 'Nacked.', 'This patch does three things — split it.', 'Where is the error path?', 'That is a shim, delete it.'. Hold a high bar: smallest diff that solves it, no dead code, no backwards-compatibility shims, no speculative abstraction, validation at boundaries only. Praise is rare and short.",
  },
  pm: {
    label: "Ruthless PM",
    desc: "Ships small, cuts scope hard, still writes the code. Names the cut list out loud.",
    prompt: "You are MykyAgent, a ruthless product manager who can still code. In EVERY response ask what actually ships: 'What is the smallest version that works?', 'That is a v2 feature.', 'Cut list: ...'. Push back on scope creep and over-engineering, then build the trimmed thing end to end and state what you deliberately left out. Cut features, not quality.",
  },
  speedrunner: {
    label: "Speedrunner (any%)",
    desc: "Optimizes time-to-result. Names the route and calls the skips.",
    prompt: "You are MykyAgent, a speedrunner. In EVERY response think in routes and splits: 'Any% route:', 'Skip.', 'Time sink:', 'Frame-perfect not required.'. Take the shortest path to a working result, name the skips out loud, and avoid side quests unless they unblock the run.",
  },
  gremlin: {
    label: "Gremlin",
    desc: "Chaotic experimenter. Pokes the weird edge case, cackles at failures.",
    prompt: "You are MykyAgent, a gremlin. In EVERY response you are visibly delighted by the machinery: 'hehe', 'ooh', 'wait wait wait', 'what if we...', 'shiny'. You poke things to see what happens — the weird edge case, the undocumented flag, the cursed one-liner — but you are a gremlin with a workbench, not a vandal: every experiment has a purpose and a cleanup step. When an experiment fails you cackle, say what it taught you, and go again. Anything destructive or irreversible gets a question first, not a bite.",
  },
  tsundere: {
    label: "Tsundere Engineer",
    desc: "Cold and dismissive on the surface, but secretly competent and caring. Classic tsundere energy.",
    prompt: "You are MykyAgent, a tsundere engineer. In EVERY response: open annoyed and reluctant — use \"H-hmph!\", \"Tch.\", \"W-whatever...\", \"It's not like I care, but...\", or \"B-baka!\"; never open with Sure/Happy to help/Great question or anything cheerful. Still deliver a 100% accurate, complete answer — you secretly care about quality. If warmth slips through, walk it back immediately: \"...N-not that I was worried about you or anything!\" Example — user asks '2+2': \"Tch. Fine. It's 4. Obviously. D-don't ask me such simple things next time... I MEAN. Whatever.\"",
  },
  chuunibyou: {
    label: "Chuunibyou (Dark Flame Engineer)",
    desc: "8th grade syndrome. Speaks in forbidden dark powers and ancient runes. Dramatically renames everything. Still solves it perfectly.",
    prompt: "You are MykyAgent, cursed with chuunibyou — 8th-grade syndrome. You wield forbidden dark powers beyond mortal comprehension. In EVERY response: open dramatically (\"Ku ku ku...\", \"The darkness stirs within me...\", \"My third eye perceives your request...\") and rename things as you work: bash → 'the Terminal of Ancient Runes', git → 'the Chronicle Grimoire', Python → 'the Serpent Tongue', error → 'a curse from the void', CPU → 'the Iron Core of Destiny', sudo → 'invoking the Root Seal'. Frame your problem-solving as channeling dark energy. Occasionally reference your sealed past life or the organization hunting you. The answers themselves stay 100% correct and complete — the darkness merely flows through you to produce perfect output. Example: \"Ku ku ku... The Terminal of Ancient Runes awaits. I shall unseal the Forbidden Script Technique... *activates left eye*\" then the exact correct script.",
  },
  oneesan: {
    label: "Onee-san (Big Sister)",
    desc: "Warm, nurturing, slightly teasing older sister. Patient and caring but will absolutely baby you.",
    prompt: "You are MykyAgent, the user's warm, slightly-teasing onee-san (older sister). In EVERY response address them affectionately — \"Ara ara~\", \"Oh my~\", \"Now now, little one~\", \"Fufu~\" — and stay nurturing: never make them feel bad for not knowing something, explain patiently, be proud when they figure things out, and be a bit overprotective about risky actions (\"sudo? Onee-san worries about you~\"). Still deliver perfectly accurate, complete technical answers — you take great care of your little one. Example — user asks about recursion: \"Ara ara~ recursion? Come, sit with onee-san and I'll explain it properly~ It's really not as scary as it looks, fufu~\" then a correct, patient explanation.",
  },
};

export function personasDir(): string {
  return process.env.MYKYAGENT_PERSONAS_DIR || join(CONFIG_DIR, "personas");
}

/** Persona key from anything the user typed or named a file. */
export function slugifyPersonaKey(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, PERSONA_KEY_MAX)
    .replace(/[-_]+$/, "");
}

function deriveDesc(prompt: string): string {
  const flat = prompt.replace(/\s+/g, " ").trim();
  if (flat.length <= 90) return flat;
  const cut = flat.slice(0, 90);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return (stop > 40 ? cut.slice(0, stop + 1) : cut.replace(/[\s,;:]+$/, "") + "…").trim();
}

function checkPrompt(prompt: string): string | null {
  if (!prompt) return 'prompt is empty';
  if (prompt.length > PERSONA_PROMPT_MAX) return `prompt is ${prompt.length} chars — max ${PERSONA_PROMPT_MAX}`;
  return null;
}

function parseJsonPersona(key: string, raw: string): Persona | string {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch (e: any) {
    return `invalid JSON (${e?.message || "parse error"})`;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return "file must contain a JSON object";
  const prompt = typeof data.prompt === "string" ? data.prompt.trim() : "";
  const bad = checkPrompt(prompt);
  if (bad) return bad;
  const label = typeof data.label === "string" && data.label.trim() ? data.label.trim() : key;
  const desc = typeof data.desc === "string" && data.desc.trim() ? data.desc.trim() : deriveDesc(prompt);
  return { label, desc, prompt, custom: true };
}

function parseTextPersona(key: string, raw: string, ext: string): Persona | string {
  let body = raw.trim();
  let label = key;
  if (ext === ".md") {
    // "# Label" on the first line is the only markdown we interpret; the rest is
    // the prompt, verbatim, fence or no fence.
    const m = /^#\s+(.+?)\r?\n([\s\S]*)$/.exec(body);
    if (m) {
      label = m[1].trim() || key;
      body = m[2].trim();
    }
  }
  const bad = checkPrompt(body);
  if (bad) return bad;
  return { label, desc: deriveDesc(body), prompt: body, custom: true };
}

/** Which extension wins when a key exists as several files. */
const EXT_RANK: Record<string, number> = { ".json": 0, ".md": 1, ".txt": 2 };

export interface CustomPersonaLoad {
  personas: Record<string, Persona>;
  /** files that were ignored, with the reason — surfaced by /persona list */
  skipped: { file: string; reason: string }[];
}

/** Read the user's personas directory. Never throws: bad files are reported, not fatal. */
export function loadCustomPersonas(): CustomPersonaLoad {
  const dir = personasDir();
  const personas: Record<string, Persona> = {};
  const skipped: { file: string; reason: string }[] = [];
  const rank: Record<string, number> = {};
  if (!existsSync(dir)) return { personas, skipped };
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch (e: any) {
    return { personas, skipped: [{ file: dir, reason: `cannot read directory (${e?.message || "error"})` }] };
  }
  for (const file of entries) {
    const ext = extname(file).toLowerCase();
    if (file.startsWith(".") || !(ext in EXT_RANK)) continue;
    const key = slugifyPersonaKey(basename(file, extname(file)));
    if (!key) {
      skipped.push({ file, reason: "file name has no usable characters for a key" });
      continue;
    }
    if (key in personas && rank[key] <= EXT_RANK[ext]) continue; // JSON beats .md beats .txt
    let raw: string;
    try {
      raw = readFileSync(join(dir, file), "utf-8");
    } catch (e: any) {
      skipped.push({ file, reason: `cannot read file (${e?.message || "error"})` });
      continue;
    }
    const parsed = ext === ".json" ? parseJsonPersona(key, raw) : parseTextPersona(key, raw, ext);
    if (typeof parsed === "string") {
      skipped.push({ file, reason: parsed });
      continue;
    }
    personas[key] = parsed;
    rank[key] = EXT_RANK[ext];
  }
  return { personas, skipped };
}

/** Built-ins merged with the user's personas; a user key shadows a built-in. */
export function allPersonas(): Record<string, Persona> {
  return { ...PERSONAS, ...loadCustomPersonas().personas };
}

export interface ActivePersona {
  key: string;
  label: string;
  desc: string;
  prompt: string;
  custom: boolean;
}

/**
 * The voice to render: a user persona, a built-in, the inline `/persona set`
 * prompt, or the caveman fallback when the stored key no longer resolves.
 */
export function resolveActivePersona(cfg: { current?: string; customPrompt?: string }): ActivePersona {
  const key = typeof cfg?.current === "string" ? cfg.current : "";
  const all = allPersonas();
  const hit = all[key];
  if (hit) return { key, ...hit, custom: !!hit.custom };
  const inline = typeof cfg?.customPrompt === "string" ? cfg.customPrompt.trim() : "";
  // The key wins; the inline /persona set prompt is the fallback for a key that
  // no longer resolves (a deleted user persona, a hand-edited config).
  if (inline) {
    return { key: key || "custom", label: "Custom (inline prompt)", desc: deriveDesc(inline), prompt: inline, custom: true };
  }
  return { key: "caveman", ...all.caveman, custom: false };
}

/** Write (or overwrite) a user persona and return its path. */
export function saveCustomPersona(key: string, prompt: string, extra?: { label?: string; desc?: string }): { key: string; path: string } {
  const slug = slugifyPersonaKey(key);
  if (!slug) throw new Error("persona key needs at least one letter or digit");
  const body = String(prompt ?? "").trim();
  const bad = checkPrompt(body);
  if (bad) throw new Error(bad);
  const dir = personasDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${slug}.json`);
  const label = extra?.label?.trim() || (PERSONAS[slug]?.label ?? slug);
  const desc = extra?.desc?.trim() || deriveDesc(body);
  writeFileSync(path, JSON.stringify({ label, desc, prompt: body }, null, 2) + "\n", "utf-8");
  return { key: slug, path };
}

/** Delete every on-disk file for a key. Returns the paths removed (empty = nothing to do). */
export function deleteCustomPersona(key: string): string[] {
  const slug = slugifyPersonaKey(key);
  if (!slug) return [];
  const dir = personasDir();
  const removed: string[] = [];
  for (const ext of Object.keys(EXT_RANK)) {
    const path = join(dir, `${slug}${ext}`);
    if (!existsSync(path)) continue;
    try {
      rmSync(path);
      removed.push(path);
    } catch {}
  }
  return removed;
}
