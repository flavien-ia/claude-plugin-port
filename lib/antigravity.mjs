// Everything Antigravity-specific that is not a file layout: the plugin
// manifest, the MCP configuration, the hooks.json and the guard adapter that
// runs a Claude Code plugin's PreToolUse hooks inside Antigravity, and a
// structural check of the result.
//
// What was proven on a real machine (Antigravity desktop app and the `agy` CLI
// 1.2.17, Windows, 05/10/2026) and shapes this file:
// - a plugin in ~/.gemini/config/plugins/<dir>/ is loaded by the app AND by agy;
// - hooks.json hooks run in both, from the plugin's own folder (cmd /c on
//   Windows), fed {toolCall: {name, args}, conversationId, transcriptPath, ...};
// - "deny" blocks the call, even under agy --dangerously-skip-permissions;
//   "ask" opens the app's permission dialog with our reason;
// - an empty object {} is read as a DENY: a hook with no opinion must print
//   nothing at all;
// - plugin MCP servers load, renamed <plugin>_<server> by Antigravity.
// The other events (PostToolUse, PreInvocation, SessionStart, Stop) follow the
// hooks.json guide and the exa.hooks_pb schema that agy 1.5.9 ships in its
// binary; they are checked against fixtures, not yet on a real machine.

import fs from "node:fs";
import path from "node:path";
import { frontmatterFields } from "./targets/codex-check.mjs";
import { CLAUDE_TO_ANTIGRAVITY, CLAUDE_ONLY_TOOLS, HOST_TOOLS, RUNTIME_SOURCE } from "./hooks.mjs";

/** plugin.json keys the loader reads (author/homepage are silently dropped). */
const MANIFEST_KEYS = new Set(["name", "displayName", "version", "description", "logo", "suggestedPrompts", "disabled"]);

/** Antigravity manifest for a converted plugin. */
export function antigravityManifest(src, { defaultPrompt = [], version } = {}) {
  let prompts = defaultPrompt.length ? defaultPrompt : (src.manifest.interface?.defaultPrompt || src.manifest.defaultPrompt || []);
  if (!Array.isArray(prompts)) prompts = [prompts];
  prompts = prompts.map((s) => String(s).trim()).filter(Boolean).slice(0, 3);
  return {
    name: src.name,
    displayName: src.displayName,
    version: version || src.version,
    description: src.description,
    ...(prompts.length ? { suggestedPrompts: prompts } : {}),
  };
}

/** Claude Code's .mcp.json -> Antigravity's mcp_config.json (remote servers use `serverUrl`). */
export function mcpForAntigravity(mcpJson) {
  const out = {};
  for (const [name, s] of Object.entries(mcpJson?.mcpServers ?? {})) {
    if (!s || typeof s !== "object") continue;
    if (s.url) out[name] = { serverUrl: s.url, ...(s.headers ? { headers: s.headers } : {}) };
    else if (s.command) out[name] = { command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) };
  }
  return Object.keys(out).length ? { mcpServers: out } : null;
}

/**
 * Files of the source that only Claude Code (or OpenCode) reads, and that nothing in a
 * plugin reads at run time: the Antigravity port has its own hooks.json and mcp_config.json.
 * `.claude-plugin/plugin.json` stays: a plugin's scripts often read their own version or
 * name in it (license clients, update checks), and Antigravity ignores the folder.
 */
export const CLAUDE_ONLY_FILES = new Set([".mcp.json", "hooks/hooks.json", "hooks/opencode.permission.json"]);

/**
 * The Antigravity matcher for a list of Claude Code matchers, and the Claude
 * tools left without an equivalent (reported, not ported).
 */
export function antigravityMatcher(matchers) {
  const tools = new Set();
  const unmapped = new Set();
  for (const m of matchers) {
    if (!m || m === "*" || m === ".*") return { matcher: "*", unmapped: [] };
    for (const name of m.split("|").map((s) => s.trim().replace(/^\^|\$$/g, "")).filter(Boolean)) {
      const mapped = CLAUDE_TO_ANTIGRAVITY[name];
      if (mapped) mapped.forEach((t) => tools.add(t));
      else if (!CLAUDE_ONLY_TOOLS.has(name) && !name.startsWith("mcp__")) unmapped.add(name);
    }
  }
  return { matcher: [...tools].join("|"), unmapped: [...unmapped] };
}

