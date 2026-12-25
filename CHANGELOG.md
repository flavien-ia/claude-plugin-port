# Changelog

## 0.8.0 - 2026-12-25

Found while porting a plugin that builds other Claude Code plugins (Harness Creator), whose guards were replayed with what each host really sends them.

- `ports.json`: `verbatim`, the files and folders a port carries byte for byte. A plugin that builds other Claude Code plugins writes Claude Code's anchors into them on purpose; the engine rewrote those like any other.
- `ports.json`: `excludeHooks`, the hooks a port leaves out (every target, or keyed by target), named by a piece of their command. For a line written for a POSIX shell: run through `cmd.exe`, `node -e '...' 2>/dev/null || echo "..."` printed its fallback at every session on OpenCode, Antigravity and Vibe.
- Codex: hook commands ending with `; exit N` get a `commandWindows` form, without that tail. Codex runs `hooks/hooks.json` itself, on Windows through `cmd.exe` or through the shell of the conversation (PowerShell most often), and no tail suits both: `; exit 0` works in PowerShell and dies in `cmd.exe`, `& exit /b 0` the other way round, and a hook that dies fails open, in silence. Seen in a real conversation on codex-cli 0.160.0, where a guard let through what it refuses. The 0.7.0 fix covered the generated adapters only.
- `SKILL.port.md` (any `<file>.port.md` in a skill folder): one text for every port, a host's own variant winning over it, with `{{port.host}}`, `{{port.target}}`, `{{port.unzipInto}}` and `{{port.reload}}` filled in for each host. For an update skill written once.
- Fix (Mistral Vibe): plugins are reloaded by `/reload-plugins` or a new session; `/reload` reloads configuration and skills from disk, not plugins. The installer's answer, the CLI and the READMEs said `/reload`.
- README: "How each host updates a plugin" (where it lives, what an update is, what the installer does, how the new version is loaded), and what Codex does with an `ask` decision and with `apply_patch`.
- `describeSource(files, { target })`: with a target, the hooks are those of that port.
- OpenCode: `--ask-mode mirror` (`askMode: "mirror"`). An `ask` decision is left to OpenCode where its own permission rules ask for that very command, so that OpenCode opens a real confirmation, and is treated as `soft` everywhere else. `pass` left a hole wherever a hook's pattern was finer than the fragment's wildcards; `soft` never opens a confirmation. How OpenCode matches a command against a pattern was measured on 1.18.34 (README, "What an `ask` decision becomes on OpenCode").
- Mistral Vibe: an ask mode the adapter does not know is treated as `soft`, not as `pass` (a bundle built with `askMode: "mirror"` for OpenCode shares its options with the other targets).
- OpenCode: an ask mode the guard does not know is treated as `soft` too.
- `ports.json`: `keepText`, exact texts a port never rewrites. For a file that bears the name of Claude Code's rules file and is not one (a document of the folder the plugin manages).
- Fix (Codex): an MCP server that lives in the plugin (`${CLAUDE_PLUGIN_ROOT}/...` in `.mcp.json`) never started, in silence: Codex fills in no anchor there. It is now a relative path with `"cwd": "."`, which Codex resolves from the plugin's folder. Seen in a real conversation on codex-cli 0.160.0.

## 0.7.1 - 2026-12-05

- Fix: path anchors in `templates/` are rewritten like those of skills and scripts (`${CLAUDE_SKILL_DIR}/../..` and `${CLAUDE_PLUGIN_ROOT}` become the install path). A template is often an instruction a skill reads, and it kept an anchor no other host knows, without a warning. An anchor left over there is now reported. The rest of a template stays as it is. Found with HyperBD 0.17.0.

## 0.7.0 - 2026-12-04

- Mistral Vibe as a fourth target (`--target vibe`): a native Agent Plugins 1.0 package under `~/.vibe/plugins/<name>/` (`plugin.json`, converted skills, scripts, templates, `mcp.json` with `${PLUGIN_ROOT}`), `AGENTS.md` and `~/.vibe/AGENTS.md` as rules files, `ask_user_question`, subagents through `agents.spawn`, a bundle that unzips into `~/.vibe` and carries the installer, and the command `claude-plugin-to-vibe`. Hooks run through `ai.mistral.vibe/hooks.toml` and a generated adapter (PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, Stop, SessionEnd, Notification); Vibe has no `ask`, so `--ask-mode soft` (default) denies once and lets the identical call through after the user agreed. Checked against Vibe 3.2.1 with its own plugin inspector and with its `pre_tool` payloads, not in a real session.
- Fix (Windows, OpenCode and Antigravity adapters): a hook command ending with `; exit 0` died in `cmd.exe`, which glues the `;` to the argument before it, so the hook never answered and its deny was lost. The adapter now applies that tail itself. Found with Hypervibe 3.4.37, whose guard is written that way.
- Tests: line endings are LF on every machine (`.gitattributes`), since fixtures and generated text are compared byte for byte; the local Hypervibe test no longer counts the plugin's own test bench, which names `${CLAUDE_*}` on purpose, as a miss.

