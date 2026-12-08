# claude-plugin-to-vibe

Ports a [Claude Code](https://docs.anthropic.com/en/docs/claude-code) plugin to [Mistral Vibe](https://github.com/mistralai/mistral-vibe), as a native Vibe plugin.

```bash
npx claude-plugin-to-vibe --source ./my-plugin
```

Then type `/reload-plugins` in Vibe (or start a new session): the plugin is there, and each skill answers to `/<plugin>:<skill>`.

Vibe loads a Claude Code plugin as it is, but it rewrites nothing in the skills' text: `${CLAUDE_SKILL_DIR}` stays unset, `CLAUDE.md` is never read, the tools a skill names do not exist there, and the plugin's hooks do not run. This command writes a native package instead, which Vibe prefers:

| In the Claude Code plugin | In the Vibe plugin |
|---|---|
| `.claude-plugin/plugin.json` | `plugin.json` (Agent Plugins 1.0, `ai.mistral.vibe` extension) |
| `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PLUGIN_ROOT}` | the install path, `~/.vibe/plugins/<name>` |
| the `CLAUDE.md` rules file, project and global | `AGENTS.md`, `~/.vibe/AGENTS.md` |
| skill names such as `_helper` | `<prefix>helper` (lowercase, digits, single hyphens) |
| `AskUserQuestion` | the `ask_user_question` tool |
| the Agent tool, `subagent_type: "general-purpose"` | `agents.spawn`, a generic subagent, with a note on how to launch one |
| `.mcp.json` | `mcp.json` (stdio and streamable HTTP, `${PLUGIN_ROOT}`; `sse` is left out and reported) |
| `hooks/hooks.json` | `ai.mistral.vibe/hooks.toml` and an adapter that runs the same hook commands |

## Hooks

The adapter feeds the plugin's hooks what Claude Code feeds them and translates their answers: `PreToolUse` on `pre_tool` (commands started in the background count as `Bash` too), `PostToolUse`, `UserPromptSubmit`, `SessionStart`, `Stop`, `SessionEnd`, `Notification`. A `deny` denies the call. Vibe has no `ask`: the call is denied once with the hook's reason and a request to ask the user, and the identical call passes if it comes back within ten minutes (`--ask-mode pass` lets it run instead).

## Flags

```
--plugins-dir <dir>   where to install (default: ~/.vibe/plugins; <project>/.vibe/plugins for one trusted project)
--bundle <dir>        write a portable bundle instead: unzip it into ~/.vibe, then /reload-plugins
--ask-mode <m>        soft (default) | pass
--exclude-skill <n>   leave a skill out (repeatable); a plugin states it once in its ports.json
--dry-run             preview, no writes
```

The full reference (ports.json, a text per host, bundles and their installer, the library API, limitations) is in the engine's README: [claude-plugin-port](https://github.com/flavien-ia/claude-plugin-port#readme).

Checked against Vibe 3.2.1 with its own plugin inspector and its `pre_tool` payloads. Not yet checked in a real session.

## License

MIT
