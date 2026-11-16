// One Claude Code hook for every event, answering the way Claude Code reads
// answers. Each run appends "<event> <tool or detail>" to $HOOK_LOG when set,
// so a test can see which events reached the hook.
import fs from "node:fs";

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (raw += c));
process.stdin.on("end", () => {
  const p = JSON.parse(raw || "{}");
  const ev = p.hook_event_name;
  const input = p.tool_input ?? {};
  if (process.env.HOOK_LOG) fs.appendFileSync(process.env.HOOK_LOG, `${ev} ${p.tool_name ?? p.source ?? p.agent_type ?? p.notification_type ?? p.reason ?? ""}`.trim() + "\n");
  const json = (o) => process.stdout.write(JSON.stringify(o));
  const context = (text) => json({ hookSpecificOutput: { hookEventName: ev, additionalContext: text } });
  switch (ev) {
    case "PreToolUse":
      if (/rm\s+-rf\s+\//.test(input.command ?? "")) json({ hookSpecificOutput: { hookEventName: ev, permissionDecision: "deny", permissionDecisionReason: "no rm -rf /" } });
      else if (/secret/.test(input.file_path ?? "")) { process.stderr.write("secrets stay closed"); process.exit(2); }
      break;
    case "PostToolUse": {
      const out = typeof p.tool_response === "string" ? p.tool_response : JSON.stringify(p.tool_response ?? "");
      if (/FAIL/.test(out)) json({ decision: "block", reason: "the tests failed, fix them" });
      else context(`checked after ${p.tool_name}`);
      break;
    }
    case "PostToolUseFailure": context(`the call failed: ${p.error}`); break;
    case "PermissionRequest":
      json({ hookSpecificOutput: { hookEventName: ev, decision: { behavior: /deploy/.test(input.command ?? "") ? "deny" : "allow", message: "deploys are manual" } } });
      break;
    case "UserPromptSubmit":
      if (/forbidden/.test(p.prompt ?? "")) json({ decision: "block", reason: "that word is forbidden here" });
      else process.stdout.write(`Context for the prompt: ${p.prompt}`);
      break;
    case "SessionStart": context(`session context (${p.source})`); break;
    case "SubagentStart": context("subagent context"); break;
    case "Stop": if (!p.stop_hook_active) json({ decision: "block", reason: "run the tests before stopping" }); break;
    case "PreCompact": context("keep the decisions"); break;
    default: break; // SubagentStop, SessionEnd, Notification: side effects only
  }
  process.exit(0);
});