## 0.6.0 - 2026-11-16

- Hooks: every Claude Code hook event is carried where the host has a counterpart, not only PreToolUse. On OpenCode the generated plugin runs PostToolUse (`tool.execute.after`: a block reason or added context follows the tool output), PermissionRequest (`permission.ask`), UserPromptSubmit (`chat.message`), SessionStart and SubagentStart (`session.created`, context in the system prompt), Stop and SubagentStop (`session.idle`: a Stop block prompts the session again with the reason, three times in a row at most), PreCompact (`experimental.session.compacting`), SessionEnd (`session.deleted`) and Notification (`permission.asked`). On Antigravity the adapter adds PostToolUse and PostToolUseFailure (answers reach the model through `PreInvocation`), UserPromptSubmit (`PreInvocation`, once per new user message; a block ends the turn with the reason shown to the user), SessionStart and SubagentStart (`injectSteps`), Stop and SubagentStop (`"decision": "continue"`). Each hook runs unchanged, fed the JSON Claude Code feeds it, `tool_input` with Claude Code's argument names. Events without a counterpart are reported per host, Codex included (`PostToolUseFailure`, `Notification`).
- Hook matchers name more tools: OpenCode's `read`, `edit`, `write`, `apply_patch`, `glob`, `grep`, `webfetch`, `websearch`, `task`, `todowrite`, `skill`, `question`; Antigravity's `replace_file_content`, `multi_replace_file_content`, `find_by_name`, `grep_search`, `list_dir`, `read_url_content`, `search_web`, `invoke_subagent`, `ask_question`. A matcher naming only tools the host does not hook is reported; `PowerShell` joins the Claude-only tools.
- Subagents: a skill that launches one (`(Agent, type general-purpose)`, `subagent_type: "general-purpose"`, the Agent or Task tool) is rewritten for the host, as `AskUserQuestion` already was: `spawn_agent` with agent type `default` on Codex, the `task` tool with `subagent_type: general` on OpenCode, `invoke_subagent` with type `self` on Antigravity. A note after the frontmatter says how to run several in parallel with a fresh context, gives a subprocess fallback (`codex exec --ephemeral`, `opencode run`, `agy -p`), and asks the model to tell the user when the work could not be done by a fresh agent, since a judgment made in the conversation is not blind. Added once, kept in place on a second conversion; the port lists the skills concerned.
- Sources: Codex's hooks and subagents pages and Codex 0.160 itself, OpenCode's plugin SDK 1.18.30 and source at 1.18.34, the hooks guide and schemas shipped in `agy` 1.5.9. PreToolUse stays checked on real machines; the new events and the subagent notes are tested against fixtures only.

## 0.5.1 - 2026-10-05

- Antigravity: `.claude-plugin/plugin.json` stays in the port. A plugin's scripts may read their own name or version in it (license clients, update checks), and 0.5.0 left them without it. Only `.mcp.json`, `hooks/hooks.json` and `hooks/opencode.permission.json`, which nothing reads at run time, stay out.

## 0.5.0 - 2026-10-05

