// What a Claude Code plugin's hooks become on each host: which events have a
// counterpart, which tools a matcher can name there, and the runtime the
// generated adapters share to run the hooks unchanged.
//
// Sources, checked on 2026-11-16:
// - Codex 0.160: developers.openai.com/codex/hooks (events, matcher table,
//   tool coverage), `codex features list` (hooks, multi_agent stable and on).
// - OpenCode 1.18.34: @opencode-ai/plugin 1.18.30 (the Hooks interface) and
//   @opencode-ai/sdk (bus events), as installed; packages/opencode/src/tool.
// - Antigravity 1.5.9: the "Lifecycle Hooks (hooks.json)" guide and the
//   exa.hooks_pb schema shipped inside the agy binary.

/** Every Claude Code hook event this converter knows of. */
export const CLAUDE_EVENTS = [
  "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "UserPromptSubmit",
  "SessionStart", "SessionEnd", "Stop", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Notification",
];

/**
 * Claude Code event -> what runs it on each host. `null`: no counterpart, the
 * hooks of that event are left out and reported.
 */
export const EVENT_SUPPORT = {
  codex: {
    // Codex reads hooks/hooks.json itself, under the same event names.
    PreToolUse: "PreToolUse", PostToolUse: "PostToolUse", PermissionRequest: "PermissionRequest",
    UserPromptSubmit: "UserPromptSubmit", SessionStart: "SessionStart", SessionEnd: "SessionEnd", Stop: "Stop",
    SubagentStart: "SubagentStart", SubagentStop: "SubagentStop", PreCompact: "PreCompact", PostCompact: "PostCompact",
    PostToolUseFailure: null, Notification: null,
  },
  opencode: {
    PreToolUse: "tool.execute.before",
    PostToolUse: "tool.execute.after",
    PermissionRequest: "permission.ask",
    UserPromptSubmit: "chat.message",
    SessionStart: "session.created",
    SubagentStart: "session.created (child session)",
    Stop: "session.idle",
    SubagentStop: "session.idle (child session)",
    PreCompact: "experimental.session.compacting",
    SessionEnd: "session.deleted",
    Notification: "permission.asked",
    PostToolUseFailure: null, PostCompact: null,
  },
  antigravity: {
    PreToolUse: "PreToolUse",
    PostToolUse: "PostToolUse",
    PostToolUseFailure: "PostToolUse (failed call)",
    UserPromptSubmit: "PreInvocation (new user message)",
    SessionStart: "SessionStart",
    SubagentStart: "SessionStart (subagent conversation)",
    Stop: "Stop",
    SubagentStop: "Stop (subagent conversation)",
    PermissionRequest: null, SessionEnd: null, PreCompact: null, PostCompact: null, Notification: null,
  },
  // Vibe runs them from ai.mistral.vibe/hooks.toml, through a generated adapter.
  vibe: {
    PreToolUse: "pre_tool", PostToolUse: "post_tool", UserPromptSubmit: "pre_agent (main agent)", SessionStart: "session_start",
    Stop: "post_agent (main agent)", SessionEnd: "session_end", Notification: "notification",
    PostToolUseFailure: null, PermissionRequest: null, SubagentStart: null, SubagentStop: null, PreCompact: null, PostCompact: null,
  },
};

/**
 * Host tool -> the Claude Code tool names a hook matches it under (the first
 * is the one the hook is told). Several names when the host has one tool for
 * what Claude Code splits (Codex and OpenCode patch files where Claude Code
 * edits or writes them).
 */
export const HOST_TOOLS = {
  opencode: {
    bash: ["Bash"], read: ["Read"], edit: ["Edit", "MultiEdit"], write: ["Write"], apply_patch: ["Edit", "Write", "MultiEdit"],
    glob: ["Glob", "LS"], grep: ["Grep"], webfetch: ["WebFetch"], websearch: ["WebSearch"], task: ["Agent", "Task"],
    todowrite: ["TodoWrite"], skill: ["Skill"], question: ["AskUserQuestion"],
  },
  antigravity: {
    run_command: ["Bash"], view_file: ["Read"], read_file: ["Read"], write_to_file: ["Write"], write_file: ["Write"],
    replace_file_content: ["Edit"], multi_replace_file_content: ["MultiEdit", "Edit"], edit_file: ["Edit"],
    grep_search: ["Grep"], find_by_name: ["Glob"], list_dir: ["LS"], read_url_content: ["WebFetch"], search_web: ["WebSearch"],
    invoke_subagent: ["Agent", "Task"], ask_question: ["AskUserQuestion"],
  },
};

/** Claude Code tool -> the Antigravity tools a matcher names (verified names only). */
export const CLAUDE_TO_ANTIGRAVITY = {
  Bash: ["run_command"], Read: ["view_file"], Write: ["write_to_file"],
  Edit: ["replace_file_content", "multi_replace_file_content"], MultiEdit: ["multi_replace_file_content"],
  Grep: ["grep_search"], Glob: ["find_by_name"], LS: ["list_dir"], WebFetch: ["read_url_content"], WebSearch: ["search_web"],
  Agent: ["invoke_subagent"], Task: ["invoke_subagent"], AskUserQuestion: ["ask_question"],
};

