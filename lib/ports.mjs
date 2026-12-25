// What a plugin says about its own ports, and the skill names every host accepts.
//
// A plugin may ship `ports.json` at its root. Claude Code ignores the file;
// this converter reads it, so a plugin author states once what every port
// needs instead of repeating flags on each command line:
//
//   {
//     "internalPrefix": "hv-",
//     "exclude": ["add-routine", "_create-routine"],
//     "verbatim": ["scripts/lib/for-generated-plugins.mjs", "blueprint/"],
//     "excludeHooks": ["|| echo"]
//   }
//
// `exclude` is either a list (every target) or an object keyed by target:
// { "codex": [...], "opencode": [...] }. Options given to the API or the CLI
// are added to the file (exclusions) or win over it (prefix, keeping names).

export const PORTS_FILE = "ports.json";

/** The skill names Codex's validator and OpenCode's loader both document:
 *  lowercase letters and digits, single hyphens, no hyphen at either end. */
export const STRICT_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME = 64;

/** The parsed `ports.json` of a plugin given as files, or null. */
export function readPortsConfig(files) {
  const f = files.find((x) => x.path === PORTS_FILE);
  if (!f || typeof f.content !== "string") return null;
  let raw;
  try {
    raw = JSON.parse(f.content);
  } catch (e) {
    throw new Error(`${PORTS_FILE}: invalid JSON (${e.message})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${PORTS_FILE}: expected a JSON object`);
  if (raw.internalPrefix !== undefined && typeof raw.internalPrefix !== "string") throw new Error(`${PORTS_FILE}: "internalPrefix" must be a string`);
  return raw;
}

/**
 * THE HOOKS ONLY A PORT CARRIES ("hooks" in ports.json, the shape of
 * hooks/hooks.json: { "hooks": { "<event>": [ { "matcher"?, "hooks": [...] } ] } },
 * or its inner object of events). A plugin may need a hook on another host
 * that would be useless, and paid for at every action, in Claude Code: one
 * that does there what Claude Code's own settings do. Those entries are added
 * to the plugin's own hooks in every port, after them, and never in Claude
 * Code, which reads hooks/hooks.json and ignores ports.json.
 * @returns {object|null} the hooks of the port: the plugin's own, with the port's added
 */
export function portHooks(hooks, config, target) {
  const kept = withoutExcludedHooks(hooks, config, target);
  const extra = config?.hooks;
  if (extra === undefined || extra === null) return kept;
  hooks = kept;
  if (typeof extra !== "object" || Array.isArray(extra)) throw new Error(`${PORTS_FILE}: "hooks" must be an object shaped like hooks/hooks.json`);
  const events = extra.hooks && typeof extra.hooks === "object" && !Array.isArray(extra.hooks) ? extra.hooks : extra;
  const merged = hooks ? structuredClone(hooks) : { hooks: {} };
  merged.hooks ??= {};
  for (const [event, entries] of Object.entries(events)) {
    if (!Array.isArray(entries) || entries.some((e) => !e || typeof e !== "object" || !Array.isArray(e.hooks))) {
      throw new Error(`${PORTS_FILE}: "hooks.${event}" must be a list of { "matcher"?, "hooks": [...] } as in hooks/hooks.json`);
    }
    merged.hooks[event] = [...(merged.hooks[event] ?? []), ...structuredClone(entries)];
  }
  return merged;
}

/**
 * THE HOOKS A PORT LEAVES OUT ("excludeHooks" in ports.json: a list for every
 * target, or lists keyed by target). Each entry is a piece of text; a command
 * hook whose command holds it is not ported. For a hook that only makes sense
 * in Claude Code: typically a line written for a POSIX shell, which the hosts
 * that run hooks through cmd.exe on Windows misread (a `cmd || echo "..."`
 * fallback then speaks at every session). Without a target, nothing is left out.
 */
export function excludedHooksFor(config, target) {
  const ex = config?.excludeHooks;
  if (ex === undefined || ex === null || !target) return [];
  const list = Array.isArray(ex) ? ex : typeof ex === "object" ? ex[target] ?? [] : null;
  if (!Array.isArray(list) || list.some((n) => typeof n !== "string" || !n)) {
    throw new Error(`${PORTS_FILE}: "excludeHooks" must be a list of texts found in the commands to leave out, or an object of lists keyed by target`);
  }
  return list;
}

function withoutExcludedHooks(hooks, config, target) {
  const pieces = excludedHooksFor(config, target);
  if (!pieces.length || !hooks?.hooks) return hooks;
  const out = structuredClone(hooks);
  for (const [event, entries] of Object.entries(out.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (Array.isArray(entry?.hooks)) entry.hooks = entry.hooks.filter((h) => !(typeof h?.command === "string" && pieces.some((p) => h.command.includes(p))));
    }
    out.hooks[event] = entries.filter((entry) => !Array.isArray(entry?.hooks) || entry.hooks.length);
    if (!out.hooks[event].length) delete out.hooks[event];
  }
  return out;
}

/**
 * THE FILES A PORT CARRIES AS THEY ARE ("verbatim" in ports.json: paths
 * relative to the plugin root; one ending with "/" is a folder). No anchor,
 * no rules file name, no skill name is rewritten in them, and nothing is
 * reported about them. For a plugin that builds other Claude Code plugins:
 * what it writes into them must reach them in Claude Code's own terms,
 * whatever the host the plugin itself was ported to.
 * @returns {(rel: string) => boolean}
 */
export function verbatimMatcher(config) {
  const list = config?.verbatim;
  if (list === undefined || list === null) return () => false;
  if (!Array.isArray(list) || list.some((n) => typeof n !== "string" || !n)) {
    throw new Error(`${PORTS_FILE}: "verbatim" must be a list of paths relative to the plugin root (a folder ends with "/")`);
  }
  const norm = list.map((p) => p.replace(/\\/g, "/").replace(/^\.?\/+/, ""));
  return (rel) => norm.some((p) => (p.endsWith("/") ? rel.startsWith(p) : rel === p));
}

/**
 * THE TEXTS A PORT NEVER REWRITES ("keepText" in ports.json: exact strings). A
 * plugin may own a file that bears the name of Claude Code's rules file and is
 * not one (a document of the folder it manages, "vault/CLAUDE.md"): renamed in
 * the skills and the scripts, it named a file that exists nowhere. `hide` puts
 * a mark in place of each before the rewriting, `show` puts them back after.
 * @returns {{ hide: (text: string) => string, show: (text: string) => string }}
 */
export function keptTexts(config) {
  const list = config?.keepText ?? [];
  if (!Array.isArray(list) || list.some((n) => typeof n !== "string" || !n)) throw new Error(`${PORTS_FILE}: "keepText" must be a list of texts`);
  const mark = (i) => `\u0000kept-${i}\u0000`;
  return {
    hide: (text) => list.reduce((t, s, i) => t.split(s).join(mark(i)), text),
    show: (text) => list.reduce((t, s, i) => t.split(mark(i)).join(s), text),
  };
}

/** The skills `config` leaves out of `target`. */
export function excludedFor(config, target) {
  const ex = config?.exclude;
  if (ex === undefined || ex === null) return [];
  const list = Array.isArray(ex) ? ex : typeof ex === "object" ? ex[target] ?? [] : null;
  if (!Array.isArray(list) || list.some((n) => typeof n !== "string")) {
    throw new Error(`${PORTS_FILE}: "exclude" must be a list of skill names, or an object of lists keyed by target`);
  }
  return list;
}

/** "hv" and "hv-" both mean "hv-": the prefix is always joined by a hyphen. */
export function normalizePrefix(prefix) {
  const p = String(prefix ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+/, "");
  if (!p) return "";
  return p.endsWith("-") ? p : `${p}-`;
}

/**
 * Old name -> new name, for every skill whose name the hosts' validators
 * refuse. A leading "_" (the usual mark of an internal helper in Claude Code
 * plugins) becomes `prefix`; the rest is lower-cased and every other character
 * becomes a hyphen. Throws rather than produce a name that collides or still
 * fails: a port must never silently shadow one skill with another.
 */
export function planSkillNames(skillNames, { prefix }) {
  const renames = new Map();
  const taken = new Set(skillNames.filter((n) => STRICT_SKILL_NAME.test(n)));
  for (const name of skillNames) {
    if (STRICT_SKILL_NAME.test(name)) continue;
    const internal = name.match(/^_+(.*)$/);
    const next = ((internal ? prefix : "") + (internal ? internal[1] : name))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    if (!STRICT_SKILL_NAME.test(next) || next.length > MAX_SKILL_NAME) {
      throw new Error(`skill "${name}": no valid name can be derived from it (got "${next}"); rename it in the plugin`);
    }
    if (taken.has(next)) {
      throw new Error(`skill "${name}" would become "${next}", which another skill already uses; choose another internal prefix`);
    }
    taken.add(next);
    renames.set(name, next);
  }
  return renames;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrites every mention of a renamed skill: its directory in paths, its
 * `name:` line, a `plugin:skill` reference, a `/command`. A name only matches
 * as a whole token, so `_setup-auth` is never rewritten inside
 * `_setup-auth-admin`, nor `_x` inside `my_x`.
 */
export function rewriteSkillNames(text, renames) {
  if (!renames?.size) return text;
  const names = [...renames.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
  const re = new RegExp(`(?<![A-Za-z0-9_-])(?:${names.join("|")})(?![A-Za-z0-9_-])`, "g");
  return text.replace(re, (m) => renames.get(m) ?? m);
}

/** True when `text` mentions `name` as a whole token. */
export function mentionsSkill(text, name) {
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`).test(text);
}

/** Log lines saying what a conversion renamed and left out, for the CLI. */
export function portSummary({ renamedSkills = {}, excludedSkills = [], subagentSkills = [], subagentWay = "" }) {
  const lines = [];
  const renamed = Object.entries(renamedSkills);
  if (renamed.length) {
    const [from, to] = renamed[0];
    lines.push(`- ${renamed.length} skill name(s) changed to what every host accepts (${from} -> ${to}${renamed.length > 1 ? ", ..." : ""}); every mention rewritten`);
  }
  if (excludedSkills.length) lines.push(`- left out of the port: ${excludedSkills.join(", ")}`);
  if (subagentSkills.length) {
    lines.push(`- subagents: ${subagentSkills.length} skill(s) launch one (${subagentSkills.join(", ")}); rewritten to ${subagentWay}, and told to say so when a judgment could not be made by a fresh agent`);
  }
  return lines;
}
