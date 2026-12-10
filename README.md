# MykyAgent 🦍

A lightweight, crash-proof agent overlay for small local reasoning models (like `ling-3.0-tiny` or `qwen2.5-coder-7b`) running on `llama-server`. Built on top of `@earendil-works/pi-coding-agent`.

## Features
- **Seamless `llm` Integration**: Supported natively in the `llm` orchestrator (Mode 12) with automatic context probing and model configuration.
- **Reranked Web Research**: Multi-engine fan-out with reciprocal-rank fusion, authoritative API lookups (GitHub, Modrinth, PyPI, npm, NeoForge Maven), BM25 block extraction, and domain-authority ranking. Engine failover means one throttled search backend cannot kill a query.
- **Token-Disciplined Distillation**: Per-page character budgets, cross-page duplicate-block removal, and hard caps on fallback dumps. A typical search spends ~2k tokens, not ~4k, and bad pages are dropped instead of summarised.
- **Safe Local Code Inspection**: Guardrailed `read` tool enforcing 250-line chunks (max 15KB) to prevent 10,000-line files or logs from flooding local context. Images come back as vision (avif/heic auto-converted via ffmpeg) or, when the model takes no images, as a server-side description. Automatic `grep`, `find`, and `ls` activation.
- **Customizable Personas**: In-chat `/persona` slash command with 12 presets (`caveman`, `senior`, `cyberpunk`, `academic`, `qa`, `maintainer`, `pm`, `speedrunner`, `gremlin`, `tsundere`, `chuunibyou`, `oneesan`) plus your own — `/persona new <key> <prompt>`, or just drop a file in `~/.config/mykyagent/personas/` (`.json`/`.md`/`.txt`). Active voice is stored in `~/.config/mykyagent/persona.json`.
- **Persistent Memory (index + on-demand)**: Topic files under `~/.config/mykyagent/memory/`. Only a clipped one-line summary per topic is injected into the system prompt — index lines are capped at ~1000 chars total and 70 chars each (`MYKYAGENT_MEMORY_INDEX_CHARS`, `MYKYAGENT_MEMORY_INDEX_SUMMARY_CHARS`), so the index costs ~250 tokens/turn instead of a full dump; bodies load on demand. **One `memory` tool, eight actions** (`read`, `write`, `edit`, `forget`, `list`, `search`, `rename`, `move`) instead of eight schemas — ~1/4 the tool-schema cost.
- **Background Tasks**: Long commands run detached via `task_start`; follow with cursor-based `task_output` (new bytes only), blocking `task_wait`, or kill with `task_stop`. `task_list` / `/tasks` lists them; **`/tasks clear [id]`** deletes finished task dirs (running ones are refused) so the store does not grow forever. Max 3 live.
- **Skills-lite**: On-demand capability packs in `skills/<name>.md` (or `skills/<name>/SKILL.md`). One index line per turn (zero when empty); full text loads via `skill_read` only when relevant. `/skill` lists/shows them. **One master switch** in `/mykyagent` (`skills`) owns the whole system — prompt index, the `skill_read` tool and every per-skill row. Turn the master off and `skill_read` leaves the toolset too (nothing to read from), so the board does not list it as a separate switch.
- **Selective Context Compaction**: **OPT-IN, off by default** (`/mykyagent on context_compact`). With it on, the model may compact **on its own** when a range is clearly worth it; with it off, `/compact-context` is the only trigger and exposes the tool for that review turn only. `context_compact` lists stable message IDs (+ live usage, text `query`), replaces one or more disjoint completed assistant/tool ranges with its own summaries, and reads archived originals. User/system messages and split tool exchanges are protected. Edits apply at the completed tool-turn boundary, persist with Pi's session, and follow its branch tree; no transcript rewriting, extra model call, or filesystem rollback.
- **Todos**: Tiny persistent scratch (`todo` add/list/done/clear) for multi-step work, injected bounded into the prompt only while open. Humans get the same broom: `/todo` lists, `/todo add <text>`, `/todo done <id|text>`, `/todo clear` (finished only), **`/todo wipe`** (everything — for cancelled runs and models that forgot to close items).
- **Checkpoints**: Every `write`/`edit` snapshots pre-write content (ring of 20, 100KB cap). `/rewind` lists, `/rewind <n>` restores. Undo, no gates.
- **Resume**: `summarize` tool saves a session summary; `session_shutdown` auto-saves machine state (mode, active character, todos, checkpoint count). `/restore` injects both back into a fresh session **and re-applies the saved stage** — mode plus character with greeting (or an honest note if the card is gone). Personas, tags, style, author's note, and toggles persist in their own files already. (`/resume` is pi's own session switcher).
- **Ultra Portable**: Clean TypeScript overlay with zero local `node_modules`.

## Quickstart

Clone and run:
```bash
git clone https://github.com/MYKY-open/mykyagent.git ~/mykyagent
cd ~/mykyagent
./install.sh
```

### Launch via `llm` (Recommended)
The `llm` script is the all-in-one orchestrator: it manages models, backends, hardware offload (`-ngl`), starts `llama-server`, dynamically configures `~/.pi/agent/models.json`, and launches the agent:

```bash
# Launch interactive TUI:
llm
# 1. Select your model
# 2. Select mode: 12) MykyAgent
```

Or connect directly to an existing server:
```bash
# Connect to a remote llama-server host
llm -ma 192.168.1.50
```

---

### Direct Agent CLI
If your `llama-server` is already running on `localhost:8080`:
```bash
mykyagent
```

Or connect to a custom endpoint:
```bash
MYKYAGENT_BASE_URL="http://192.168.1.50:8080/v1" mykyagent
```

## In-Chat Personas
Switch the agent's tone and speaking style at any time in chat:
* `/persona` — Open interactive picker
* `/persona senior` — Switch to Senior Staff Engineer mode
* `/persona caveman` — Switch back to default caveman mode
* `/persona set <instructions>` — Set an inline persona prompt (not saved under a key)
* `/persona list` — Every voice: yours first, marked `[yours]`, active one marked `▸`; broken files are reported with the reason
* `/persona new "Night Shift" You are terse and quiet.` — Save **your own** persona and switch to it (`edit`/`save` are aliases)
* `/persona rm night-shift` — Delete one of yours (built-ins refuse; deleting a shadowing file restores the built-in)
* `/persona dir` — Print the personas directory
* `/persona qa` — **QA Breaker**: repro steps, attacks its own work, PASS only with proof
* `/persona maintainer` — **Grumpy Maintainer**: nacks sloppy patches, small diffs, no dead code, no shims
* `/persona pm` — **Ruthless PM**: cuts scope, ships the smallest thing that works, names the cut list
* `/persona speedrunner` — **Speedrunner (any%)**: shortest route to a working build, calls the skips
* `/persona gremlin` — **Gremlin**: pokes the weird edge case, cackles at failures