/** Claude Code tools that Codex hooks see, under Codex's own names and aliases. */
const CODEX_HOOKED_TOOLS = new Set(["Bash", "Edit", "Write", "MultiEdit", "apply_patch", "Agent", "update_plan"]);

/** Claude Code tools with nothing to guard on any host: left out without a word. */
export const CLAUDE_ONLY_TOOLS = new Set(["Monitor", "PowerShell", "BashOutput", "KillShell", "TodoWrite", "ExitPlanMode", "NotebookEdit", "TaskOutput", "TaskStop"]);

/** Events whose matcher is a tool name (the others filter a source, a reason, a type, or nothing). */
export const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"]);

/**
 * Codex runs a plugin's hooks.json itself, on Windows through `cmd.exe /C` or
 * through the shell of the conversation, PowerShell most often
 * (codex-rs/hooks/src/engine/command_runner.rs, codex-cli 0.160.0). No tail
 * suits both: "; exit 0" glues to the argument before it in cmd.exe, and
 * "& exit /b 0" is a syntax error in PowerShell. Either way the hook never
 * starts, and fails open in silence. Codex reads a `commandWindows` field, used
 * instead of `command` on Windows: each command with that tail gets one, without
 * any tail. Nothing is lost: for Codex a hook that ends in error lets the action
 * through, but for code 2.
 * A hook that already states its own is left alone.
 */
export function withCodexWindowsCommands(hooks) {
  if (!hooks?.hooks) return hooks;
  const out = structuredClone(hooks);
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      if (v.type === "command" && typeof v.command === "string" && v.commandWindows === undefined) {
        const tail = v.command.match(/^([\s\S]*?)\s*;\s*exit\s+(\d+)\s*$/);
        if (tail) v.commandWindows = tail[1];
      }
      Object.values(v).forEach(walk);
    }
  };
  walk(out.hooks);
  return out;
}

/** Every command hook of a hooks.json, grouped by event: { event: [{matcher, command, timeout}] }. */
export function commandHooks(hooks) {
  const out = {};
  for (const [event, entries] of Object.entries(hooks?.hooks ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      for (const h of entry?.hooks ?? []) {
        if (h.type === "command" && typeof h.command === "string") {
          (out[event] ??= []).push({ matcher: entry.matcher || "", command: h.command, timeout: typeof h.timeout === "number" ? h.timeout : 60 });
        }
      }
    }
  }
  return out;
}

/** The tool names a Claude Code matcher lists ("Bash|Edit" -> ["Bash", "Edit"]); null for "match all". */
function matcherTools(matcher) {
  if (!matcher || matcher === "*" || matcher === ".*") return null;
  return matcher.split("|").map((s) => s.trim().replace(/^\^|\$$/g, "")).filter(Boolean);
}

/**
 * What happens to a plugin's hooks on `target`: the events ported (and as
 * what), the events left out, and the tools named in matchers that the host
 * cannot see.
 */
/** The Claude Code tools Vibe has a counterpart for (see VIBE_TOOLS in vibe.mjs). */
const VIBE_HOOKED_TOOLS = new Set(["Bash", "Read", "Write", "Edit", "MultiEdit", "Grep", "WebFetch", "WebSearch", "Agent", "Task", "Skill", "AskUserQuestion", "TodoWrite"]);

export function hookPlan(target, hooks) {
  const groups = commandHooks(hooks);
  const support = EVENT_SUPPORT[target];
  const ported = [];
  const dropped = [];
  const unmappedTools = new Set();
  for (const [event, list] of Object.entries(groups)) {
    const as = support[event];
    if (!as) { dropped.push(event); continue; }
    ported.push({ event, as, count: list.length });
    if (!TOOL_EVENTS.has(event)) continue;
    for (const h of list) {
      for (const tool of matcherTools(h.matcher) ?? []) {
        if (CLAUDE_ONLY_TOOLS.has(tool) || tool.startsWith("mcp__")) continue;
        const seen = target === "codex" ? CODEX_HOOKED_TOOLS.has(tool)
          : target === "antigravity" ? !!CLAUDE_TO_ANTIGRAVITY[tool]
          : target === "vibe" ? VIBE_HOOKED_TOOLS.has(tool)
          : Object.values(HOST_TOOLS.opencode).some((names) => names.includes(tool));
        if (!seen) unmappedTools.add(tool);
      }
    }
  }
  return { groups, ported, dropped, unmappedTools: [...unmappedTools] };
}

/** The warnings a hook plan deserves. */
export function hookWarnings(target, plan, hostName) {
  const out = [];
  if (plan.dropped.length) out.push(`hooks: ${hostName} has no equivalent for ${plan.dropped.join(", ")}; those hooks are not ported`);
  if (plan.unmappedTools.length) out.push(`hooks: ${hostName} does not hook ${plan.unmappedTools.join(", ")}; matchers naming only those tools never fire there`);
  return out;
}

