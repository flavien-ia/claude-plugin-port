// Mistral Vibe. A plugin is a folder under ~/.vibe/plugins/<name>/ (or
// <project>/.vibe/plugins/<name>/ in a trusted folder) in the Agent Plugins 1.0
// format: plugin.json with its exact $schema, skills/<skill>/SKILL.md, mcp.json.
// Vibe picks a new folder up on /reload-plugins (not /reload, which reloads
// configuration and skills from disk), or in a new session, with no restart.
//
// Source, read on 2026-12-04 in Vibe 3.2.1: the built-in `create-plugin` skill
// (vibe/plugins/builtins/vibe/skills/create-plugin/SKILL.md), the skill model
// (vibe/core/skills/models.py), the `task` tool and the `explore` agent
// (vibe/core/tools/builtins/task.py, vibe/core/agents/models.py).
//
// Vibe also loads a Claude Code plugin as it is (it sees .claude-plugin/plugin.json),
// but it rewrites nothing in the skills' text: ${CLAUDE_SKILL_DIR} stays unset,
// CLAUDE.md is never read, and the tools a skill names do not exist there. The
// port writes a native plugin, which Vibe prefers over any foreign marker.
import fs from "node:fs";
import path from "node:path";
import { RUNTIME_SOURCE, hookPlan, hookWarnings } from "./hooks.mjs";

export const VIBE_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const VIBE_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
export const VIBE_EXTENSION = "ai.mistral.vibe";

/** Vibe's own rules, as its loader states them. */
const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Files only Claude Code reads: the port carries its own mcp.json. */
export const CLAUDE_ONLY_FILES = new Set([".mcp.json", "hooks/hooks.json", "hooks/opencode.permission.json"]);

/** plugin.json, Agent Plugins 1.0, with the Vibe extension for the display name. */
export function vibeManifest(src) {
  const m = src.manifest ?? {};
  const author = m.author && typeof m.author === "object"
    ? Object.fromEntries(["name", "email", "url"].filter((k) => typeof m.author[k] === "string" && m.author[k]).map((k) => [k, m.author[k]]))
    : src.author && src.author !== "Unknown" ? { name: src.author } : null;
  const repository = typeof m.repository === "string" ? m.repository : typeof m.repository?.url === "string" ? m.repository.url : null;
  return {
    $schema: VIBE_SCHEMA,
    name: src.name,
    ...(SEMVER.test(src.version) ? { version: src.version } : {}),
    description: src.description,
    ...(author && author.name ? { author } : {}),
    ...(typeof m.homepage === "string" && m.homepage ? { homepage: m.homepage } : {}),
    ...(repository ? { repository } : {}),
    ...(src.license ? { license: src.license } : {}),
    ...(Array.isArray(m.keywords) && m.keywords.length ? { keywords: m.keywords.filter((k) => typeof k === "string") } : {}),
    extensions: { [VIBE_EXTENSION]: { schemaVersion: 1, displayName: src.displayName.slice(0, 100) } },
  };
}

// Vibe expands ${PLUGIN_ROOT} in command, args and env, and puts PLUGIN_ROOT in
// the server's environment itself: the same job as ${CLAUDE_PLUGIN_ROOT}.
const anchors = (v) => typeof v === "string" ? v.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, "${PLUGIN_ROOT}") : v;

/**
 * Claude Code's .mcp.json -> Vibe's mcp.json. stdio and streamable HTTP are
 * carried; Vibe sees an `sse` server but does not run it, so it is left out
 * and reported. Returns null when no server is left.
 */
export function mcpForVibe(mcpJson, warnings = []) {
  const servers = {};
  for (const [name, s] of Object.entries(mcpJson?.mcpServers ?? {})) {
    if (!s || typeof s !== "object") continue;
    if (s.type === "sse") { warnings.push(`mcp: server "${name}" uses the sse transport, which Mistral Vibe does not run; left out`); continue; }
    if (s.url) {
      servers[name] = { type: "streamable-http", url: s.url, ...(s.headers && typeof s.headers === "object" ? { headers: s.headers } : {}) };
    } else if (s.command) {
      const env = Object.fromEntries(Object.entries(s.env ?? {}).filter(([k]) => k !== "PLUGIN_ROOT" && k !== "PLUGIN_DATA").map(([k, v]) => [k, anchors(v)]));
      servers[name] = {
        type: "stdio", command: anchors(s.command), args: (s.args ?? []).map(anchors),
        ...(Object.keys(env).length ? { env } : {}),
      };
    }
  }
  return Object.keys(servers).length ? { $schema: VIBE_MCP_SCHEMA, mcpServers: servers } : null;
}

