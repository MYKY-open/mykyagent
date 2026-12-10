/**
 * Offline unit tests for the persona store: user-defined personas on disk
 * (json/md/txt), shadowing, validation of broken files, save/delete, and the
 * active-persona resolution that decides which voice reaches the system prompt.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "mykyagent-personas-"));
const PERSONAS_DIR = join(DIR, "personas");
process.env.MYKYAGENT_PERSONAS_DIR = PERSONAS_DIR;

let pass = 0,
  fail = 0;
const t = (name: string, ok: boolean, extra = "") => {
  if (ok) {
    pass++;
    console.log(` PASS  ${name}`);
  } else {
    fail++;
    console.log(` FAIL  ${name} ${extra}`);
  }
};
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

const P = await import("./personas.ts");

const write = (name: string, value: unknown) =>
  writeFileSync(join(PERSONAS_DIR, name), typeof value === "string" ? value : JSON.stringify(value, null, 2), "utf-8");
const rm = (name: string) => {
  try {
    rmSync(join(PERSONAS_DIR, name), { force: true });
  } catch {}
};
const reset = () => {
  mkdirSync(PERSONAS_DIR, { recursive: true });
  for (const f of ["salty.json", "salty.md", "salty.txt", "senior.json", "qa.json", "huge.json", "broken.json", "empty.json", "arr.json", "my-voice.txt", "night-shift.json"]) {
    rm(f);
  }
};

// --- keys -------------------------------------------------------------------
t("slug from a display name", P.slugifyPersonaKey("Salty Keeper") === "salty-keeper");
t("slug strips punctuation", P.slugifyPersonaKey("  Voice: ORNERY!!  ") === "voice-ornery");
t("slug cannot escape the directory", !P.slugifyPersonaKey("../../etc/passwd").includes("/"));
t("slug rejects nothing-usable", P.slugifyPersonaKey("!!!") === "" && P.slugifyPersonaKey("   ") === "");
t("slug is capped", P.slugifyPersonaKey("k".repeat(80)).length === P.PERSONA_KEY_MAX);
t("slug is stable on already-valid keys", P.slugifyPersonaKey("qa") === "qa" && P.slugifyPersonaKey("my_voice-2") === "my_voice-2");

// --- missing directory ------------------------------------------------------
t("missing personas dir is empty, not fatal", (() => {
  const load = P.loadCustomPersonas();
  return Object.keys(load.personas).length === 0 && load.skipped.length === 0;
})());
t("built-ins present without any custom files", Object.keys(P.allPersonas()).length === Object.keys(P.PERSONAS).length);

// --- json cards -------------------------------------------------------------
reset();
write("salty.json", { label: "Salty Keeper", desc: "Old sea dog.", prompt: "You are SALTY." });
{
  const all = P.allPersonas();
  t("json persona loads", all.salty?.prompt === "You are SALTY.");
  t("json persona keeps its label", all.salty?.label === "Salty Keeper");
  t("json persona is marked custom", all.salty?.custom === true);
  t("built-ins are not marked custom", all.qa?.custom !== true);
}
write("my-voice.txt", "You are VOICE-FROM-TXT.");
{
  const all = P.allPersonas();
  t("txt persona: whole file is the prompt", all["my-voice"]?.prompt === "You are VOICE-FROM-TXT.");
  t("txt persona labels itself with its key", all["my-voice"]?.label === "my-voice");
  t("txt persona gets a derived desc", (all["my-voice"]?.desc || "").includes("VOICE-FROM-TXT"));
}
write("salty.md", "# Sea Dog\n\nYou are MD-SALTY.");
{
  t("md wins over txt, json wins over md", P.allPersonas().salty?.prompt === "You are SALTY.");
  rm("salty.json");
  const md = P.allPersonas().salty;
  t("md persona parses '# Label'", md?.label === "Sea Dog" && md?.prompt === "You are MD-SALTY.");
  write("salty.txt", "You are TXT-SALTY.");
  t("md beats txt for the same key", P.allPersonas().salty?.prompt === "You are MD-SALTY.");
}

// --- broken files never crash ----------------------------------------------
reset();
write("broken.json", "{ not json");
write("empty.json", { label: "Empty", prompt: "   " });
write("arr.json", [1, 2, 3]);
write("huge.json", { prompt: "x".repeat(P.PERSONA_PROMPT_MAX + 1) });
write(".hidden.json", { prompt: "hidden" });
write("notes.yaml", { prompt: "wrong extension" });
{
  const load = P.loadCustomPersonas();
  const reasons = Object.fromEntries(load.skipped.map((s) => [s.file, s.reason]));
  t("broken json skipped with reason", (reasons["broken.json"] || "").includes("invalid JSON"), JSON.stringify(reasons));
  t("empty prompt skipped", (reasons["empty.json"] || "").includes("empty"));
  t("non-object json skipped", (reasons["arr.json"] || "").includes("JSON object"));
  t("oversized prompt skipped and reports its size", (reasons["huge.json"] || "").includes(String(P.PERSONA_PROMPT_MAX + 1)));
  t("dotfiles ignored", !(".hidden.json" in reasons) && !load.personas.hidden);
  t("foreign extensions ignored", !("notes.yaml" in reasons) && !load.personas.notes);
  t("no persona leaked from the broken batch", Object.keys(load.personas).length === 0);
  t("built-ins still resolve", P.allPersonas().caveman.prompt.includes("Caveman"));
}
// prompt exactly at the cap is allowed
write("huge.json", { prompt: "y".repeat(P.PERSONA_PROMPT_MAX) });
t("prompt at the cap is accepted", P.loadCustomPersonas().personas.huge?.prompt.length === P.PERSONA_PROMPT_MAX);
reset();

// --- shadowing a built-in ---------------------------------------------------
write("senior.json", { prompt: "SENIOR-OVERRIDE." });
t("user key shadows the built-in", P.allPersonas().senior?.prompt === "SENIOR-OVERRIDE.");
t("shadowed built-in still has a label", !!P.allPersonas().senior?.label);
{
  const removed = P.deleteCustomPersona("senior");
  t("delete removes the file", removed.length === 1 && removed[0].endsWith("senior.json"));
  t("delete restores the built-in", P.allPersonas().senior?.prompt.includes("Senior Staff Engineer"));
  t("delete of an unknown key is a no-op", P.deleteCustomPersona("nope").length === 0);
  t("delete of a built-in without a file is a no-op", P.deleteCustomPersona("qa").length === 0 && !!P.PERSONAS.qa);
}

// --- save -------------------------------------------------------------------
{
  const saved = P.saveCustomPersona("Night Shift", "  You are NIGHT-SHIFT.  ");
  t("save writes a slugged file", saved.key === "night-shift" && readFileSync(saved.path, "utf-8").includes("NIGHT-SHIFT"));
  const back = P.allPersonas()["night-shift"];
  t("saved persona round-trips", back?.prompt === "You are NIGHT-SHIFT." && back?.custom === true);
  t("save keeps a built-in's label when reusing its key", P.saveCustomPersona("qa", "QA MINE.").key === "qa" && P.allPersonas().qa.label.includes("QA"));
  P.saveCustomPersona("qa", "QA MINE 2.");
  t("save overwrites an existing custom file", P.allPersonas().qa.prompt === "QA MINE 2.");
  P.deleteCustomPersona("qa");
  t("dropping the file brings the built-in back", P.allPersonas().qa.prompt.includes("QA test engineer"));
  t("save rejects a key with no letters", throws(() => P.saveCustomPersona("!!!", "x")));
  t("save rejects an empty prompt", throws(() => P.saveCustomPersona("ok", "   ")));
  t("save rejects an oversized prompt", throws(() => P.saveCustomPersona("ok", "x".repeat(P.PERSONA_PROMPT_MAX + 1))));
  P.saveCustomPersona("night-shift", "night", { label: "Night Shift", desc: "Quiet voice." });
  t("explicit label/desc are stored", P.allPersonas()["night-shift"].label === "Night Shift" && P.allPersonas()["night-shift"].desc === "Quiet voice.");
}

// --- active persona resolution ---------------------------------------------
{
  const builtin = P.resolveActivePersona({ current: "qa" });
  t("builtin key resolves", builtin.key === "qa" && builtin.prompt.includes("QA test engineer"));
  const mine = P.resolveActivePersona({ current: "night-shift" });
  t("custom key resolves", mine.key === "night-shift" && mine.label === "Night Shift" && mine.custom === true);
  const inline = P.resolveActivePersona({ current: "custom", customPrompt: "  You are INLINE.  " });
  t("inline custom prompt resolves", inline.key === "custom" && inline.prompt === "You are INLINE." && inline.custom === true);
  t("inline prompt outranks the key when the key is unknown", P.resolveActivePersona({ current: "gone", customPrompt: "INLINE-2" }).prompt === "INLINE-2");
  const dead = P.resolveActivePersona({ current: "gone" });
  t("unknown key falls back to caveman", dead.key === "caveman" && dead.prompt.includes("Caveman"));
  t("empty config falls back to caveman", P.resolveActivePersona({}).key === "caveman");
  t("custom without a prompt falls back to caveman", P.resolveActivePersona({ current: "custom", customPrompt: "  " }).key === "caveman");
  const delKey = P.resolveActivePersona({ current: "night-shift" });
  P.deleteCustomPersona("night-shift");
  t("deleted persona key falls back to caveman", P.resolveActivePersona({ current: delKey.key }).key === "caveman");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