- Google Antigravity, a third host: `--target antigravity` and a new command, `claude-plugin-to-antigravity`. The port is a native Antigravity plugin in `~/.gemini/config/plugins/<name>/`, read by the desktop app and the `agy` CLI: `plugin.json`, the converted skills, `mcp_config.json` (remote servers as `serverUrl`), and a `hooks.json` whose adapter runs the PreToolUse hooks with the payload Claude Code feeds them. A `deny` blocks, an `ask` opens Antigravity's permission dialog with the hook's reason, and no opinion prints nothing (Antigravity reads an empty `{}` as a refusal). Rules go to `AGENTS.md`, `AskUserQuestion` to the `ask_question` tool, `SKILL.antigravity.md` variants are picked up. Bundles unzip into `~/.gemini/config`; their installer updates the plugin folder in place with a copied backup, because a running Antigravity holds it open. Checked on a real machine: hooks in the app and in `agy` (a deny holds even under `--dangerously-skip-permissions`), PowerShell as the agent's shell on Windows, plugin rules and MCP servers loaded, 88 skills listed with full descriptions.
- Codex check built in: Codex 0.159 stopped shipping the `plugin-creator` skill and its `validate_plugin.py`, so on an up-to-date Codex the validation was silently skipped. The converter now checks the built plugin itself (manifest keys, strict semver, the `interface` block, each skill's frontmatter), and still runs Codex's validator when an older Codex has it, in UTF-8 on Windows.
- Test: the real-plugin test follows the guard's current wording.

## 0.4.0 - 2026-09-15

- Three packages instead of one: `claude-plugin-port` is the engine (library API, bundles, installer, and a generic `--target` command); `claude-plugin-to-codex` and `claude-plugin-to-opencode` are one command each, bound to their host, with a help and a README that speak that host only. The repository moved to `github.com/flavien-ia/claude-plugin-port` (the old address redirects). The marker (`.claude-plugin-to-codex.json`), the installer file name and the backups folder keep their historical name: installed ports and update flows rely on them.
- Skill names: a name outside lowercase letters, digits and single hyphens is renamed to what Codex's skill validator and OpenCode ask for. A leading `_` becomes the internal prefix (`<plugin name>-` by default, `--internal-prefix` to choose), and every mention of the skill follows: folder, `name:` line, paths, `plugin:skill` references, commands, templates and scripts, matched as whole names only. A rename that would collide with another skill stops the conversion. `--keep-skill-names` keeps the names as they are.
- Frontmatter: a ported `SKILL.md` keeps only `name`, `description`, `license` and `metadata`, the keys Codex's skill validator accepts. `compatibility` goes with the Claude Code keys: it describes Claude Code, and rebranding it produced "Codex or Codex". Any unexpected key is dropped with a warning.
- Anchors: the bare forms `$CLAUDE_SKILL_DIR` and `$CLAUDE_PLUGIN_ROOT` are rewritten like the braced ones, and reported when left over.
- `ports.json` at the plugin root states what every port needs: `internalPrefix`, `exclude` (one list, or lists keyed by target) and `keepSkillNames`. It does not ship in the port. On the command line, `--exclude-skill` adds to its list and `--ports` points to another file; in the API, `excludeSkills` and `ports` do the same. Mentions of an excluded skill left in other files are reported.
- Host variants: `SKILL.codex.md` or `SKILL.opencode.md` next to a `SKILL.md` replaces it in that host's port (any `<file>.<host>.md` in a skill folder), and no variant file ships.
- Bundles carry `.claude-plugin-to-codex.install.mjs`, a standalone installer that updates the plugin from an unpacked newer bundle: backup outside the folders the host scans, swap with rollback, Codex marketplace entry kept in step with the other entries untouched, `codex plugin add` to refresh Codex's cache, OpenCode's generated plugin replaced along with the skills.
- The marker file records `renamedSkills` and `excludedSkills` (and `installer` in bundles); `convertFiles()` and `buildBundle()` return them with `skillCount`.

## 0.3.0 - 2026-09-13

- Portable bundles (`--bundle <dir>`, and `buildBundle()` for servers): the converted plugin laid out so that unzipping it in one known folder installs it. Anchors are written as `$HOME/<path>`, which bash and PowerShell both expand. Codex: unzip in the home folder (`plugins/<name>/` + `.agents/plugins/marketplace.json`). OpenCode: unzip in `~/.config/opencode` (`skills/<name>/` + `plugins/<name>-guard.js`).
- In-memory API: `convertFiles()`, `describeSource()`, `codexManifest()`, `mcpFromClaude()` in `claude-plugin-to-codex/convert`; `buildBundle()` in `claude-plugin-to-codex/bundle`. No disk, no environment: a web server can convert an archive on download.
- OpenCode: the generated plugin now carries the MCP servers and permission rules into OpenCode's configuration through its `config` hook when it loads. `opencode.json` is left alone by default; `--write-config` also merges them into the file.
- OpenCode: the plugin resolves its root from the home folder in bundles, from a baked path in local installs.

## 0.2.0 - 2026-09-13

- New target: OpenCode (`--target opencode`, or the `claude-plugin-to-opencode` bin). Installs the plugin under `~/.config/opencode/skills/<name>/`, generates a guard plugin that runs the Claude Code PreToolUse hooks, merges MCP servers and an optional permission fragment (`hooks/opencode.permission.json`) into `opencode.json`, and picks the rules file (`--rules-file auto|agents|claude`).
- Codex: `hooks/` is now carried verbatim. Codex runs a plugin's `hooks/hooks.json` natively and sets `CLAUDE_PLUGIN_ROOT`; `deny` works, `ask` is not supported by Codex yet.
- Rules-file paths are rewritten in scripts too (`path.join(homedir, ".claude", "CLAUDE.md")`, `~/.claude/CLAUDE.md`), not only in skill texts.
- Frontmatter: `allowed-tools` and `argument-hint` are dropped along with `user-invocable`.
- `--short-descriptions` keeps the first sentence of each skill description (Codex budgets its catalog to 2% of the context).
- `AskUserQuestion` is mapped to the host's way of asking; "Claude Code" becomes the host's name in skill texts (`--no-rebrand` to keep).
- A hand-typed `~/.claude/plugins/marketplaces/<x>/<name>` path is rewritten like an anchor, with a warning.
- Codex install: finds the CLI binary when it is not on PATH (Windows app), reinstalls when the plugin is already present.
- Tests (`node --test`), fixture plugin, split into `lib/` modules.

## 0.1.1 - 2026-06-28

- Rewrite `${CLAUDE_PLUGIN_ROOT}`, guard string `defaultPrompt`, transform text assets.

## 0.1.0 - 2026-06-27

- First release: convert a Claude Code plugin into a native Codex plugin.
