# claude-plugin-port

The engine that ports a [Claude Code](https://docs.anthropic.com/en/docs/claude-code) plugin to another host, as a plugin, not as a pile of copied skills. It has one command per host, published on its own:

```bash
npx claude-plugin-to-codex --source ./my-plugin       # OpenAI Codex
npx claude-plugin-to-opencode --source ./my-plugin    # OpenCode
npx claude-plugin-to-antigravity --source ./my-plugin # Google Antigravity
npx claude-plugin-to-vibe --source ./my-plugin        # Mistral Vibe
```

Each command speaks its host only: its help, its flags, its README ([Codex](packages/claude-plugin-to-codex/README.md), [OpenCode](packages/claude-plugin-to-opencode/README.md), [Antigravity](packages/claude-plugin-to-antigravity/README.md), [Mistral Vibe](packages/claude-plugin-to-vibe/README.md)). This package is what they share: the conversion, the bundles, the installer, the library API, and a generic command for scripts that serve every host:

```bash
npx claude-plugin-port --source ./my-plugin --target codex|opencode|antigravity|vibe [--bundle <dir>] [--dry-run]
```

A Claude Code plugin is a directory with `.claude-plugin/plugin.json`, `skills/`, and often `scripts/`, `templates/`, `hooks/` and `.mcp.json`. Codex, OpenCode and Antigravity all read the same `SKILL.md` format, but none knows Claude Code's path anchors, its rules file, its tool names or its hook wiring. The engine rewrites exactly those, and nothing else. Idempotent, zero dependencies, Node 18+.

## What gets rewritten

| In the plugin | Why | Codex | OpenCode | Antigravity |
|---|---|---|---|---|
| `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PLUGIN_ROOT}` in skills and scripts, braced or bare (`$CLAUDE_SKILL_DIR`) | every host runs skill commands with `cwd` = the user's project and no plugin variable | install path | install path | install path |
| a hand-typed `~/.claude/plugins/marketplaces/<x>/<name>` | same anchor, fragile form; reported as a warning | install path | install path | install path |
| `CLAUDE.md` in skills and scripts, `~/.claude/CLAUDE.md` and `path.join(homedir, ".claude", "CLAUDE.md")` | the host's rules file | `AGENTS.md`, `~/.codex/AGENTS.md` | `AGENTS.md`, `~/.config/opencode/AGENTS.md`, or kept as `CLAUDE.md` (see the OpenCode README) | `AGENTS.md`, `~/.gemini/AGENTS.md` |
| frontmatter keys other than `name`, `description`, `license`, `metadata` (`user-invocable`, `allowed-tools`, `argument-hint`, `compatibility`...) | Codex's skill validator accepts only those, and `compatibility` describes Claude Code | dropped | dropped | dropped |
| skill names outside lowercase letters, digits and single hyphens (typically `_helper`) | the naming rule of every host | renamed, every mention rewritten | renamed, every mention rewritten | renamed, every mention rewritten |
| unquoted frontmatter scalars with `: ` etc. | strict YAML parsers | quoted | quoted | quoted |
| `AskUserQuestion` | a Claude Code tool | "a direct question to the user" | "the `question` tool" | "the `ask_question` tool" |
| a subagent request: `(Agent, type general-purpose)`, `subagent_type: "general-purpose"`, "the Agent tool", "the Task tool" | the Agent tool is Claude Code's (see [Subagents](#subagents)) | `spawn_agent`, agent type `default` | the `task` tool, `subagent_type: general` | `invoke_subagent`, type `self` |
| the words "Claude Code" in skill texts | the model should not be told it runs somewhere else (`--no-rebrand` to keep) | "Codex" | "OpenCode" | "Antigravity" |
| skill descriptions (`--short-descriptions`) | Codex budgets its skill catalog to 2% of the context and shortens past that | first sentence | first sentence | first sentence |

The install path is absolute for a local install and `$HOME/<path>` in a bundle (bash and PowerShell both expand it inside double quotes). `templates/` is project payload: only the path anchors (a template may be an instruction a skill reads, naming the plugin's scripts) and the names of renamed skills are rewritten there, and an anchor that cannot be resolved (`${CLAUDE_SKILL_DIR}` alone, outside any skill) is reported. `hooks/` is carried verbatim: Codex runs `hooks/hooks.json` natively; on OpenCode a generated plugin runs the same hook commands through OpenCode's plugin hooks; on Antigravity a generated `hooks.json` and its adapter (`hooks/antigravity-guard.mjs`) do (see [Hooks](#hooks)), and the files nothing reads there (`.mcp.json`, `hooks/hooks.json`) stay out of the port; `.claude-plugin/plugin.json` stays, since a plugin's scripts may read their own version in it.

### Hooks

Every command hook of `hooks/hooks.json` runs unchanged, fed the JSON Claude Code feeds it (`hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input` with Claude Code's argument names, `prompt`, `stop_hook_active`...), with `CLAUDE_PLUGIN_ROOT` set, and its answer (exit code 2, `permissionDecision`, `decision: "block"`, `additionalContext`, plain stdout of a prompt or session hook) acts through what the host has:

| Claude Code event | Codex | OpenCode (generated plugin) | Antigravity (`hooks.json` + adapter) |
|---|---|---|---|
| `PreToolUse` | native | `tool.execute.before`: deny throws, ask follows `--ask-mode` | `PreToolUse`: deny blocks, ask opens the permission dialog |
| `PostToolUse` | native | `tool.execute.after`: a block reason or added context follows the tool output the model reads | `PostToolUse`: a block reason or added context reaches the model at its next call (`PreInvocation`) |
| `PostToolUseFailure` | not run | none | `PostToolUse` of a failed call |
| `PermissionRequest` | native | `permission.ask`: allow or deny the permission prompt | none |
| `UserPromptSubmit` | native | `chat.message`: a block refuses the prompt, context joins the system prompt of the next call | `PreInvocation`, once per new user message: a block ends the turn and shows the reason to the user, context becomes a system message |
| `SessionStart` | native | event `session.created`, context in the session's system prompt | `SessionStart`, context as a system message |
| `SubagentStart` | native | `session.created` of a child session | `SessionStart` of a subagent conversation |
| `Stop` | native | event `session.idle`: a block prompts the session again with the reason (three times in a row at most) | `Stop`: a block becomes `"decision": "continue"` |
| `SubagentStop` | native | `session.idle` of a child session, run without continuing it | `Stop` of a subagent conversation |
| `PreCompact` | native | `experimental.session.compacting`, context added to the compaction prompt | none |
| `PostCompact` | native | none | none |
| `SessionEnd` | native | event `session.deleted` | none |
| `Notification` | not run | event `permission.asked` (permission prompts only) | none |

A hook whose event has no counterpart is left out, and the port says so. Matchers name Claude Code tools; the generated adapters match the host's tools under these names:

| Claude Code tool | Codex | OpenCode | Antigravity |
|---|---|---|---|
| `Bash` | shell and `exec_command` | `bash` | `run_command` |
| `Read` | not hooked | `read` | `view_file` |
| `Write`, `Edit`, `MultiEdit` | `apply_patch` | `write`, `edit`, `apply_patch` | `write_to_file`, `replace_file_content`, `multi_replace_file_content` |
| `Glob`, `LS`, `Grep` | not hooked | `glob`, `grep` | `find_by_name`, `list_dir`, `grep_search` |
| `WebFetch`, `WebSearch` | not hooked (hosted tools) | `webfetch`, `websearch` | `read_url_content`, `search_web` |
| `Agent` (formerly `Task`) | `spawn_agent` | `task` | `invoke_subagent` |
| `AskUserQuestion` | | `question` | `ask_question` |

A matcher that only names tools the host does not hook is reported. Claude-only tools (`Monitor`, `PowerShell`, `BashOutput`, `TodoWrite`, `NotebookEdit`...) are left out without a word: the host's shell is matched as `Bash`.

### Subagents

Claude Code skills often launch a subagent with the Agent tool, several at once, each with a fresh context: to judge a text or an image blind, or to audit disjoint batches. The port rewrites the tool references in place (see the table above) and puts a short note right after the frontmatter of each Markdown file that asks for a subagent, in the host's terms:

- **Codex**: `spawn_agent` (agent type `default`, without forking the conversation), all spawned before waiting, then `wait_agent`; `view_image` for an image. Multi-agent is on by default in Codex 0.160 (`agents.enabled`).
- **OpenCode**: the `task` tool with `subagent_type: "general"` and no `task_id`, which starts a child session that sees only its prompt; several `task` calls in one message run in parallel; `read` opens an image.
- **Antigravity**: `invoke_subagent`, one entry per subagent in its `Subagents` list (they run concurrently), `TypeName` `self`, a self-contained `Prompt`.
- **Mistral Vibe**: `agents.spawn`, with no `config_name`, which gives a generic subagent this agent's tools (the built-in `explore` one is read-only). The tool's argument names are not published, so the note names the tool and leaves its schema to the model; `vibe -p` is the fallback.

Each note gives a fallback for a host where the tool is missing (`codex exec --ephemeral --sandbox read-only -o <file>`, `opencode run`, `agy -p`, each a fresh context in a subprocess), and, when nothing works, tells the model to do the work in the conversation **and tell the user that it was not done by a fresh agent**, since a judgment made in the conversation is not blind. The note is added once (a marker comment keeps a second conversion from adding it again), the surrounding prose is kept in its language, and the port lists the skills concerned.

### Skill names

Codex's skill validator and the documentation of OpenCode and Antigravity all ask for names made of lowercase letters, digits and single hyphens. A leading `_`, the usual mark of an internal helper in a Claude Code plugin, becomes the internal prefix, `<plugin name>-` by default: `_helper` becomes `my-plugin-helper`. The folder, the `name:` line and every mention of the skill follow (paths, `plugin:skill` references, `/commands`, templates, scripts), matched as whole names only, so `_helper` is never rewritten inside `_helper-extra`. A rename that would collide with another skill stops the conversion.

`--internal-prefix hv` gives `hv-helper`. `--keep-skill-names` keeps the names as they are: both loaders accept them today, only the validators refuse them.

## The plugin's own settings: `ports.json`

A plugin can state once what each of its ports needs, in a `ports.json` at its root. Claude Code ignores the file, and it does not ship in the port.

```json
{
  "internalPrefix": "hv-",
  "exclude": { "opencode": ["add-routine", "_create-routine"] }
}
```

- `internalPrefix`: what a leading `_` becomes (see above).
- `exclude`: skills left out of the port, as one list for every target or as lists keyed by target. For a skill built on something the host does not have. Mentions of it left in other skills are reported, so their wording can say what to do when the skill is absent.
- `keepSkillNames`: `true` keeps the original names.
- `keepText`: exact texts the port never rewrites, wherever they are. For a file that bears the name of Claude Code's rules file and is not one (`"vault/CLAUDE.md"`, a document of the folder the plugin manages).
- `verbatim`: files the port carries byte for byte, as paths relative to the plugin root (one ending with `/` is a folder). Nothing is rewritten in them and nothing is reported about them. For a plugin that builds other Claude Code plugins: what it writes into them (a hook line with `${CLAUDE_PLUGIN_ROOT}`, a blueprint, a text copied as it is) must reach them in Claude Code's own terms, whatever the host the plugin itself runs in.
- `excludeHooks`: hooks left out of the port, as one list for every target or as lists keyed by target. Each entry is a piece of text; a command hook whose command holds it is not ported. For a hook that only makes sense in Claude Code, typically a line written for a POSIX shell (`node -e '...' 2>/dev/null || echo "..."`): the hosts that run hooks through `cmd.exe` on Windows misread it, and its fallback then speaks at every session.
- `hooks`: hooks that only the ports carry, shaped like `hooks/hooks.json` (`{ "hooks": { "PreToolUse": [ { "matcher": "...", "hooks": [ ... ] } ] } }`). They are added after the plugin's own, in every port, and never in Claude Code, which reads `hooks/hooks.json` alone. For a hook that does on another host what Claude Code's own settings already do, and would only cost a process at every action there.

Command-line flags win over the file: `--internal-prefix`, `--keep-skill-names`, `--exclude-skill <name>` (added to the file's list, repeatable) and `--ports <file>` (another settings file).

### A text per host

When a skill works differently on one host, give it a variant next to its `SKILL.md`: `SKILL.codex.md` replaces `SKILL.md` in the Codex port, `SKILL.opencode.md` in the OpenCode port, `SKILL.antigravity.md` in the Antigravity port, `SKILL.vibe.md` in the Mistral Vibe port. Any `<file>.<host>.md` inside a skill folder works the same way. The variant goes through the same rewrites, and no variant file ships in any port. Claude Code reads `SKILL.md` only.

### One text for every port

Some things differ between Claude Code and all the other hosts at once, the update of the plugin first of all. `SKILL.port.md` (any `<file>.port.md` inside a skill folder) replaces `<file>.md` in every port; a host's own variant, when there is one, wins over it. So that the same text is right everywhere, it may use the words the engine knows for each host:

| In the text | Codex | OpenCode | Antigravity | Mistral Vibe |
|---|---|---|---|---|
| `{{port.host}}` | Codex | OpenCode | Antigravity | Mistral Vibe |
| `{{port.target}}` | `codex` | `opencode` | `antigravity` | `vibe` |
| `{{port.unzipInto}}` | the home folder | `~/.config/opencode` | `~/.gemini/config` | `~/.vibe` |
| `{{port.reload}}` | Start a new Codex thread so it loads the new version (the Codex desktop app asks for a restart). | Start a new OpenCode session so it loads the new version. | Quit Antigravity completely and open it again so it loads the new version. | Type /reload-plugins in Vibe, or start a new session, so it loads the new version. |

They are filled in every Markdown file of a skill folder; a word the engine does not know is left as written. The installer a bundle carries says the same `reload` sentence in its answer (`next`).

## Bundles

`--bundle <dir>` writes a **portable** layout instead of installing: anchors are `$HOME`-relative, and unzipping the folder in one known place installs the plugin, with no command to type.

| Target | Unzip into | Contents |
|---|---|---|
| codex | the home folder | `plugins/<name>/` (the plugin) and `.agents/plugins/marketplace.json` (a personal marketplace listing it; keep yours and add the entry if you already have one). Then install it from Codex's plugin browser, or `codex plugin add <name>@personal`. |
| opencode | `~/.config/opencode` | `skills/<name>/` (the plugin) and `plugins/<name>-guard.js` (hooks, MCP servers and permission rules, root resolved from the home folder when it loads). Start a new session. |
| antigravity | `~/.gemini/config` | `plugins/<name>/` (the plugin, with `plugin.json`, `hooks.json` and `mcp_config.json`). Quit Antigravity and open it again: it discovers a new plugin folder only at startup. |
| vibe | `~/.vibe` | `plugins/<name>/` (the plugin, a native Agent Plugins 1.0 package with `plugin.json`, `mcp.json` and `ai.mistral.vibe/hooks.toml`). Type `/reload-plugins` in Vibe, or start a new session: no restart needed. |

Bundles use `AGENTS.md` and `--ask-mode pass` when a permission fragment exists.

### What an `ask` decision becomes on OpenCode

A Claude Code hook that answers `ask` opens a confirmation there. OpenCode's plugin hooks cannot open one; its own permission rules can. Three modes (`--ask-mode`, or `askMode` in the API):

| Mode | What happens to an `ask` | When to choose it |
|---|---|---|
| `soft` (default without a permission fragment) | The call is refused once with the reason and a request to ask the user; the identical command passes on its next attempt in the same session. Nothing keeps the model from trying again by itself: it slows down and tells, it does not guarantee an agreement. | No fragment. |
| `pass` (default with a fragment) | Left to OpenCode's rules, whatever they catch. A command the hook asks for and no rule matches runs without a question. | The fragment mirrors every `ask` of the hooks. |
| `mirror` | Left to OpenCode when its rules, as merged when the plugin loaded (the user's own included), ask for that very command: OpenCode opens its confirmation. Any other call is treated as `soft`. | The fragment mirrors what it can; the hooks' patterns are finer. |

`mirror` answers "OpenCode asks" only for a plain command. Measured on OpenCode 1.18.34 with `opencode debug agent build --tool bash --params '{"command": "..."}'`, which applies the rules without a model: `*` is any run of characters anywhere in a pattern; a pattern ending in ` *` also matches the command without arguments; the last matching rule wins; a compound command is matched one simple command at a time, including inside `$(...)`, backticks, braces, `if` and loops. It does not see through a variable set in front of a command (`FOO=1 git push`), a word in quotes (`git "push"`), `env`, `time`, `bash -c "..."`, nor a doubled space against a single one. For all of those, and for anything with quotes, `$`, a backslash, a backtick or a here-document, `mirror` falls back to `soft`.

### Updating from a newer bundle

Every bundle carries a standalone installer at the root of its plugin folder, `.claude-plugin-to-codex.install.mjs`, so a converted plugin can update itself from inside the host with nothing but Node. Unpack the newer bundle anywhere, then run the installer it contains:

```bash
node <unpacked>/plugins/<name>/.claude-plugin-to-codex.install.mjs --from <unpacked>    # Codex
node <unpacked>/skills/<name>/.claude-plugin-to-codex.install.mjs --from <unpacked>     # OpenCode
node <unpacked>/plugins/<name>/.claude-plugin-to-codex.install.mjs --from <unpacked>    # Antigravity
```

It moves the installed copy to `~/.claude-plugin-to-codex/backups/` (outside the folders the host scans, so the old skills are never loaded twice; the last three are kept), puts the new copy in its place, and brings the old one back if any step fails. On Codex it keeps the plugin's entry in `~/.agents/plugins/marketplace.json` without touching the other entries, then runs `codex plugin add <name>@<marketplace>` so Codex's cache follows (`--no-refresh` to skip). On OpenCode it replaces the generated plugin along with the skills. On Antigravity, which holds a running plugin's folder open (Windows then refuses to move it), it copies the installed version to the backup and updates the folder in place instead, copying the backup back if a step fails. It prints one JSON line; start a new thread or session afterwards (restart Antigravity). A plugin's own update command can do the same: download the bundle, unpack it, run the installer.

The marker each port carries (`.claude-plugin-to-codex.json`, with `target`, `sourceVersion` and `generator`), the installer's file name and the backups folder keep the engine's historical name: installed ports and update flows rely on them.

### How each host updates a plugin

None of the four hosts updates a plugin laid out as files the way Claude Code updates one from a marketplace. What each one does, read in the tools installed on one machine and in their documentation on 2026-12-08, without a real session unless said:

| | Codex (CLI 0.160) | OpenCode (1.18.34) | Antigravity (`agy` 1.5.25) | Mistral Vibe (3.2.1) |
|---|---|---|---|---|
| Where the plugin lives | the folder the marketplace entry names (`~/plugins/<name>`), and a copy Codex loads instead: `~/.codex/plugins/cache/<marketplace>/<name>/<version>/` | `~/.config/opencode/skills/<name>/` and `~/.config/opencode/plugins/<name>-guard.js` | `~/.gemini/config/plugins/<name>/` | `~/.vibe/plugins/<name>/` (a trusted project's `.vibe/plugins/` wins) |
| An update command | none (`codex plugin add`, `list`, `remove`; `marketplace upgrade` refreshes Git marketplaces only) | none for files (its `plugin` command and its automatic update are for npm packages) | none (`agy plugin install` refuses a plugin already installed) | none: a plugin is a folder |
| What an update is | replace the folder, then reinstall so the cache follows (`remove`, then `add`) | replace the files | replace the files in place (a running plugin's folder is held open) | replace the folder |
| What the installer does | swaps the folder, keeps the marketplace entry, runs `codex plugin add <name>@<marketplace>` | swaps the skills folder and the generated plugin | copies the installed version to the backup, updates in place | swaps the folder |
| The version | the manifest's carries the build time, so the cache key changes at each bundle | not read | shown to the user; raise it at each release | shown in `/plugins` only |
| Loading the new version | a new thread (the desktop app asks for a restart) | a new session | quit and open again | `/reload-plugins`, or a new session (`/reload` reloads configuration and skills, not plugins) |

So one update flow serves the four hosts, and a plugin writes it once (a `SKILL.port.md`, see above): say the version that runs (`.claude-plugin/plugin.json` in the plugin folder, and the port's marker for the host it was built for), get the newer bundle made for that same host, check it (a fingerprint, a signature: the engine does not sign), unpack it anywhere, run the installer it carries, then say `{{port.reload}}`. The installer refuses nothing about where the bundle comes from: checking it is the plugin's job, before the installer runs.

Not checked on a real machine: the reload step of each host after an update, and Vibe's most of all.

## As a library

```js
import { convertFiles, describeSource } from "claude-plugin-port/convert";
import { buildBundle } from "claude-plugin-port/bundle";

// files: [{ path: "skills/x/SKILL.md", content: "..." }, ...], plugin-root-relative
const { files, warnings, renamedSkills, excludedSkills } = buildBundle(files, { target: "opencode", generator: "my-site" });
// zip `files` yourself (JSZip, archiver...). Binary contents pass through untouched.
```

No disk, no environment lookups: a web server can convert an archive on download. `ports.json` is read from the files; the options `internalPrefix`, `keepSkillNames`, `excludeSkills` and `ports` (an object, or `null` to ignore the file) do what the flags do. `claude-plugin-port/cli` exposes `main(argv, { host, program })`, which the three commands call with their host set.

## Mistral Vibe

Vibe 3.2 loads a Claude Code plugin as it is (it sees `.claude-plugin/plugin.json`), but it rewrites nothing in the skills' text: `${CLAUDE_SKILL_DIR}` stays unset, `CLAUDE.md` is never read, and the tools a skill names do not exist there. `--target vibe` writes a native package instead, which Vibe prefers over any foreign marker: `plugin.json` (Agent Plugins 1.0, with the `ai.mistral.vibe` extension for the display name), the converted skills (each answers to `/<plugin>:<skill>`), the scripts and templates, and `mcp.json` (stdio and streamable HTTP, `${PLUGIN_ROOT}` in place of `${CLAUDE_PLUGIN_ROOT}`; an `sse` server is left out and reported). It installs under `~/.vibe/plugins/<name>/`, or `--plugins-dir <project>/.vibe/plugins` for one trusted project. The anchors become the install path: Vibe has no variable for a skill's folder.

**Hooks.** Vibe runs a native plugin's hooks from `ai.mistral.vibe/hooks.toml`. The port writes one entry per event and one adapter (`ai.mistral.vibe/claude-hooks.mjs`) that feeds the plugin's hooks what Claude Code feeds them and translates their answers: `PreToolUse` on `pre_tool` (shell commands started in the background, `process.start`, are matched as `Bash` too), `PostToolUse` on `post_tool`, `UserPromptSubmit` on `pre_agent`, `SessionStart` on `session_start`, `Stop` on `post_agent`, `SessionEnd` and `Notification` on theirs. Vibe has no `ask` decision: by default (`--ask-mode soft`) the call is denied once with the hook's reason and a request to ask the user, and the identical call passes if it comes back within ten minutes; `--ask-mode pass` lets it run. `PostToolUseFailure`, `PermissionRequest`, the subagent and compaction events have no counterpart and are reported.

Checked against Vibe 3.2.1 without calling a model: the port of a real plugin loads in Vibe's own plugin inspector (`vibe.core.plugins.inspection.inspect_plugin`) as `agent_plugins_1_0`, every skill and both hooks listed, no diagnostic, and the adapter denies and asks when fed Vibe's own `pre_tool` payloads. Not checked: a real session.

## Limitations

- Skills that spell out Claude Code specifics beyond what is rewritten (settings files, slash-command menus) keep saying them; read the port once, and write a host variant where the difference matters.
- A skill name assembled at run time (`"_" + name`) is not seen by the rename.
- Codex runs `hooks/hooks.json` itself, and ignores an `ask` decision: the hook run is marked failed and the action goes on (`unsupported_permission_decision_fails_open` in its source). A hook that must stop an action on Codex has to deny. It also changes files through one tool, `apply_patch`, whose hook receives the whole patch (`tool_input.command`), not a path and a content: a hook written for `Write` and `Edit` sees nothing there unless it reads the patch. On Windows Codex runs hook commands through `cmd.exe /C` or through the shell of the conversation (PowerShell most often); the port gives a `commandWindows` form without that tail to the commands ending with `; exit N`, since no tail runs in both, and nothing else is translated: a command written for a POSIX shell beyond that needs its own `commandWindows`, or `excludeHooks`.
- Hook events without a counterpart are left out and reported: `PostToolUseFailure` and `Notification` on Codex (which runs the others itself), `PostToolUseFailure` and `PostCompact` on OpenCode, `PermissionRequest`, `PreCompact`, `PostCompact`, `SessionEnd` and `Notification` on Antigravity. On OpenCode a `SubagentStop` block does not keep the subagent going, and `UserPromptSubmit` blocks by throwing from `chat.message`.
- The events beyond `PreToolUse` follow each host's documentation and schemas (Codex's hooks page, OpenCode's plugin SDK, the hooks guide and schema shipped in `agy` 1.5.9); they are tested against fixtures, not yet on a real machine.
- A subagent request is recognised by its words (`subagent`, `sub-agent`, `sous-agent`, the Agent or Task tool, `subagent_type`); a skill that describes one otherwise gets no note. Antigravity's `self` type and argument names come from the `agy` binary, not from published documentation.
- OpenCode's permission patterns are wildcards on the parsed command, less precise than a hook's regexes: the fragment mirrors, the hook decides.
- The hosts move fast. Tested with Codex CLI 0.160, OpenCode 1.18.34, and Antigravity (desktop app and `agy` CLI 1.2.17: PreToolUse hooks, permissions dialog and plugin MCP checked on a real machine). The other hook events and the subagent mappings were written against Codex 0.160, OpenCode 1.18.34 (plugin SDK 1.18.30) and `agy` 1.5.9.

## Development

```bash
node --test test/converter.test.mjs
```

The repository holds the engine at its root and the three commands under `packages/`; each command is a few lines that call the engine with its host set. Releases publish the three packages together, the commands pinned to the engine's minor version.

## License

MIT © 2026 Flavien Chervet