/**
 * The files a Vibe plugin needs on top of the converted ones: plugin.json and
 * mcp.json, and the hooks.toml + adapter that run the source plugin's hooks.
 * Shared by the bundle and the install.
 */
export function vibeExtras(src, { warnings = [], generator = "claude-plugin-port", askMode = "soft" } = {}) {
  const out = [{ path: "plugin.json", content: JSON.stringify(vibeManifest(src), null, 2) + "\n" }];
  const mcp = mcpForVibe(src.mcp, warnings);
  if (mcp) out.push({ path: "mcp.json", content: JSON.stringify(mcp, null, 2) + "\n" });
  const plan = hookPlan("vibe", src.hooks);
  warnings.push(...hookWarnings("vibe", plan, "Mistral Vibe"));
  const toml = plan.ported.length ? vibeHooksToml(plan.groups) : null;
  if (toml) {
    out.push({ path: VIBE_HOOKS_FILE, content: toml });
    out.push({ path: VIBE_GUARD_FILE, content: renderVibeGuard({ name: src.name, groups: plan.groups, generator, askMode }) });
  }
  return out;
}

/** What Vibe's loader would refuse in an installed port. [] when all is well. */
export function checkVibePlugin(dir) {
  const problems = [];
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8")); }
  catch (e) { return [`plugin.json: missing or invalid JSON (${e.message})`]; }
  if (manifest.$schema !== VIBE_SCHEMA) problems.push(`plugin.json: $schema must be exactly ${VIBE_SCHEMA}`);
  const name = String(manifest.name ?? "");
  if (!PLUGIN_NAME.test(name) || name.length > 64 || name.includes("--") || name.includes("..")) problems.push(`plugin.json: name "${name}" is not a valid plugin name`);
  const known = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]);
  for (const k of Object.keys(manifest)) if (!known.has(k)) problems.push(`plugin.json: "${k}" is not an Agent Plugins 1.0 field (Vibe ignores it with a warning)`);
  const ext = manifest.extensions?.[VIBE_EXTENSION];
  if (ext && ext.schemaVersion !== 1) problems.push(`plugin.json: the ${VIBE_EXTENSION} extension needs schemaVersion 1`);

  const skillsDir = path.join(dir, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const file = path.join(skillsDir, ent.name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      const head = fs.readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!head) { problems.push(`skills/${ent.name}/SKILL.md: no frontmatter`); continue; }
      const field = (k) => { const m = head[1].match(new RegExp(`^${k}:[ \\t]*(.*)$`, "m")); return m ? m[1].trim().replace(/^(["'])(.*)\1$/, "$2") : null; };
      const skill = field("name");
      if (skill !== ent.name) problems.push(`skills/${ent.name}/SKILL.md: name "${skill}" must match its folder`);
      if (!SKILL_NAME.test(ent.name) || ent.name.length > 64) problems.push(`skills/${ent.name}: not a valid skill name`);
      if (!field("description")) problems.push(`skills/${ent.name}/SKILL.md: description missing`);
    }
  }

  const mcpFile = path.join(dir, "mcp.json");
  if (fs.existsSync(mcpFile)) {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
      for (const [n, s] of Object.entries(mcp.mcpServers ?? {})) {
        if (!["stdio", "streamable-http"].includes(s?.type)) problems.push(`mcp.json: server "${n}" has transport "${s?.type}" (stdio or streamable-http)`);
        if (s?.env && ("PLUGIN_ROOT" in s.env || "PLUGIN_DATA" in s.env)) problems.push(`mcp.json: server "${n}" sets a reserved variable`);
      }
    } catch (e) { problems.push(`mcp.json: invalid JSON (${e.message})`); }
  }
  return problems;
}

// ---------------------------------------------------------------------- hooks
//
// Vibe runs a native plugin's hooks from ai.mistral.vibe/hooks.toml, each one a
// shell command started in the plugin's folder (the session's read-only copy,
// PLUGIN_ROOT) and fed a JSON object on stdin. One generated adapter runs the
// source plugin's Claude Code hooks: it feeds them what Claude Code feeds them
// and translates their answers. Source: the hooks reference of the built-in
// `vibe` skill, Vibe 3.2.1.

export const VIBE_GUARD_FILE = `${VIBE_EXTENSION}/claude-hooks.mjs`;
export const VIBE_HOOKS_FILE = `${VIBE_EXTENSION}/hooks.toml`;

/** Claude Code event -> the Vibe hook type that carries it, and its matcher. */
export const VIBE_EVENTS = {
  PreToolUse: { type: "pre_tool" },
  PostToolUse: { type: "post_tool" },
  UserPromptSubmit: { type: "pre_agent", match: "main" },
  SessionStart: { type: "session_start" },
  Stop: { type: "post_agent", match: "main" },
  SessionEnd: { type: "session_end" },
  Notification: { type: "notification" },
};

/** Vibe tool (short name) -> the Claude Code names a hook matches it under. */
export const VIBE_TOOLS = {
  bash: ["Bash"], process_start: ["Bash"], start: ["Bash"], read_file: ["Read"], write_file: ["Write"], edit: ["Edit", "MultiEdit"],
  grep: ["Grep"], web_fetch: ["WebFetch"], web_search: ["WebSearch"], spawn: ["Agent", "Task"], agents_spawn: ["Agent", "Task"],
  skill: ["Skill"], ask_user_question: ["AskUserQuestion"], todo: ["TodoWrite"],
};

const tomlString = (s) => JSON.stringify(String(s));

/** ai.mistral.vibe/hooks.toml: one entry per Claude Code event the plugin hooks. */
export function vibeHooksToml(groups) {
  const blocks = [];
  for (const [event, list] of Object.entries(groups)) {
    const as = VIBE_EVENTS[event];
    if (!as || !list.length) continue;
    const timeout = Math.max(...list.map((h) => h.timeout || 60)) * list.length + 10;
    blocks.push([
      "[[hooks]]",
      `name = ${tomlString("claude-" + event.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase())}`,
      `type = ${tomlString(as.type)}`,
      ...(as.match ? [`match = ${tomlString(as.match)}`] : []),
      `command = ${tomlString(`node ${VIBE_GUARD_FILE} ${event}`)}`,
      `timeout = ${timeout}.0`,
      `description = ${tomlString(`Runs the plugin's Claude Code ${event} hooks`)}`,
    ].join("\n"));
  }
  return blocks.length ? blocks.join("\n\n") + "\n" : null;
}

/** The adapter. Standalone: it runs where the converter was never installed. */
export function renderVibeGuard({ name, groups, generator, askMode = "soft" }) {
  const kept = Object.fromEntries(Object.entries(groups).filter(([event]) => VIBE_EVENTS[event]));
  return `// ${VIBE_GUARD_FILE} - generated by ${generator} on ${new Date().toISOString().slice(0, 10)}.
// Runs the Claude Code hooks of the plugin "${name}" inside Mistral Vibe
// (${Object.keys(kept).join(", ")}): same hook commands, fed the JSON Claude
// Code feeds them, answers translated to Vibe's hook protocol.
//   PreToolUse        "deny" denies the call. Vibe has no "ask": in soft mode the call is
//                     denied once with the reason and a request to ask the user, and the
//                     identical call passes if it comes back within ten minutes.
//   PostToolUse       a block reason or added context is appended to what the model reads.
//   UserPromptSubmit  on pre_agent: a block ends the turn, context is added for the model.
//   SessionStart      context is added to the next user message.
//   Stop              on post_agent: a block sends its reason back as a retry message.
// Fails open, like the hooks it runs. Regenerate with the converter instead of editing this file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const NAME = ${JSON.stringify(name)};
const ROOT = (process.env.PLUGIN_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")).replace(/\\\\/g, "/");
const HOOKS = ${JSON.stringify(kept, null, 2)};
const ASK_MODE = ${JSON.stringify(askMode)};
const ASK_WINDOW_MS = 10 * 60 * 1000;
// Vibe tool names (short) -> the Claude Code names a hook matches them under (the first is the one it is told).
const TOOL_NAMES = ${JSON.stringify(VIBE_TOOLS)};
${RUNTIME_SOURCE}
/** "file_system.bash" -> ["Bash"]; "mcp_linear.create_issue" -> ["mcp__linear__create_issue"]. */
function toolNames(qualified) {
  const q = String(qualified || "");
  const dot = q.indexOf(".");
  const group = dot >= 0 ? q.slice(0, dot) : "";
  const short = dot >= 0 ? q.slice(dot + 1) : q;
  if (group.startsWith("mcp_")) return ["mcp__" + group.slice(4) + "__" + short, q];
  if (group === "process" && short === "start") return TOOL_NAMES.process_start;
  if (group === "agents" && short === "spawn") return TOOL_NAMES.agents_spawn;
  return TOOL_NAMES[short] ?? [q];
}

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (text += c));
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

/** The asks already put to the user, kept in the plugin's data folder (shared by its sessions). */
const stateDir = () => process.env.PLUGIN_DATA || path.join(os.tmpdir(), "claude-plugin-port", NAME);
const askFile = () => path.join(stateDir(), "asked.json");
function askedBefore(key) {
  let asked = {};
  try { asked = JSON.parse(fs.readFileSync(askFile(), "utf8")); } catch {}
  const now = Date.now();
  for (const k of Object.keys(asked)) if (now - asked[k] > ASK_WINDOW_MS) delete asked[k];
  const seen = key in asked;
  if (seen) delete asked[key]; else asked[key] = now;
  try { fs.mkdirSync(stateDir(), { recursive: true }); fs.writeFileSync(askFile(), JSON.stringify(asked)); } catch {}
  return seen;
}

const reply = (o) => process.stdout.write(JSON.stringify(o));
const joined = (list) => list.filter(Boolean).join("\\n\\n");

async function main() {
  let input;
  try { input = JSON.parse(await readStdin()); } catch { return; }
  const event = process.argv[2] || "PreToolUse";
  const base = { session_id: input.session_id ?? "", transcript_path: input.transcript_path ?? "", cwd: input.cwd || process.cwd(), permission_mode: "default", hook_event_name: event };

  if (event === "PreToolUse" || event === "PostToolUse") {
    const names = toolNames(input.tool_name);
    const matching = hooksFor(event, names);
    if (!matching.length) return;
    const payload = { ...base, tool_name: names[0], tool_input: snakeArgs(input.tool_input), tool_use_id: input.tool_call_id };
    if (event === "PostToolUse") {
      payload.tool_response = input.tool_output ?? { error: input.tool_error ?? "" };
      const r = await runAll(matching, payload);
      const text = joined([...(r.block ? r.reasons.map(sign) : []), ...r.contexts]);
      if (text) reply({ hook_specific_output: { additional_context: text } });
      return;
    }
    const r = await runAll(matching, payload);
    if (r.permission === "deny" || r.block) return reply({ decision: "deny", reason: sign(r.permissionReason || joined(r.reasons) || "refused by a hook") });
    if (r.permission === "ask" && ASK_MODE === "soft") {
      const key = crypto.createHash("sha256").update(base.session_id + "|" + names[0] + "|" + JSON.stringify(input.tool_input ?? {})).digest("hex").slice(0, 24);
      if (askedBefore(key)) return;
      return reply({ decision: "deny", reason: sign(r.permissionReason || "this call needs the user's agreement") + " Ask the user first. If they agree, make the identical call again: it will pass." });
    }
    return;
  }

  if (event === "UserPromptSubmit") {
    const r = await runAll(hooksFor(event, []), { ...base, prompt: input.prompt ?? "" });
    if (r.block) return reply({ decision: "deny", reason: sign(joined(r.reasons) || "blocked by a hook") });
    if (r.contexts.length) reply({ hook_specific_output: { additional_context: joined(r.contexts) } });
    return;
  }

  if (event === "SessionStart") {
    const source = input.source === "fork" ? "resume" : input.source || "startup";
    const r = await runAll(hooksFor(event, [source]), { ...base, source });
    if (r.contexts.length) reply({ hook_specific_output: { additional_context: joined(r.contexts) } });
    return;
  }

  if (event === "Stop") {
    if (input.parent_session_id) return;
    const r = await runAll(hooksFor(event, []), { ...base, stop_hook_active: false, last_assistant_message: input.response_text ?? "" });
    if (r.block) reply({ decision: "deny", reason: sign(joined(r.reasons) || "a hook asks to continue") });
    return;
  }

  if (event === "SessionEnd") {
    const reason = input.reason === "exit" ? "prompt_input_exit" : input.reason || "other";
    await runAll(hooksFor(event, [reason]), { ...base, reason });
    return;
  }

  if (event === "Notification") {
    const type = input.notification_type === "approval_requested" ? "permission_prompt" : input.notification_type === "turn_completed" ? "idle_prompt" : input.notification_type || "";
    await runAll(hooksFor(event, [type]), { ...base, message: input.message ?? "", notification_type: type });
  }
}

main().catch(() => {});
`;
}