/** One line per ported event, for the CLI's report. */
export function hookSummary(plan) {
  if (!plan.ported.length) return [];
  return [`- hooks: ${plan.ported.map((p) => `${p.event}${p.as === p.event ? "" : ` -> ${p.as}`}`).join(", ")}`];
}

/**
 * The part of the generated adapters that runs a Claude Code hook and reads
 * its answer. Embedded as source in each adapter, which must stay standalone.
 * Needs `spawn` (node:child_process) and `ROOT` in scope.
 */
export const RUNTIME_SOURCE = String.raw`
function runHook(hook, payload) {
  let command = hook.command.split("\${CLAUDE_PLUGIN_ROOT}").join(ROOT);
  // A hook may end with "; exit 0" so that a crash never blocks. Claude Code
  // runs it in a POSIX shell; Windows' cmd.exe glues the ";" to the argument
  // before it and the hook dies. The tail is applied here instead.
  let forced = null;
  const tail = command.match(/^([\s\S]*?)\s*;\s*exit\s+(\d+)\s*$/);
  if (tail) { command = tail[1]; forced = Number(tail[2]); }
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let child;
    try {
      child = spawn(command, {
        shell: true,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PROJECT_DIR: payload.cwd },
        windowsHide: true,
      });
    } catch (e) {
      return finish({ error: String(e) });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ error: "timeout" }); }, (hook.timeout || 60) * 1000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (e) => { clearTimeout(timer); finish({ error: String(e) }); });
    child.on("close", (code) => { clearTimeout(timer); finish({ code: forced === null ? code : forced, stdout, stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

/**
 * A Claude Code hook's answer, whatever the event: exit code 2 blocks (reason
 * on stderr); on exit 0 the JSON on stdout may deny, ask or allow a tool,
 * block, add context, or stop. Plain stdout of a prompt or session hook is
 * context, as in Claude Code. A hook that fails says nothing (fail open).
 */
function outcomeOf(result, event) {
  if (!result || result.error) return null;
  if (result.code === 2) return { block: true, reason: (result.stderr || "blocked by hook").trim() };
  if (result.code !== 0) return null;
  const text = (result.stdout || "").trim();
  if (!text) return null;
  let out;
  try { out = JSON.parse(text); } catch {
    return event === "UserPromptSubmit" || event === "SessionStart" || event === "SubagentStart" ? { context: text } : null;
  }
  if (!out || typeof out !== "object") return null;
  const h = out.hookSpecificOutput || {};
  const r = {};
  if (h.permissionDecision === "deny" || h.permissionDecision === "ask" || h.permissionDecision === "allow") {
    r.permission = h.permissionDecision;
    r.reason = h.permissionDecisionReason || "";
  }
  if (h.decision && typeof h.decision === "object" && (h.decision.behavior === "allow" || h.decision.behavior === "deny")) {
    r.permission = h.decision.behavior;
    r.reason = h.decision.message || "";
  }
  if (out.decision === "block") { r.block = true; r.reason = out.reason || r.reason || ""; }
  if (out.continue === false) { r.block = true; r.reason = out.stopReason || out.reason || r.reason || ""; }
  if (typeof h.additionalContext === "string" && h.additionalContext.trim()) r.context = h.additionalContext.trim();
  return Object.keys(r).length ? r : null;
}

/** Runs the hooks in order and folds their answers: deny beats ask beats allow, blocks and contexts add up. */
async function runAll(hooks, payload) {
  const acc = { block: false, reasons: [], contexts: [], permission: null, permissionReason: "" };
  const rank = { allow: 1, ask: 2, deny: 3 };
  for (const hook of hooks) {
    const o = outcomeOf(await runHook(hook, payload), payload.hook_event_name);
    if (!o) continue;
    if (o.block) { acc.block = true; if (o.reason) acc.reasons.push(o.reason); }
    if (o.context) acc.contexts.push(o.context);
    if (o.permission && (!acc.permission || rank[o.permission] > rank[acc.permission])) {
      acc.permission = o.permission;
      acc.permissionReason = o.reason || "";
    }
  }
  return acc;
}

/** The hooks of an event whose matcher accepts one of the values (tool names, a source, a type). */
function hooksFor(event, values) {
  return (HOOKS[event] ?? []).filter((h) => {
    if (!h.matcher || h.matcher === "*" || NO_MATCHER.includes(event)) return true;
    let re;
    try { re = new RegExp("^(?:" + h.matcher + ")$"); } catch { return false; }
    return values.some((v) => re.test(String(v)));
  });
}
const NO_MATCHER = ["UserPromptSubmit", "Stop"];

/** Hooks often sign their own reasons ("[Hypervibe] ..."); sign only the others. */
const sign = (reason) => (/^\s*\[/.test(reason) ? reason : "[" + NAME + "] " + reason);

/** Claude Code's tool_input from a host's arguments: camelCase keys get their snake_case twin. */
function snakeArgs(args) {
  const out = { ...(args ?? {}) };
  for (const [k, v] of Object.entries(args ?? {})) {
    const snake = k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    if (snake !== k && !(snake in out)) out[snake] = v;
  }
  return out;
}
`;