export const GUARD_FILE = "hooks/antigravity-guard.mjs";

const handler = (event, hooks) => ({
  type: "command",
  command: `node ${GUARD_FILE} ${event}`,
  timeout: Math.max(10, hooks.reduce((s, h) => s + (h.timeout || 60), 0) + 5),
});

/**
 * hooks.json for the plugin: one named hook whose handlers run the generated
 * adapter, one per Antigravity event the source's hooks need. PreToolUse and
 * PostToolUse are grouped by matcher; the other events take a flat list.
 * Accepts the grouped hooks of commandHooks(), or a PreToolUse list (older callers).
 */
export function antigravityHooksJson(name, hooks) {
  const groups = Array.isArray(hooks) ? { PreToolUse: hooks } : hooks;
  const spec = {};
  const pre = groups.PreToolUse ?? [];
  if (pre.length) {
    const { matcher } = antigravityMatcher(pre.map((h) => h.matcher));
    if (matcher) spec.PreToolUse = [{ matcher, hooks: [handler("PreToolUse", pre)] }];
  }
  const post = [...(groups.PostToolUse ?? []), ...(groups.PostToolUseFailure ?? [])];
  if (post.length) {
    const { matcher } = antigravityMatcher(post.map((h) => h.matcher));
    if (matcher) spec.PostToolUse = [{ matcher, hooks: [handler("PostToolUse", post)] }];
  }
  // A PostToolUse answer can only reach the model at the next model call: PreInvocation carries it.
  const feedsBack = !!spec.PostToolUse;
  const prompt = groups.UserPromptSubmit ?? [];
  if (prompt.length || feedsBack) spec.PreInvocation = [handler("PreInvocation", prompt)];
  const start = [...(groups.SessionStart ?? []), ...(groups.SubagentStart ?? [])];
  if (start.length) spec.SessionStart = [handler("SessionStart", start)];
  const stop = [...(groups.Stop ?? []), ...(groups.SubagentStop ?? [])];
  if (stop.length) spec.Stop = [handler("Stop", stop)];
  return Object.keys(spec).length ? { [`${name}-guard`]: spec } : null;
}

/**
 * The adapter Antigravity runs at each hook event. It translates Antigravity's
 * payload into the one Claude Code feeds its hooks, runs the plugin's own hook
 * commands unchanged, and answers in Antigravity's terms. Standalone: it finds
 * the plugin folder from its own location, so the same file works installed
 * by hand or unzipped from a bundle. Takes the event as its first argument
 * (falls back on `hookEventName`, then on PreToolUse).
 */
