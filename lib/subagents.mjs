// Subagents. A Claude Code skill often asks for one ("launch a subagent
// (Agent, type general-purpose)"), several at once in parallel, each with a
// fresh context: to judge a text or an image blind, to audit disjoint batches.
// Every host has its own way, and its own way of failing. The port rewrites
// the tool references in place, as for AskUserQuestion, and puts a short note
// at the top of each Markdown file that asks for a subagent: how to launch one
// on this host, in parallel, and what to do (and tell the user) when it cannot.
//
// Sources, checked on 2026-11-16:
// - Codex 0.160: developers.openai.com/codex/subagents (on by default,
//   built-in agents default/worker/explorer, `agents.enabled`), the spawn_agent,
//   wait_agent and view_image tools in the binary, `codex exec --help`.
// - OpenCode 1.18.34: packages/opencode/src/tool/task.ts (task tool,
//   subagent_type, a fresh child session unless task_id resumes one),
//   `opencode agent list` (general, explore), tool/read.ts (images).
// - Antigravity 1.5.9: the invoke_subagent schema in the agy binary
//   (Subagents[], each with TypeName, Role, Prompt, launched concurrently),
//   the built-in `self` agent, `agy -p` in `agy --help`.

/** The marker that keeps the note from being added twice. */
export const SUBAGENT_MARKER = "<!-- claude-plugin-port: subagents -->";