Personas are **voice**, not effort. Several built-ins also bias behaviour (testing, diff discipline, scope, time-to-result), but depth is controlled by `/effort` — see below. Built-ins: `caveman`, `senior`, `cyberpunk`, `academic`, `qa`, `maintainer`, `pm`, `speedrunner`, `gremlin`, `tsundere`, `chuunibyou`, `oneesan`.

### Your own personas (`~/.config/mykyagent/personas/`)

One file per voice, named after its key (the file name is slugified: `Night Shift.md` → `night-shift`). Three shapes, JSON wins if a key exists twice:

```jsonc
// <key>.json
{ "label": "Night Shift", "desc": "Terse, quiet, no small talk.", "prompt": "You are MykyAgent..." }
```

```md
<!-- <key>.md : optional "# Label" first line, the rest is the prompt, verbatim -->
# Night Shift
You are MykyAgent. It is 3am. Terse, quiet, no small talk.
```

`<key>.txt` is the same without the label line (label = key). Only `prompt` is required; `label` defaults to the key and `desc` to the first ~90 chars of the prompt. Files are re-read on every turn, so a new voice needs no restart and no code edit. A key that matches a built-in **shadows** it — delete the file to get the built-in back. Prompts are capped at 8000 chars (they ride in every turn's system prompt); an over-long file is refused with its size in the reason rather than silently truncated. A broken file never breaks a session: it is skipped and listed by `/persona list`. Treat persona files like code you run — their text is injected into every turn's system prompt, so only point the key at text you trust. Switching the `persona` feature off (`/mykyagent off persona`) still gives the neutral engineer prompt.

## Effort Levels (`/effort`)

Persona owns **voice**. Effort owns **depth**. A terse caveman persona ("no fluff, code first") reads as "minimum code, stop early" if the two are mixed, so the work standard lives in its own block.

**Off by default.** No work standard is injected until you ask for one. `/effort low|high|max` stores a level and turns the feature on; `/mykyagent off effort` turns it back off without forgetting your level.

| Level | What it means |
| --- | --- |
| `low` | Smallest correct change. One command proves it. No new tests. |
| `high` (default level) | Done-criteria before code, bug reports reproduced before fixing, real verification output, one DONE / NOT DONE line per ask. |
| `max` | Plan + architecture, tests, manual pass (play the game), polish pass, acceptance report. |

- `/effort` shows whether the feature is on, the current level and all three. `/effort max` stores a level and enables it.
- **One message at a time:** start a message with `low:`, `high:` or `max:` to override the stored level for that turn only, e.g. `max: build a tower defence with save/load`. Nothing to switch before every start.
- Master toggle: `/mykyagent toggle effort` (or `/mykyagent on effort`) flips the whole feature; the stored level survives either way.
- **Code mode only.** Effort is a build standard, so roleplay never gets it: `rp` scenes have their own prompt, `rp-creator` (Story Studio) takes it only from a typed `low:` / `high:` / `max:` prefix. A stored level never leaks into prose.
- Stored in `~/.config/mykyagent/effort.json`. Old `auto` / `normal` / `off` values read as `high`; use the toggle for "no steering".
- **No level is a per-turn ritual.** Every block scales the proof to the change: a question gets answered, a one-line fix gets one proving command, a feature gets the full standard. A stored `max` does not grow a build pipeline under a typo.

### Profiles (`/profile`)

A profile is a named snapshot of the settings you keep flipping — **effort, toggles, persona, style dials, brief**. Switching writes them into the live stores, so every command keeps working exactly as before; no other module knows profiles exist.

* `/profile` — card: saved profiles, the active one, what each holds
* `/profile new <name>` — snapshot the current settings as a new profile and switch to it
* `/profile new <name> --default` — seed one from the **factory defaults** instead of the live settings (effort high, caveman persona, no style dials, empty brief, toggles at defaults). It is *not* activated: an active profile is re-snapshotted from the live stores on the next switch, which would overwrite the clean copy. `/profile use <name>` applies it.
* `/profile use <name>` — switch (the outgoing profile is saved first, so tweaks are not lost)
* `/profile save [name]` — write the current settings into the active (or named) profile
* `/profile delete <name>` / `/profile rename <old> <new>`
* Same thing from the board: `/mykyagent profile ...`; the board header shows `Profile:` and `Effort:`.
* **pi footer**: pi has no header, and `ctx.ui.setStatus` only adds another line — so mykyagent installs a custom footer that wraps pi's own (pwd, token stats, model all unchanged) and splices `profile · effort` (e.g. `Story Night · effort max`) onto the **model line**, in the same dim color. It repaints on start, after any profile/effort/toggle change, self-heals on the next turn, and never repaints unchanged state. If pi's internals ever move, the wrapped render fails soft into one dim line with the model and the state.
* A snapshot always stores all five sections — a store you never created is captured as empty, so switching really restores the saved state instead of blending it with whatever was live.

Details: names are free text, the directory is a slug (`Story Night` → `profiles/story-night/profile.json`); session state — mode, active character, user name — is **not** part of a profile; a hand-edited profile file is validated before anything is written, and one bad section refuses the whole switch instead of half-applying.

### Verification Pass (`/verify`)

Separates judge from author: `/verify [scope]` kicks off a fresh turn that reads `skills/verification.md` and runs the protocol — collect the claims you made, one command per claim, then a per-claim verdict of `PASS` / `PARTIAL` / `FAIL` / `UNVERIFIED` with the deciding output line. Probes (boundary/state/honesty) are sized to the scope: one command for a one-file fix, the full sweep for stateful or user-facing work. "Should work" is an auto-FAIL; so is re-reading your own diff and calling it proof. Costs nothing until invoked.

### Selective Context Compaction (`context_compact`)

An optional model-invoked cleanup tool, **opt-in and off by default** — nothing enters the toolset (or the prompt's tool schema) until you turn it on. Use it when completed investigation or debugging history is no longer worth keeping in full. Keep code, constraints, and reasoning that upcoming work still needs.

```text
/mykyagent on context_compact    # enable it for the current mode
/mykyagent off context_compact   # back to the default: absent
/compact-context [focus]         # ask the model to look for candidates (never forced)
```

`/compact-context` is the human nudge: the model reads the index and usage, compacts only if a range is genuinely worth it, and otherwise answers in one line why nothing qualifies. It works whether or not the toggle is on — the review turn exposes the tool, and the normal default returns afterwards.

- **Autonomy follows the toggle.** On: the prompt tells the model it may compact itself when criteria are met (finished investigation, abandoned approach, repeated dead end, range much larger than the summary). Off: no autonomy line, no tool — only `/compact-context` can start a review.

- The instructions travel as a **hidden custom message**, not a pasted user chat bubble. It refuses to fire while a run is still streaming: finish or stop it first.
- **Multiple ranges:** `compact` accepts `ranges: [{ from, through?, summary }, ...]` (up to 8, disjoint, each with its own summary, applied atomically). `from`/`through`/`summary` alone still means one range; mixing both forms is rejected.
- **Targeted lookup:** `list` accepts `query`, a case-insensitive text filter returning matches plus two neighbours, so finding an old block does not cost a dozen pages of listing.
- **A fruitless review is removed from context**: if the turn ends with no compaction, its prompt, `list` calls and answer are omitted (`context_edit` nulls, append-only session), and the human gets one toast with the model's reason. The turn stays in the session file, never in the model's context. A real user message during the review, or an abort, cancels that cleanup.

```text
context_compact({ action: "list" })
// Stable IDs, short previews, protected entries, pagination,
// live usage ("usage 78% (156k / 200k)"), and [recent] markers
// on the trailing working set.

context_compact({
  action: "compact",
  from: "<first-message-id>",
  through: "<last-message-id>",
  summary: "Cause, decision, relevant implementation facts, rejected approaches, actual test results, remaining uncertainty."
})
// Omit through to select one message. Endpoints are inclusive.

context_compact({ action: "read", id: "<block-id-returned-by-compact-or-list>" })
// Or read an original message by its entry ID. Large archives support offset/limit.
```

- The model writes the summary itself; no summarizer sub-call. The replacement must be smaller than the selected content, including its archive label. This is a character-size check, not a token-savings guarantee.
- `list` is the decision surface: it reports Pi's real context usage and flags the trailing entries as `[recent]`. The tool description states the trigger (a finished investigation, an abandoned approach, or high usage) and tells the model not to compact the current task, recent entries, user instructions, or a range smaller than about twice the summary plus the listing.
- `compact` must be the **only tool call in its assistant turn**. It stages the edit; Pi applies it after the tool result is recorded, before the next model request. Its result says so and does **not** ask for a confirmation `list`.
- User messages, system/session context, the current tool turn, and existing selective-compaction summaries are protected. A range cannot cross these or remove only part of a tool exchange; parallel calls require all their results.
- Originals remain in the append-only session transcript. `read` returns a bounded textual archive view (binary image bytes stay in the session). Reading an archive adds that output back into active context; it does not undo the compaction.
- Compaction is branch-local and survives reloads. Navigating to a branch before the edit shows the original history. Ordinary Pi compaction still works and may eventually summarize the retained summaries.
- Replacing an earlier prefix can invalidate later prompt-cache reuse. Prefer occasional meaningful reductions over constant tiny cleanups.
- Requires Pi's native session projection and `turn_end` context-edit boundary APIs. It is **off by default** like the other opt-in feature: enable with `/mykyagent on context_compact` (or `tool:context_compact` to flip the tool of the current mode explicitly). Disabling the tool does not undo edits already recorded.

### Self-Calibrating Context Budget (`ctxbudget`)

No per-server tuning. Before the first turn of a session, mykyagent asks a local endpoint how big its context really is and derives the budget from that answer.

- **Probe:** `GET /props` → `default_generation_settings.n_ctx` (llama.cpp), else `GET /v1/models` → `meta.n_ctx` / `max_model_len`. One call, 1.2 s timeout, only for loopback / RFC1918 / `.local` endpoints — a cloud provider is never probed and never delayed.
- **Derived numbers** (these are what make the difference):

  ```
  reserve    = clamp(0.25 * window, 4096, 16384), capped at window/2
  trigger    = window - reserve
  keepRecent = min(clamp(0.25 * window, 2048, 20000), 0.6 * trigger)
  ```

  | window | reserve | compacts at | keeps verbatim |
  |---|---|---|---|
  | 8K | 4K | 4K | 2K |
  | 32K (your llama-server) | 8K | 24K | 8K |
  | 128K | 16K | 111.6K | 20K |
  | 1M | 16K | 983.6K | 20K |

  The `keepRecent < trigger` invariant is the point: with Pi's defaults (`reserveTokens 16384`, `keepRecentTokens 20000`) a 32K window compacts at 15.6K while trying to keep 20K, so the cut summarizes nothing, frees nothing and re-fires every turn.
- **Compaction cut override:** `session_before_compact` receives the live `preparation` object and Pi reads it after the hook, so mykyagent rewrites `firstKeptEntryId`, `messagesToSummarize` and `turnPrefixMessages` from the derived `keepRecent`, and Pi still writes the summary. It never cancels, and it never summarizes less than Pi had prepared — a wrong cut is better than no compaction at all.
- **Declaration sync:** when the server's window disagrees with `models.json`, that model's `contextWindow` is rewritten (one entry, `models.json.bak` written once, idempotent, skipped for implausible values) so the *next* launch gets Pi's own thresholds right. The running session does not wait for it.
- **Adopted for the running session too:** when the probe disagrees with the declaration, `ctx.setModel({ ...model, contextWindow: probed })` swaps the window for this session (best effort), so Pi's own threshold fires against the real size instead of the stale one. If the runtime refuses the swap, the cut override and the eviction budget still use the probed value.
- **When Pi fires while the branch is still small** (server grew since the last launch, so the derived `keepRecent` is bigger than everything in context), the cut is retried at half the current context — a smaller cut beats the no-op that re-fires every turn.
- **Eviction follows the same truth:** the probe result overrides the declared window for the eviction budget, so a `models.json` claiming 128K on a 32K server cannot starve it.
- One number is still Pi's: `reserveTokens` has no setter, so the threshold is `window - 16384` (≈49% of a 32K window). With eviction on, the 40% target sits below that, so compaction stays a rare prose-floor fallback; with eviction off on a small window, expect one summary around half full.
- A parse-free equivalent for tests: `budgetFor(w)`, `probeContextWindow(url, fetchImpl)`, `syncModelsFile(file, provider, modelId, window)`, `recutPreparation(preparation, branch, budget)` — all pure or injectable.

### Context Eviction (`context_evict`)

Deterministic paging of old tool output. **No model call, no summary, no wording of any kind** — a large tool result leaves the model's view as a stub and later as a one-line receipt, and the original stays in the append-only session, readable by ID. Opt-in, off by default.

```text
/mykyagent on context_evict   # enable automatic eviction
/evict                        # dry run: what would be paged out right now
```

Why this exists: in real sessions 55–91% of context bytes are tool results, and 65% of them sit in ~10% of the messages. Asking a model to summarize that mass does not work — measured on a real 9.5K segment, a model summary kept 48% of the distinctive paths/commands/errors and a free-form rewrite kept 33%, while one uncapped summary came out *longer* than the source. Anything the model drops, it drops facts with, and the facts it lost are what it later re-reads (the "unrolling" that erases the savings). Stubbing has none of those failure modes, because nothing is restated and nothing is decided.

How a pass works, at a `turn_end` boundary:

- **Trigger:** live usage above 40% of the context window. Under it, nothing happens at all.
- **Candidates:** tool results only, oldest first, never the last 6 tool results (the working set), never user or assistant messages, never a range already summarized by `context_compact`.
- **Tier 1 stub:** two leading lines, every error/warning line, the last three lines, and `[bash result stubbed · 1,240 lines · 84.3KB · full output: read id=<entry>]`.
- **Tier 2 receipt:** an already-stubbed block that is still needed for budget collapses to one line, `[bash result paged out · 1,240 lines · 84.3KB · read id=<entry>]`. Nothing is ever rewritten twice.
- **Order:** fresh stubs before aging receipts (~2KB freed versus ~250B), one batch per pass, hard cap 60 blocks so a single turn cannot rewrite a whole session.
- **Retrieval:** `context_compact({ action: "read", id })` returns the original message (offset/limit for large ones). Eviction therefore needs `context_compact` enabled to be fully reversible — the stub carries the ID, not a promise.

Measured on real sessions on this machine: a 679K-character session dropped to 495K after four passes (all 133 tool results still intact in the file), 678K → 562K in a single pass with 60 stubs, and 30–66% of session bytes reclaimed depending on how tool-heavy it was. Zero provider calls for any of it.

- Only tool results are touched. Assistant prose, user messages and the current tool turn are never edited, so nothing you still need can be evicted.
- The session file is append-only and untouched: eviction writes `context_edit` entries plus one `custom` record of `{id, tier}` so a reload resumes with the same tiers instead of rewriting. Branch navigation shows the original history.
- Edits land in one batch, because rewriting a prefix invalidates prompt-cache reuse from that point. One batch per budget crossing, not one edit per turn.
- Keeps Pi's own auto-compaction from firing on small windows: with a 40% target the projection stays below the default trigger on a 32K model. If you *do* want that fallback, give it sane numbers per model in `~/.pi/agent/settings.json` — `keepRecentTokens` defaults to 20000, which on a 32K window is larger than the trigger point (16384 reserve), so the compactor would summarize nothing and re-fire every turn.
- When nothing evictable is left and usage is still over budget, you get one hint to try `/compact-context` (throttled to once per five turns, not every turn).
- Requires `ctx.getContextUsage()` and Pi's projection/`turn_end` context-edit APIs. Off by default: `/mykyagent on context_evict`.

## In-Chat Web Model
Route only the `web_search` / `web_fetch` distillation sub-calls to a dedicated
model; the main conversation model (pi's `/model`) is untouched:
* `/model-web` — Open pi's model picker (searchable). First entry "follow main
  model" clears the override; picking any other model saves it permanently.
* `/model-web list` — Show the current override and all available models
* `/model-web set <provider>/<model-id>` — Set directly
* `/model-web clear` — Back to following the main model (default)

Saved to `~/.config/mykyagent/webmodel.json` and persists across sessions.
When no override is set, distillation uses the main model (default state).

pi refreshes openrouter models from pi.dev's catalog mirror — which lacks
some models entirely (e.g. `stealth/*`). `/model-variant add` also accepts
plain suffixless ids and rescues them from OpenRouter's live catalog:
* `/model-variant add stealth/space-bunny-alpha` — works even though no
  amount of refreshing would ever surface it
* `/model-variant add z-ai/glm-5.3-flash:floor` — suffix variant

## Model Refresh
pi snapshots provider models once at startup. To pick up edits to
`~/.pi/agent/models.json` (or refreshed provider model lists) mid-session:
* `/model-refresh` — re-read models.json + refetch provider model lists
* `/model-refresh <provider> ...` — restrict to specific providers

All model commands have fuzzy argument autocompletion (same matcher as pi's
`/model`): `/model-variant add <tab>` completes openrouter base ids, typing
`:` completes suffixes (`:floor`, `:free`, ...), `/model-refresh <tab>`
completes provider ids.

Reports the before/after available-model count and any per-provider errors.
The current session model is unchanged; new models show up in `/model-web list`
and pi's picker immediately.

## Universal Toggles (`/mykyagent`)
Toggle any tool, skill, or agent feature on/off individually. The picker is **mode-aware**: it shows `[code]`, `[rp]`, or `[rp-creator]` in its title, hides tools the current mode cannot use at all (with a "(N hidden — unavailable in X mode)" note), and every tool flip lands on **that mode's own setting** — turning `bash` off in RP leaves code mode untouched. Features and skills stay global. `/mykyagent reset` clears everything across all modes.
* `/mykyagent` — Open interactive Settings picker (scroll with arrow keys, toggle with Enter/Space/arrows); the title carries `Profile:` and `Effort:`, a colored `N on · N off` count, green `✓ enabled` / red `✗ disabled` values, category glyphs (⚙ feature, 📚 skill, 🔧 tool, 📁 profile), and profile switch/save/new rows
* `/mykyagent status` — Print status summary of all tools, skills, and features
* `/mykyagent toggle <name>` — Flip a tool, skill, or feature on/off (e.g. `/mykyagent toggle bash`)
* `/mykyagent on <name>` / `/mykyagent off <name>` — Enable or disable explicitly (e.g. `/mykyagent off memory`, `/mykyagent off web-scraping`)
* `/mykyagent reset` — Re-enable all tools, skills, and features back to default (profiles are untouched)
* `/mykyagent profile ...` — Manage profiles without leaving the board: `list`, `new <name> [--default]`, `use <name>`, `save`, `delete <name>`, `rename <old> <new>`

**Toggleable categories:**
* **Tools**: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `web_search`, `web_fetch`, `memory` (read/write/edit/forget/list/search/rename/move), `mcp_connect`, `mcp_disconnect`, `mcp_list`, and any discovered MCP server tools. Bare `/mykyagent off memory` is the master feature; `/mykyagent off tool:memory` disables just the tool. The board lists `memory` and `mcp` once — as features: their feature row already gates the tools, so the `memory` tool and the `mcp_connect` / `mcp_disconnect` / `mcp_list` trio get no second row (same rule as `skill_read` under the skills master). Discovered MCP server tools are individual rows, and `/mykyagent off tool:mcp_connect` still reaches the tool directly.
* **Skills**: Master skills toggle (`skills`) and per-skill toggles (e.g. `web-scraping`).
* **Features**: `memory` (persistent index & tools), `persona` (tone styling in prompt), `tool_recovery` (think-tag tool call recovery — OPT-IN, off by default: `/mykyagent on tool_recovery`), `output_sanitizer` (progress bar/ticker cleaning), `web`, `mcp`, `effort` (work standard — OPT-IN, off by default: `/effort <level>` or `/mykyagent on effort`).
* **Platform-aware**: the board, status card and prompt gate only list tools this machine can run. pi ships a `powershell` definition on every platform, but it throws "only available on Windows" elsewhere — it is hidden off Windows and never activated, so its schema (~130 tokens/turn) stays out of context. Hidden-exposure tools are filtered too.

Saved to `~/.config/mykyagent/toggles.json` and persists across sessions.

## Web Killswitch
* `/web-toggle` — flip web tools on/off
* `/web-toggle off` — remove `web_search` + `web_fetch` from the agent
* `/web-toggle on` — re-enable
* `/web-toggle status` — show current state

Persisted in `~/.config/mykyagent/webkill.json`; survives restarts. When off,
the tools are removed from the active toolset and the system prompt, and the
model is told to answer from memory instead of attempting web lookups.

---

## MCP (agent-controlled session servers over pi native MCP)

pi owns transports, OAuth, retries, logging, and `/mcp`. MykyAgent adds the
bit pi lacks: the agent registers servers mid-chat itself.

* `mcp_connect` — register a session server via `pi.registerMcpServer`:
  stdio `{command, args?, env?, cwd?}` or HTTP `{url, headers?}`
  (legacy `{host, port, path?}` auto-migrates to `{url}`).
  Tools appear as `mcp__<server>__<tool>` once pi connects (background).
* `mcp_disconnect` — unregister a session server, forget its config.
* `mcp_list` — session servers + persisted configs + live pi servers.

Session servers persist in `~/.config/mykyagent/mcp.json` and re-register on
startup. pi's own `mcp.json` servers are managed via `/mcp`, not here.
Only servers the user asked for should ever be connected; MCP output
is treated as untrusted external content.

**Global killswitch (user-only):**
* `/mcp-toggle` — flip the whole adapter on/off
* `/mcp-toggle off` — hides every MCP tool from the model AND unregisters
  all session servers (pi's own `mcp.json` servers stay connected but hidden)
* `/mcp-toggle status` — current state

Persisted in `~/.config/mykyagent/mcpkill.json`; survives restarts.

Tests: `mcp.test.ts` (offline, stub pi) + `./run_mcp_smoke.sh` (offline,
stub pi). Live transport coverage belongs to pi itself.

---

## Web Search Architecture

The `web_search` / `web_fetch` tools drive `search_helper.py`, a PEP 723 script
run through `uv` (same idiom as the rest of the `llm` ecosystem — no shared venv,
no `requirements.txt`).

```
fan-out queries ──► multi-engine SERP ──► RRF fusion ──► domain priors
        │                                                        │
        └──► structured APIs (GitHub/Modrinth/PyPI/npm/Maven/Wikipedia/SO)
                                    │
                          relevance-ranked fetch
                                    │
                 BM25 + section-context extraction (once)
                                    │
              cross-page dedupe ──► bounded bundle ──► summariser
```

**Why it is built this way**

| Problem | Handling |
| --- | --- |
| Search engine throttling | Variants spread one query per engine (DuckDuckGo → Bing → Yahoo → Mojeek → Brave → Google), with failover, a per-run dead-backend cache, and a recovery sweep. |
| Wrong/fake versions & download links | Authoritative APIs are consulted first and rendered in a separate "Authoritative API Data" block the summariser is told to prefer (e.g. NeoForge is read from Maven metadata, not GitHub tags). |
| Low-quality SEO results | Hosting-company and tutorial-farm domains are penalised; official docs, wikis and GitHub are boosted; pages are re-ranked by actual query fit. |
| Token burn | Per-page budget (`MYKYAGENT_PAGE_BUDGET`, default 2200 chars), near-duplicate page collapsing, repeated-block removal across pages, page count capped at 3–4, and fallback dumps capped at 4k chars. |
| Error pages as "content" | Every response is validated for HTTP status and content type (this previously let 504/403 pages through as research). |
| Prompt injection from web text | All fetched text is fenced in `<<<UNTRUSTED_WEB_CONTENT>>>` markers and the summariser is instructed to treat it as data, never instructions. |
| Dead-end queries | If every search engine is unavailable, API providers still return verified results instead of an error. |
| Multi-hop research | The summariser itself declares insufficiency by emitting `FOLLOWUP: <query>`; the agent then runs one more research round seeded with the new query. No extra LLM call is spent detecting gaps, and the loop stops the moment a round yields no new URLs. Capped by `MYKYAGENT_MAX_HOPS` (default 2, max 4). |
| Navigational queries | When the query names its own source ("artificial analysis leaderboard"), the matching host is detected, its landing page is injected as a candidate, and it is boosted at *both* the candidate and page ranking stages. Only multi-word brand matches are trusted, so a generic word cannot hijack the query onto a squatter domain. |
| Recency queries | `new / latest / current / changelog / released` switches the cache to short TTLs (SERP 5 min, pages 15 min) and probes the site's `/changelog`, `/releases`, `/news`, `/updates`, `/blog` paths in parallel. A site's changelog carries the dates its landing page omits. |
| Missing requested field | If the user asked for dates/versions/scores and the fetched pages contain none, one escalation search runs automatically; if the field is still absent a `warnings` entry says so instead of quietly returning an incomplete answer. |
| Sources that disagree | When two URLs report different numbers for the same named entity, a conservative `conflicts` entry names the entity and the values. Requires two distinct values from two distinct sources in the same magnitude band, so it stays quiet on noise. |
| Enumerative queries | `list / top / compare / leaderboard` gives table blocks a separate character allowance, so whole tables survive without paying 3x for every page's prose. |

### `web_fetch`

`web_fetch` fetches one URL and always distils it. Behaviour worth knowing:

- **It reports what it actually gave you.** The tool result is prefixed with a
  metadata block naming the page title, any redirect target, and - critically -
  whether the content came from cache and how old it is. A 24h page cache that
  silently serves yesterday's copy for "check this page" is worse than no cache.
- **`fresh: true` bypasses the cache read** (it still refreshes the entry), so
  the age report is actionable rather than just informative.
- **Long pages need a `query`.** With a query, blocks are BM25-ranked against it
  at `MYKYAGENT_PAGE_BUDGET`. With only a URL there is no relevance signal, so the
  tool keeps whole blocks from the top up to `MYKYAGENT_NO_QUERY_BUDGET`, which is
  larger because the model explicitly asked for that page.
- **Charset handling is explicit.** `requests` reports ISO-8859-1 for `text/html`
  with no charset parameter (the RFC 2616 default), which silently mojibaked every
  page declaring its charset only in `<meta>`. Decoding now consults, in order: BOM,
  HTTP header, `<meta charset>`/`http-equiv`, strict UTF-8, Latin-1.
- PDFs, JSON, and plain text (`text/*`, bare `application/octet-stream` with a
  text-like extension) are handled as first-class content types.

### Query classes

The pipeline deliberately handles four question shapes differently. The first three
were invisible to the original test suite and were added after a real failure:

| Class | Trigger | Behaviour |
| --- | --- | --- |
| Explanatory | default | Normal fan-out, RRF fusion, domain priors. |
| Navigational | query names a site | Resolve to that host, inject and boost it. |
| Recency | `new`, `latest`, `changelog` | Fresh cache TTLs + `/changelog` probing. |
| Enumerative | `list`, `compare`, `leaderboard` | Table blocks get their own budget. |

### Cost

Per-page budget is the main token lever, and the browser pass is skipped when the
plain fetches already contain the fields the user asked for. Measured on a
recency + navigational query, before and after the last round of fixes:

| | tokens | wall time | first source |
| --- | --- | --- | --- |
| before | ~7750 | 66 s | a GitHub mirror |
| after | ~1500 | 8 s | `artificialanalysis.ai/changelog` |

`timings` is returned in every payload, so regressions in where time is spent are
visible instead of guessed at.

### Multi-hop loop

Implemented in `search_hops.ts` (kept free of the pi runtime so it is unit-testable).
The contract:

1. Round 1 researches the query; the summariser may end its answer with `FOLLOWUP: <query>`.
2. If, and only if, that marker is present **and** the hop budget allows, a second research
   round runs on the new query.
3. Only pages with URLs not already seen are passed forward — no paying twice for the same content.
4. The `FOLLOWUP:` line is a control channel and is stripped from the user-visible answer.

It stops on: no marker, budget exhausted, a repeated follow-up query, or a round with zero new URLs.

Run `./run_tests.sh` for the full offline suite: 22 control-flow assertions in
`search_hops.test.ts` plus 26 intent/field/nav/conflict assertions in
`search_helper.py unit`. No network required.

### On cross-encoder rerankers (measured, not adopted)

A `bge-reranker-base` / `ms-marco-MiniLM-L-6-v2` ONNX cross-encoder was benchmarked and is
**not** used. Measured on labelled candidates from real searches:

| method | P@3 (page selection) | nDCG@5 |
| --- | --- | --- |
| BM25 lexical | 0.000 | 0.146 |
| **current: BM25 + domain priors** | **1.000** | **0.869** |
| bge-reranker-base | 0.000 | 0.131 |
| ms-marco-MiniLM-L-6-v2 (quantised) | 0.543 (block level) | block nDCG 0.543 |

Rerankers measure *topical relevance*. SEO spam is topically perfect —
`unanswered.io/guide/how-to-make-minecraft-server-faster` contains the query verbatim — so a
cross-encoder ranks it first. The failure mode here is *authority*, which domain priors handle
and a reranker cannot learn. Cost if ever revisited: `onnxruntime`, `tokenizers`,
`huggingface-hub`, `numpy` plus a 23 MB (fast, 3 ms/pair) or 279 MB (good, 19 ms/pair) model file.

### Modes

```bash
uv run search_helper.py search   "query"            # one SERP, fused + cached
uv run search_helper.py fetch    "URL" [focus]      # one page -> distilled markdown
uv run search_helper.py research "query"            # full pipeline (used by the agent)
uv run search_helper.py unit     x                  # offline heuristic tests (no network)
uv run search_helper.py selftest x                  # live end-to-end harness (network)
```

### Environment knobs

| Variable | Default | Effect |
| --- | --- | --- |
| `MYKYAGENT_SEARCH_DEADLINE` | `75` | Hard internal seconds budget; always emits JSON |
| `MYKYAGENT_MAX_HOPS` | `2` | Extra research rounds (0 disables, max 4) |
| `MYKYAGENT_TABLE_EXTRA` | `2600` | Extra chars allowed for table blocks on enumerative queries |
| `MYKYAGENT_PAGE_BUDGET` | `2200` | Chars of extracted text per page (main token lever) |
| `MYKYAGENT_NO_QUERY_BUDGET` | `4000` | Budget when there is no query to rank blocks against |
| `MYKYAGENT_JSON_BUDGET` | `6000` | Cap on a JSON API response passed through verbatim |
| `MYKYAGENT_NO_BROWSER` | unset | `1` disables Playwright entirely |
| `MYKYAGENT_NO_APIS` | unset | `1` disables structured API providers |
| `MYKYAGENT_CACHE_DIR` | `~/.cache/mykyagent` | SQLite cache location (SERP 1h, pages 24h) |
| `MYKYAGENT_DEBUG` | unset | `1` prints pipeline progress to stderr |

## Persistent Memory

Memory is stored as one markdown file per topic under `~/.config/mykyagent/memory/`:

```markdown
---
summary: search_helper.py architecture - engines, APIs, query classes, knobs
updated: 2026-09-14
---

...the full body, loaded only on demand...
```

**Only the `summary` lines reach the system prompt.** They are injected as a small
index, hard-capped by `MYKYAGENT_MEMORY_INDEX_CHARS`, and the model is told explicitly
that bodies are not loaded:

```
## Persistent Memory (index only - bodies are NOT loaded)
Call `memory` with action `read` and the exact topic name when one becomes relevant.
- minecraft_server_setup: MYKYpack NeoForge 1.21.1 server - paths, JVM flags...
- mykyagent_search: search_helper.py architecture - engines, APIs, knobs...
```

Bodies are fetched with `memory` (action `read`) only when a topic becomes relevant. This keeps
the per-turn prompt cost roughly constant as knowledge accumulates (~140 tokens for
three topics holding ~7KB of notes), and keeps model-authored prose out of the
highest-trust region of the context.

| Tool | Purpose |
| --- | --- |
| `memory` + `action: "read"` | load one topic body by name |
| `memory` + `action: "write"` | create/update a topic (`name`, one-line `summary`, `body`) |
| `memory` + `action: "forget"` | delete a topic that is outdated or wrong |
| `memory` + `action: "list"` | all topics with size and last-updated date |

Topic names resolve loosely, so `"Proj Alpha"` finds `proj_alpha`. Summaries are
forced to a single line and a topic name can never escape the memory root.

An older flat `~/.config/mykyagent/memory.json` is imported once on startup and then
renamed to `memory.json.migrated`.

| Variable | Default | Effect |
| --- | --- | --- |
| `MYKYAGENT_MEMORY_DIR` | `~/.config/mykyagent/memory` | Store location |
| `MYKYAGENT_MEMORY_INDEX_CHARS` | `1800` | Cap on the always-injected index |
| `MYKYAGENT_MEMORY_BODY_CHARS` | `12000` | Cap on a single topic body |

### Why not embeddings / RAG for memory

Deliberately rejected. With only one-line summaries to match against, the failure mode
is **scoping**, not similarity ranking - a per-topic index scoped by name solves it
outright. Embeddings would add `onnxruntime` plus a 100-400MB model to replace a
directory listing. Do not re-litigate without new evidence.

## Background Tasks

The plain `bash` tool blocks the agent's whole turn, and a long build/download
would tie it up while progress spam floods the context. Background tasks invert
that: the command runs detached and outlives the tool call, output goes to a
log file, and the agent checks back with bounded reads.

| Tool | Purpose |
| --- | --- |
| `task_start` | spawn a command detached, return id immediately (max 3 live — serial discipline) |
| `task_output` | NEW log bytes since last read (cursor-based, no re-read cost) |
| `task_wait` | block up to N ms for fresh output or exit (replaces guess-sleeps) |
| `task_stop` | SIGTERM, then SIGKILL after 3s |
| `task_list` | list tracked tasks (same as `/tasks`) |

Design notes:

- **Cursor-based polls**: each read advances a cursor; re-polls return only new
  bytes (4KB cap). Watching a build costs tokens once, not every poll.
- **Detach + reattach**: logs/cursors live in `MYKYAGENT_TASKS_DIR`, so state
  survives restarts; dead processes are detected via pid liveness.
- **Exit settle**: `task_wait` yields a tick before reporting, so a
  just-finished process isn't misreported as still running.
- **Serial cap**: at most 3 live tasks; starting beyond that errors instead of
  spawning a fleet.

In-chat: `/tasks` lists all tasks; `/tasks clear` drops finished ones (or `/tasks clear <id>` for a single one).

| Variable | Default | Effect |
| --- | --- | --- |
| `MYKYAGENT_TASKS_DIR` | `~/.config/mykyagent/tasks` | Task metadata/log/cursor location |

## RP Harness (Modes, Characters, Lorebooks)

MykyAgent runs as a tri-mode harness. Samplers are never touched — mode switching only changes the system prompt, the active toolset, and the guard rules.

### Modes

| Command | Mode | Behavior |
| --- | --- | --- |
| `/mode code` | Software engineering (default) | Caveman/engineering prompt, all dev tools |
| `/mode rp` | Roleplay | Character card prompt, coding tools **off**, RPG tools on |
| `/mode rp-creator` | Story studio | Card architect prompt, creator + dev tools |

`/mode` with no args opens an interactive picker. The persisted mode lives in `~/.config/mykyagent/mode.json`. The `rp` feature toggle (`/mykyagent off rp`) is the master killswitch: when off, everything behaves as code mode regardless of the stored mode.

### Character Cards (Character Card V2 / Tavern-compatible)

Cards are JSON in `~/.config/mykyagent/characters/<slug>.json` with fields `name`, `description`, `personality`, `scenario`, `first_message`, `mes_example`, optional `system_prompt`/`tags`/`lorebook`/`alternate_greetings[]`. `{{char}}`/`{{user}}` placeholders are substituted at render time. Only `name` is required — every other field is optional and simply omitted from the prompt when absent (real-world cards often ship without `scenario` or `personality`); validation reports the gaps as warnings. Set your `{{user}}` name once with `/mode user <name>` (default "User").

| Command | Effect |
| --- | --- |
| `/character` or `/rp` | Interactive picker (seeds bundled starters: evelyn, narrator, tutor-ada on first use) |
| `/character load <name>` or `/character <name>` or `/rp <name>` | Activate a card (auto-switches to `rp` mode, prints the greeting) |
| `/character list` | Cards with token estimates |
| `/character greeting [n]` | Re-send the character's opening message (`n` picks an alternate greeting; also auto-reposted on the first turn of any fresh session, since `/new`/`/clear` wipe the transcript) |
| `/character import <path\|url>` | Import a `.png` (chara/ccv3 tEXt chunk) or `.json` card from a local path or URL |
| `/character delete <name>` | Delete the card file (keeps game state + memories; run `/character reset` first for a full wipe) |
| `/character unload` | Clear character, return to code mode |
| `/characters [slug]` | Management board: load, greeting, duplicate, rename, export to file, delete, or full nuke (card + memories + state) |

**Import** is SillyTavern-compatible: handles V1 flat cards (`first_mes`, `creatorcomment`), V2/V3 nested `{ spec, data }` payloads (base64 in the PNG `chara`/`ccv3` chunk — V3 preferred when both exist — including the UTF-16LE legacy encoding). `alternate_greetings` are preserved (up to 10; use `/character greeting <n>`); an embedded `character_book` is auto-converted to a lorebook `<slug>-book` and linked via `card.lorebook` (or the card's existing `lorebook` slug); `extensions` are still dropped with a warning (samplers live on the server/orchestrator, never in cards). Runs the same validation as `character_save`. Import does not auto-load — follow with `/character load <slug>`. The agent can also do it for you: "import the card at ~/Downloads/x.png" in creator mode just calls the same machinery via file reading + `character_save`.

In `rp` mode the system prompt is rebuilt each turn as structured XML (`<character>`, `<scenario>`, `<dialogue_examples>`) that small local models follow well.

### Per-Character Memory

Agent memory is one global store in `~/.config/mykyagent/memory/`, but in `rp` mode with a loaded character it is **namespaced**: writes land in `char-<slug>-<topic>` files, the prompt index and `memory` (action `list`) show only that character's topics, and `memory` (action `read`) resolves the character's topics first (global topics remain readable by exact name for OOC questions). Switching characters or unloading switches namespaces automatically; `code` and `rp-creator` modes always see the global store.

Manage it with the `/memories [all|<query>]` browser (read, rename, move between global and character namespaces, delete) and the `memory` tool actions `edit` (replace/append), `rename`, `move`, and `search` (substring over names, summaries, and bodies) — all namespace-aware, so the agent can tidy up in chat too.

### RP-Creator Studio

`/mode rp-creator` turns the agent into a character architect with dedicated tools:

- `character_save(slug, card)` / `character_read(slug)` / `character_delete(slug)` / `character_duplicate(slug, name)` / `character_rename(slug, name)` — card CRUD
- `lorebook_save(slug, entries)` / `lorebook_read(slug)` / `lorebook_list()` / `lorebook_delete(slug)` — world info files in `~/.config/mykyagent/lore/`
- `card_audit(slug)` — token budget, `{{user}}`/`{{char}}` presence, missing greeting, lorebook trigger overlaps + size

Workflows: `/rp-creator new` (interactive interview), `/rp-creator card <concept>`, `/rp-creator lore <world>`, `/rp-creator audit <slug>`. Post-session evolution: switch to creator mode and describe what happened ("Update Evelyn: she now trusts the user...").

### Auto-Lorebook & Author's Note

- **Lorebook**: each turn, the user's message is scanned for entry `keys`; matches are injected as an `<active_lore>` block for that turn only (budget: top ~10 matches, ~500 tokens — lowest priority drops first). Books load from the character's `lorebook` reference plus a global `default` book. Manage with `/lore [list | read <slug> | delete <slug>]`. Toggle: `/mykyagent toggle lorebook`.
- **Author's Note**: `/an <text>` sets a steering block, `/an depth <n>` stores insertion depth (default 1; v1 always appends at the prompt tail — depth is kept for forward-compat), `/an clear` removes it, `/an show` displays it. Toggle: `/mykyagent toggle authors_note`.
- **OOC**: start a line with `(OOC`, `/ooc`, or `[OOC`, or use `/ooc <message>` — the next reply answers as the assistant, then the scene resumes.

### Ghost Whisperer (`/ghost`, `/gh`)

Blank-brain rescue: `/ghost` drafts **your** next message in your voice, fitting the scene and character — take it, steal from it, or abort and write manually. Add a rough steer and it polishes instead of invents: `/ghost i do as im told`. Identity-guarded: the prompt denies the character's identity (`You are NOT Evelyn`), scene history uses real names, a character-voiced draft gets one stern retry, and a twice-leaking draft is shown flagged — never sneaked into your mouth. Flow per call: draft shown → **send** (posted as your message) / **again** (regenerate, up to 3) / **abort**. A status-bar lantern (*Ghost is listening…* / *whispering again…*) burns while it drafts and goes out the moment the draft lands. Headless (no picker UI): the draft is printed for manual copy. Uses your conversation's own model via pi's registry first, then direct HTTP as fallback for OpenAI-compatible endpoints only (llama-server/OpenRouter, like web distillation; max ~256 tokens, warmer temperature for creative writing). Providers that don't speak raw HTTP (google, anthropic, azure, bedrock, vertex) are registry-only — the ghost never sends them raw requests. Accepts text and thinking-block replies; failures report the true cause instead of a bare empty message.

### Session Brief (`/brief`, alias `/tags`)

One description, in your own words, of what this session is about — the replacement for the old tint list. `/brief porting the A155F kernel patch, C only, skip the hand-holding` or `/brief slow-burn harbour heist, Vex POV, keep replies short`. It lands in the prompt in **code and RP alike**, framed as context: follow it where it applies, but the current message, the character and the persona win on conflict. Zero tax when empty; stored up to 2000 chars, clipped to 600 in the prompt. Bare `/brief` shows it, `/brief clear` removes it, master toggle `/mykyagent toggle brief`. Old `/tags add noir, terse` was guessed at by the model; a sentence it can read is the same tokens and no guessing.

### Narrative Dials (`/style`)

WBU-inspired structure without the bloat: 23 dials (mode, momentum, tone, length, density, rhythm, figurative, tense, pov, distance, showtell, dialogue, depth, speech, heat, intimacy, profanity, combat, consequences, change, vocab, volatility, thoughts), each with fixed validated levels — **every one unset by default**, unset dials cost zero prompt tax. Set ones compile into one tight rules line (`/style tense past`, `/style pov 3rd`, `/style dialogue sparse`). Manage with `/style [list | clear | <dial> <level> | clear <dial>]`; master toggle `/mykyagent toggle style`. Bare `/style` opens an interactive dial-board like `/mykyagent`: master switch on top, one row per dial — **→ steps a level up, ← steps down**, Enter/Space cycles, **c disables the dial**, Esc closes. (Custom tones still via `/style tone <...>`.) Every dial carries a manual: `/style <dial>` (e.g. `/style heat`) explains what it does, lists its levels with their effects, and shows its current value. the session brief (`/brief`) stays for what the session is about; `/style` is the machinery models can actually obey.

### RPG Tools

Available in `rp` mode (toggle: `/mykyagent toggle rpg_tools`):

- `dice_roll(spec="2d6+3")` — crypto-RNG dice: `d20`, `2d6+3`, `4dF`, `2d20kh1`
- `game_state(action="set", key="inventory.gold", value=150)` — persistent dotted-key state per campaign in `~/.config/mykyagent/gamestate/`
- `advance_time(hours=4)` — in-world clock with day/night phases

## Tests

### Offline - `./run_tests.sh`

Everything here runs without a network. The suites are TypeScript, so the runner
bundles each one with **esbuild** first; it looks in `node_modules/.bin`, then
`$PI_DIR/node_modules/@esbuild`, then `PATH`. If it finds none it prints
`SKIP: esbuild not found` and exits 0, which is easy to mistake for a pass — install
it once with `npm i -g esbuild` (or `npm i -g esbuild --prefix ~/.local` to keep it
user-level) before trusting a green run:

| Suite | Assertions | Covers |
| --- | --- | --- |
| `rp.test.ts` | 90 | mode persistence/gating, card validation/rendering, lorebook scanning, author's note, dice/state/time, card audit |
| `rp_wiring.test.ts` | 59 | registration, mode-gated toolset, RP/creator prompt dispatch, cross-mode card flow, fresh-session greeting, per-mode tools |
| `read.test.ts` | 6 | vision blocks for capable models, server-side description fallback, honest errors, oversize guard, avif autoconvert |
| `brief.test.ts` | 21 | session brief store limits, prompt block, toggle gating, legacy tags migration |
| `manage.test.ts` | 32 | character duplicate/rename, memory edit/rename/move/search, tools, /characters + /memories board flows |
| `personas.test.ts` | 50 | key slugs, json/md/txt loading, extension precedence, shadowing + restore, save/delete, broken/oversized file skips, active-persona resolution |
| `effort.test.ts` | 51 | default high, stale-value handling, level validation + persistence, per-message prefix, RP quiet mode, per-level blocks, feature gating, card |
| `style.test.ts` | 38 | all-off defaults, level validation, freeform tone, persistence filter, prompt block, toggle gating, picker rows + apply, per-dial manuals + explainer, WBU gap dials, intimacy/profanity, Esc-crash regression |
| `ghost.test.ts` | 28 | ghost draft cleanup, named history, hint pass-through, Send/Abort flow, thinking-only + HTTP fallback + error cause + model-leak guards + ctx.model + char-voice guard + status lantern |
| `memory.test.ts` | 34 | slug/path safety, caps, index, migration, injection guard |
| `background_tasks.test.ts` | 31 | real-process lifecycle: start returns before completion, exit markers, kill, bounded tails, clean |
| `search_hops.test.ts` | 22 | multi-hop control flow, `FOLLOWUP` parsing |
| `search_helper.py unit` | 51 | charset decoding, title extraction, block truncation, intent, nav, fields, conflicts |

```
ALL SUITES PASSED
```

### End-to-end - `./run_e2e.sh`

Drives the **real registered tools** through the real helper against a real model.
This is the layer unit tests cannot reach: that the handlers are wired correctly,
that the helper is invoked with the right arguments, and that a model can turn the
returned bundle into a usable answer.

```bash
MYKYAGENT_BASE_URL=http://127.0.0.1:8080/v1 MYKYAGENT_API_KEY=<your-key> \
    ./run_e2e.sh
```

The script skips cleanly if the endpoint is unreachable or esbuild is missing. It
starts a local fixture server (a page with a title, non-ASCII text, and no charset
in its HTTP header - the exact case that used to mojibake) and uses a unique URL
per run so the cold-cache assertion is genuinely cold.

It **preflights the credentials** and aborts if the endpoint rejects them. Without
that check the suite passes even when every distillation sub-call is rejected,
because the tools fall back to dumping raw text - so it would be testing the
fallback path while claiming to test the model path.

Assertions target the **tool's own strings** (the metadata lines it generates)
rather than model output, which is paraphrased and non-deterministic.

| Variable | Effect |
| --- | --- |
| `MYKYAGENT_BASE_URL` | OpenAI-compatible endpoint (required, else the suite skips) |
| `MYKYAGENT_API_KEY` | bearer token. Falls back to `API_KEY`, `OPENAI_API_KEY`, then `providers["llama-local"].apiKey` in `~/.pi/agent/models.json`. There is deliberately no hardcoded default: a missing key produces an explicit 401 message naming the ways to set it. |
| `MYKYAGENT_E2E_SEARCH=1` | also run the live `web_search` check (slow, network) |

`typebox_stub.ts` stands in for `@sinclair/typebox` when bundling the extension
standalone: pi resolves the real package through its own loader aliases. Only the
schema helpers are stubbed, so the code paths exercised are the real ones.

```
13 passed, 0 failed
```