export function renderAntigravityGuard({ name, hooks, generator }) {
  const groups = Array.isArray(hooks) ? { PreToolUse: hooks } : hooks;
  return `// ${GUARD_FILE} - generated by ${generator} on ${new Date().toISOString().slice(0, 10)}.
// Runs the Claude Code hooks of the plugin "${name}" inside Antigravity
// (${Object.keys(groups).join(", ")}): same hook commands, fed the JSON Claude
// Code feeds them, answers translated to Antigravity's hooks.json contract.
//   PreToolUse        "deny" blocks, "ask" opens the permission dialog. No opinion =
//                     no output at all (Antigravity reads {} as a refusal there).
//   PostToolUse       also PostToolUseFailure when the call failed; a block reason or
//                     added context reaches the model at its next call (PreInvocation).
//   UserPromptSubmit  on PreInvocation, once per new user message: a block ends the turn
//                     with the reason shown to the user, context becomes a system message.
//   SessionStart      context becomes a system message; SubagentStart in a subagent.
//   Stop              a block becomes {"decision": "continue"}; SubagentStop in a subagent.
// Fails open, like the hooks it runs. Regenerate with the converter instead of editing this file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const NAME = ${JSON.stringify(name)};
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS = ${JSON.stringify(groups, null, 2)};
// Antigravity tool names -> the Claude Code names a hook matches them under (the first is the one it is told).
const TOOL_NAMES = ${JSON.stringify(HOST_TOOLS.antigravity)};
${RUNTIME_SOURCE}
const toolNames = (tool) => TOOL_NAMES[tool] ?? [tool];

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (text += c));
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

/** Per-conversation memory between events (the last user message seen, answers waiting for the model). */
const stateDir = () => process.env.PLUGIN_DATA || path.join(os.tmpdir(), "claude-plugin-port", NAME);
const stateFile = (id) => path.join(stateDir(), \`\${String(id || "none").replace(/[^A-Za-z0-9_-]/g, "_")}.json\`);
function loadState(id) {
  try { return JSON.parse(fs.readFileSync(stateFile(id), "utf8")); } catch { return { lastUserInput: null, pending: [] }; }
}
function saveState(id, state) {
  try { fs.mkdirSync(stateDir(), { recursive: true }); fs.writeFileSync(stateFile(id), JSON.stringify(state)); } catch {}
}
const system = (text) => ({ systemMessage: { systemMessage: text } });

/** Claude Code's tool_input for an Antigravity tool call (argument names as Antigravity sends them). */
function toolInputOf(claude, args) {
  const a = args ?? {};
  if (claude === "Bash") return { command: a.CommandLine ?? "", description: a.toolSummary ?? "" };
  if (claude === "Read") return { ...snakeArgs(a), file_path: a.AbsolutePath ?? a.path ?? "" };
  if (claude === "Write") return { ...snakeArgs(a), file_path: a.TargetFile ?? a.path ?? "", content: a.CodeContent ?? "" };
  if (claude === "Edit" || claude === "MultiEdit") return { ...snakeArgs(a), file_path: a.TargetFile ?? a.path ?? "" };
  if (claude === "WebFetch") return { ...snakeArgs(a), url: a.Url ?? "" };
  return snakeArgs(a);
}

async function main() {
  let input;
  try { input = JSON.parse(await readStdin()); } catch { return; }
  const event = process.argv[2] || input?.hookEventName || "PreToolUse";
  const id = input.conversationId ?? "";
  const cwd = input.toolCall?.args?.Cwd || input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const base = (hookEvent) => ({ session_id: id, transcript_path: input.transcriptPath ?? "", cwd, permission_mode: "default", hook_event_name: hookEvent });
  const sub = !!input.parentConversationId;

  if (event === "PreToolUse") {
    const names = toolNames(input?.toolCall?.name ?? "");
    const matching = hooksFor("PreToolUse", names);
    if (!matching.length) return;
    const r = await runAll(matching, { ...base("PreToolUse"), tool_name: names[0], tool_input: toolInputOf(names[0], input.toolCall?.args), tool_use_id: input.toolCall?.id });
    const decision = r.permission === "deny" || r.block ? "deny" : r.permission === "ask" ? "ask" : null;
    if (!decision) return; // never {}: Antigravity reads it as a refusal
    const reason = r.permission === "deny" || r.permission === "ask" ? r.permissionReason || r.reasons.join("\\n") : r.reasons.join("\\n");
    process.stdout.write(JSON.stringify({ decision, reason: sign(reason) }));
    return;
  }

  if (event === "PostToolUse") {
    const failed = !!input.error;
    const kind = failed ? "PostToolUseFailure" : "PostToolUse";
    const names = toolNames(input?.toolCall?.name ?? "");
    const matching = hooksFor(kind, names);
    if (matching.length) {
      const r = await runAll(matching, {
        ...base(kind), tool_name: names[0], tool_input: toolInputOf(names[0], input.toolCall?.args), tool_use_id: input.toolCall?.id,
        ...(failed ? { error: input.error } : { tool_response: { output: input.result ?? "" } }),
      });
      const notes = [...(r.block ? r.reasons.map(sign) : []), ...r.contexts];
      if (notes.length) {
        const state = loadState(id);
        state.pending.push(...notes);
        saveState(id, state);
      }
    }
    process.stdout.write("{}");
    return;
  }

  if (event === "PreInvocation") {
    const state = loadState(id);
    const steps = state.pending.splice(0).map(system);
    const prompt = typeof input.lastUserInput === "string" ? input.lastUserInput : "";
    let result = {};
    if (!sub && prompt && prompt !== state.lastUserInput && (HOOKS.UserPromptSubmit ?? []).length) {
      state.lastUserInput = prompt;
      const r = await runAll(hooksFor("UserPromptSubmit", []), { ...base("UserPromptSubmit"), prompt });
      if (r.block) result = { terminationBehavior: "terminate" };
      if (r.block) steps.push({ errorMessage: { userMessage: sign(r.reasons.join("\\n") || "prompt blocked by hook") } });
      else steps.push(...r.contexts.map(system));
    } else if (prompt) state.lastUserInput = prompt;
    saveState(id, state);
    process.stdout.write(JSON.stringify(steps.length ? { ...result, injectSteps: steps } : result));
    return;
  }

  if (event === "SessionStart") {
    const kind = sub ? "SubagentStart" : "SessionStart";
    const r = await runAll(hooksFor(kind, [sub ? input.agentName || "self" : "startup"]), {
      ...base(kind), ...(sub ? { agent_id: id, agent_type: input.agentName || "self" } : { source: "startup" }),
    });
    process.stdout.write(JSON.stringify(r.contexts.length ? { injectSteps: r.contexts.map(system) } : {}));
    return;
  }

  if (event === "Stop") {
    const kind = sub ? "SubagentStop" : "Stop";
    const r = await runAll(hooksFor(kind, [input.agentName || "self"]), {
      ...base(kind), stop_hook_active: !!input.continuationActive, last_assistant_message: input.finalModelOutput ?? null,
      ...(sub ? { agent_id: id, agent_type: input.agentName || "self" } : {}),
    });
    process.stdout.write(JSON.stringify(r.block ? { decision: "continue", reason: sign(r.reasons.join("\\n") || "Continue.") } : {}));
    return;
  }
  // An event this adapter does not handle: no opinion.
}

main().catch(() => {});
`;
}