/** What, in a skill's text, asks for a Claude Code subagent. */
export const SUBAGENT_RE = /\bsub-?agents?\b|\bsous-agents?\b|\(\s*Agent\s*,|`Agent` tool|\bAgent tool\b|`Task` tool|\bTask tool\b|subagent_type/i;

/** The Agent tool explanation every note ends with: why the fallback must be said. */
const BLIND = "If none of this works, do the work yourself in this conversation and tell the user plainly that it was not done by a fresh agent: a judgment made here is not blind, so it is weaker, and the user should know.";

export const SUBAGENTS = {
  codex: {
    tool: "spawn_agent",
    // Replaces "Agent, type general-purpose" inside parentheses.
    call: "`spawn_agent`, agent type `default`",
    type: "agent type `default`",
    way: "`spawn_agent` (agent type `default`), `wait_agent` to collect, `codex exec` as a fallback",
    note: [
      "**Subagents on Codex.** Where this file asks for a subagent, spawn one with `spawn_agent` (agent type `default`), without forking this conversation's context, so that it starts fresh. Its message must stand on its own: every path to read, the task, and the exact answer format. For several subagents in parallel, spawn them all before waiting for any, then collect their answers with `wait_agent`. A subagent opens a local image with `view_image`.",
      "If the multi-agent tools are missing (`agents.enabled = false`), run each subagent as its own background shell command, `codex exec --ephemeral --skip-git-repo-check --sandbox read-only -o <answer file> [-i <image>] \"<self-contained message>\"`, and read the answer files once they are all written: each run is a fresh context.",
      BLIND,
    ],
  },
  opencode: {
    tool: "task",
    call: "the `task` tool, `subagent_type: general`",
    type: "subagent_type `general`",
    way: "the `task` tool (`subagent_type: general`), `opencode run` as a fallback",
    note: [
      "**Subagents on OpenCode.** Where this file asks for a subagent, call the `task` tool with `subagent_type: \"general\"` and no `task_id`: each call starts a child session with a fresh context that sees only its `prompt`. The prompt must stand on its own: every path to read, the task, and the exact answer format; the answer comes back as the task's result. For several subagents in parallel, put all the `task` calls in the same message. A subagent opens a local image with its `read` tool.",
      "If the `task` tool is unavailable, run each subagent as its own shell command, `opencode run \"<self-contained prompt>\"` (a new session each time), and read what it prints.",
      BLIND,
    ],
  },
  antigravity: {
    tool: "invoke_subagent",
    call: "`invoke_subagent`, type `self`",
    type: "type `self`",
    way: "`invoke_subagent` (type `self`, one entry per subagent), `agy -p` as a fallback",
    note: [
      "**Subagents on Antigravity.** Where this file asks for a subagent, call `invoke_subagent` with one entry per subagent in its `Subagents` list (the entries run concurrently, so one call launches them all in parallel): `TypeName` `self`, a short `Role`, and a `Prompt` that stands on its own, since the subagent does not see this conversation: every path to read, the task, and the exact answer format. A subagent opens a local image from its absolute path.",
      "If `invoke_subagent` is unavailable, run each subagent as its own background shell command, `agy -p \"<self-contained prompt>\" --output-format json`, and read the answers: each run is a fresh conversation.",
      BLIND,
    ],
  },
  // Vibe 3.2.1, read on 2026-12-04 in the built-in `vibe` skill: subagents are
  // started with `agents.spawn` (the former `task` tool is gone). One spawned
  // with only a name inherits the main agent's configuration; `config_name:
  // "explore"` is the built-in read-only one. Its argument names are not
  // published, so the note names the tool and leaves its schema to the model.
  vibe: {
    tool: "agents.spawn",
    call: "`agents.spawn`, a generic subagent",
    type: "a generic subagent",
    way: "`agents.spawn` (a generic subagent), `vibe -p` as a fallback",
    note: [
      "**Subagents on Mistral Vibe.** Where this file asks for a subagent, start one with the `agents.spawn` tool, following the tool's own schema, and give it no `config_name`: a generic subagent has this agent's tools (`config_name: \"explore\"` is read-only and only reads and searches files). Its instructions must stand on their own, since the subagent does not see this conversation: every path to read, the task, and the exact answer format. For several subagents in parallel, start them all before waiting for any. If a subagent reports that it cannot open an image it was asked to look at, do not guess for it.",
      "If `agents.spawn` is unavailable, run each subagent as its own shell command, `vibe -p \"<self-contained prompt>\" --output text`, and read what it prints: each run is a fresh session.",
      BLIND,
    ],
  },
};

/**
 * Rewrites the Claude Code tool references of a subagent request into the
 * host's: "(Agent, type general-purpose)", "type general-purpose",
 * `subagent_type: "general-purpose"`, "the Agent tool", "the Task tool".
 * The surrounding prose (any language) is kept.
 */
export function rewriteSubagentTools(text, s) {
  return text
    .replace(/\(\s*Agent\s*,\s*type\s+["'`]?general-purpose["'`]?\s*\)/g, () => `(${s.call})`)
    .replace(/`subagent_type\s*[:=]\s*["']?general-purpose["']?`/g, () => s.type)
    .replace(/\bsubagent_type\s*[:=]\s*["'`]?general-purpose["'`]?/g, () => s.type)
    .replace(/\btype\s+["'`]?general-purpose["'`]?/g, () => s.type)
    .replace(/`(?:Agent|Task)` tool\b|\b(?:Agent|Task) tool\b/g, () => `\`${s.tool}\` tool`);
}

/** The note, as a Markdown blockquote preceded by the marker. */
export function subagentNote(s) {
  return `${SUBAGENT_MARKER}\n${s.note.map((p) => `> ${p}`).join("\n>\n")}\n`;
}

/**
 * Puts the note right after the frontmatter (or at the top), once. A text
 * that already carries the marker is returned as is: converting a port again
 * changes nothing.
 */
export function addSubagentNote(text, s) {
  if (text.includes(SUBAGENT_MARKER)) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const note = subagentNote(s).split("\n").join(eol);
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return note + eol + text;
  const head = m[0].endsWith("\n") ? m[0] : m[0] + eol;
  return head + eol + note + eol + text.slice(m[0].length).replace(/^(?:\r?\n)+/, "");
}

/**
 * The full pass: tool references rewritten, note added. `asked` says whether
 * the original text asked for a subagent (the caller counts the skills).
 */
export function mapSubagents(text, target) {
  const s = SUBAGENTS[target];
  if (!s || !SUBAGENT_RE.test(text)) return { text, asked: false };
  return { text: addSubagentNote(rewriteSubagentTools(text, s), s), asked: true };
}