/** Errors found in the Antigravity plugin at `root` (empty array = passes). */
export function checkAntigravityPlugin(root) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
  } catch (e) {
    return [e.code === "ENOENT" ? "missing `plugin.json`" : "`plugin.json` must be valid JSON"];
  }
  for (const k of Object.keys(manifest)) if (!MANIFEST_KEYS.has(k)) errors.push(`plugin.json field \`${k}\` is ignored by Antigravity`);
  if (typeof manifest.name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(manifest.name)) errors.push("plugin.json field `name` must match ^[a-zA-Z0-9_-]+$");
  if (manifest.suggestedPrompts !== undefined && (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length > 3)) {
    errors.push("plugin.json field `suggestedPrompts` must be a list of at most 3 prompts");
  }
  for (const [file, check] of [["hooks.json", null], ["mcp_config.json", "mcpServers"]]) {
    const p = path.join(root, file);
    if (!fs.existsSync(p)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (check && (!j[check] || typeof j[check] !== "object")) errors.push(`\`${file}\` must hold a \`${check}\` object`);
    } catch { errors.push(`\`${file}\` must be valid JSON`); }
  }
  const skillsRoot = path.join(root, "skills");
  if (fs.existsSync(skillsRoot)) {
    for (const d of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith(".")) continue;
      const file = path.join(skillsRoot, d.name, "SKILL.md");
      if (!fs.existsSync(file)) { errors.push(`skill \`${d.name}\` is missing \`SKILL.md\``); continue; }
      const { error, fields } = frontmatterFields(fs.readFileSync(file, "utf8"));
      if (error) { errors.push(`skill \`${d.name}\` ${error}`); continue; }
      if (!fields.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.name)) errors.push(`skill \`${d.name}\`: \`name\` must be lowercase and hyphenated`);
      if (!fields.description) errors.push(`skill \`${d.name}\`: \`description\` must be non-empty`);
    }
  }
  return errors;
}
