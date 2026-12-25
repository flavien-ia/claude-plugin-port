import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { convertFiles, describeSource, planSkillNames } from "../lib/convert.mjs";
import { buildBundle, INSTALLER_FILE } from "../lib/bundle.mjs";
import { rewriteSkillNames } from "../lib/ports.mjs";
import { checkCodexPlugin, frontmatterFields } from "../lib/targets/codex-check.mjs";
import { checkAntigravityPlugin } from "../lib/antigravity.mjs";
import { hookPlan, hookWarnings } from "../lib/hooks.mjs";
import { renderGuardPlugin } from "../lib/guard.mjs";
import { SUBAGENTS, rewriteSubagentTools, addSubagentNote } from "../lib/subagents.mjs";
import { portSummary } from "../lib/ports.mjs";
import { checkVibePlugin, mcpForVibe, VIBE_SCHEMA } from "../lib/vibe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const BIN = path.join(ROOT, "bin", "claude-plugin-port.mjs");
const FIXTURE = path.join(here, "fixtures", "demo-plugin");
const fwd = (p) => p.replace(/\\/g, "/");

function run(args) {
  return execFileSync(process.execPath, [BIN, ...args], { encoding: "utf8" });
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cp2c-"));
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");
function fixtureFiles() {
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(a, r); else out.push({ path: r, content: fs.readFileSync(a, "utf8") });
    }
  };
  walk(FIXTURE, "");
  return out;
}
async function loadGuard(file, tag = "", client = undefined) {
  const { Guard } = await import(pathToFileURL(file).href + (tag ? `?${tag}` : ""));
  return Guard({ directory: os.tmpdir(), project: {}, worktree: os.tmpdir(), client });
}
/** Writes a bundle to a folder, as unzipping it would. */
function unpack(bundle, dir) {
  for (const f of bundle.files) {
    const p = path.join(dir, ...f.path.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content);
  }
  return dir;
}
const withVersion = (files, version) =>
  files.map((f) => (f.path === ".claude-plugin/plugin.json" ? { ...f, content: JSON.stringify({ ...JSON.parse(f.content), version }) } : f));
/** Runs the installer a bundle carries; never asks a real Codex to reinstall. */
function install(target, from, home) {
  const installer = path.join(from, target === "opencode" ? "skills" : "plugins", "demo-plugin", INSTALLER_FILE);
  try {
    return { code: 0, out: JSON.parse(execFileSync(process.execPath, [installer, "--from", from, "--home", home, "--no-refresh"], { encoding: "utf8" })) };
  } catch (e) {
    return { code: e.status, out: JSON.parse(e.stdout) };
  }
}

// ------------------------------------------------------------------ codex

test("codex: builds a validator-shaped plugin with hooks carried verbatim", () => {
  const t = tmp();
  const out = run(["--source", FIXTURE, "--target", "codex", "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install", "--no-validate"]);
  const root = path.join(t, "demo-plugin");
  const manifest = JSON.parse(read(root, ".codex-plugin", "plugin.json"));
  assert.equal(manifest.name, "demo-plugin");
  assert.match(manifest.version, /^1\.2\.3\+codex\.local-\d{14}$/);
  assert.equal(manifest.skills, "./skills/");
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.equal(manifest.license, "MIT");
  assert.ok(!("hooks" in manifest), "the hooks key is rejected by Codex's validator; discovery is by default location");
  assert.deepEqual(manifest.interface.defaultPrompt, ["Use the Demo Plugin plugin"]);

  assert.equal(read(root, "hooks", "hooks.json"), read(FIXTURE, "hooks", "hooks.json"), "hooks.json is byte-identical: Codex provides ${CLAUDE_PLUGIN_ROOT}");
  assert.ok(fs.existsSync(path.join(root, "hooks", "guard.mjs")));

  const skill = read(root, "skills", "hello", "SKILL.md");
  const r = fwd(root);
  assert.ok(skill.includes(`node "${r}/scripts/hello.mjs" --template "${r}/templates/note.txt"`), "anchors become absolute install paths");
  assert.ok(skill.includes(`cat "${r}/skills/hello/README.md"`));
  assert.ok(skill.includes(`node "${r}/scripts/hello.mjs" --help`), "the bare $CLAUDE_SKILL_DIR form is rewritten too");
  assert.ok(!skill.includes("${CLAUDE_") && !skill.includes("$CLAUDE_"), "no residual anchor");
  assert.ok(!/^(user-invocable|allowed-tools|argument-hint|compatibility):/m.test(skill), "only the portable frontmatter keys remain");
  assert.ok(!skill.includes("Codex or Codex"), "the compatibility line is gone, not rebranded");
  assert.match(skill, /^description: "Say hello: politely, .*"$/m, "colon inside the description gets quoted for strict YAML");
  assert.ok(skill.includes("Run the helper from Codex:"), "rebranded");
  assert.ok(skill.includes("use a direct question to the user with two options"), "AskUserQuestion mapped");
  assert.ok(skill.includes("project AGENTS.md and the global ~/.codex/AGENTS.md"), "rules files mapped, global path included");
  assert.ok(!skill.includes("CLAUDE.md"));
  assert.ok(skill.includes(`Delegate the rest to \`demo-plugin-internal\` (its instructions: \`${r}/skills/hello/../demo-plugin-internal/SKILL.md\`).`), "mentions follow the renamed skill");
  assert.ok(skill.includes("Never confuse it with `_internal-notes` or my_internal."), "only whole names are rewritten");

  assert.ok(!fs.existsSync(path.join(root, "skills", "_internal")), "the underscore folder is renamed");
  const internal = read(root, "skills", "demo-plugin-internal", "SKILL.md");
  assert.match(internal, /^name: demo-plugin-internal$/m);
  assert.ok(internal.includes(`Path: ${r}/skills/demo-plugin-internal`), "the anchor points at the renamed folder");
  assert.ok(!internal.includes("OpenCode edition"), "a variant written for another host never leaks");
  assert.ok(!fs.readdirSync(path.join(root, "skills", "demo-plugin-internal")).some((n) => /\.(codex|opencode)\.md$/.test(n)), "no variant file ships");
  assert.ok(read(root, "templates", "skills.txt").includes("Ask the `demo-plugin-internal` skill"), "templates follow the rename");

  const script = read(root, "scripts", "hello.mjs");
  assert.ok(script.includes(`path.join(process.cwd(), "AGENTS.md")`));
  assert.ok(script.includes(`path.join(os.homedir(), ".codex", "AGENTS.md")`), "segment-built global path rewritten");
  assert.equal(read(root, "templates", "note.txt"), read(FIXTURE, "templates", "note.txt").replace("${CLAUDE_PLUGIN_ROOT}", r), "in a template only the anchors move");
  assert.equal(read(root, ".mcp.json"), read(FIXTURE, ".mcp.json"));
  assert.deepEqual(JSON.parse(read(root, ".claude-plugin-to-codex.json")).renamedSkills, { _internal: "demo-plugin-internal" });

  const mk = JSON.parse(read(t, "mk.json"));
  assert.equal(mk.plugins[0].name, "demo-plugin");
  assert.equal(mk.plugins[0].source.path, "./plugins/demo-plugin");
  assert.match(out, /1 skill name\(s\) changed to what every host accepts \(_internal -> demo-plugin-internal\)/);
  assert.match(out, /No warnings\./);
});

test("codex: --short-descriptions keeps the first sentence, --no-rebrand keeps Claude Code", () => {
  const t = tmp();
  run(["--source", FIXTURE, "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install", "--no-validate", "--short-descriptions", "--no-rebrand"]);
  const skill = read(t, "demo-plugin", "skills", "hello", "SKILL.md");
  assert.match(skill, /^description: "Say hello: politely, in the user's language\."$/m);
  assert.ok(skill.includes("Run the helper from Claude Code:"));
  const internal = read(t, "demo-plugin", "skills", "demo-plugin-internal", "SKILL.md");
  assert.ok(!/^user-invocable/m.test(internal));
});

test("codex: --keep-skill-names, --internal-prefix and --exclude-skill shape the port", () => {
  const t = tmp();
  run(["--source", FIXTURE, "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install", "--no-validate", "--keep-skill-names"]);
  assert.match(read(t, "demo-plugin", "skills", "_internal", "SKILL.md"), /^name: _internal$/m);
  assert.ok(read(t, "demo-plugin", "skills", "hello", "SKILL.md").includes("Delegate the rest to `_internal`"));

  const t2 = tmp();
  const out = run(["--source", FIXTURE, "--plugins-dir", t2, "--marketplace-file", path.join(t2, "mk.json"), "--no-install", "--no-validate", "--internal-prefix", "dp", "--exclude-skill", "hello"]);
  assert.ok(fs.existsSync(path.join(t2, "demo-plugin", "skills", "dp-internal", "SKILL.md")), "the prefix is joined by a hyphen");
  assert.ok(!fs.existsSync(path.join(t2, "demo-plugin", "skills", "hello")));
  assert.match(out, /left out of the port: hello/);
  assert.match(out, /excluded skill "hello" is still mentioned in \d+ file\(s\): .*templates\/skills\.txt/, "a dangling mention is reported");
  const marker = JSON.parse(read(t2, "demo-plugin", ".claude-plugin-to-codex.json"));
  assert.deepEqual(marker.renamedSkills, { _internal: "dp-internal" });
  assert.deepEqual(marker.excludedSkills, ["hello"]);
});

test("codex: dry-run writes nothing", () => {
  const t = tmp();
  const out = run(["--source", FIXTURE, "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--dry-run"]);
  assert.ok(!fs.existsSync(path.join(t, "demo-plugin")));
  assert.ok(!fs.existsSync(path.join(t, "mk.json")));
  assert.match(out, /DRY-RUN/);
});

// ------------------------------------------------- one command per host

test("commands: claude-plugin-to-codex and claude-plugin-to-opencode bind their host and refuse the other", () => {
  // Each command imports the engine by its package name: a junction stands in
  // for the npm install during the test.
  const links = [];
  for (const cmd of ["claude-plugin-to-codex", "claude-plugin-to-opencode", "claude-plugin-to-antigravity"]) {
    const dir = path.join(ROOT, "packages", cmd, "node_modules");
    const link = path.join(dir, "claude-plugin-port");
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(link)) fs.symlinkSync(ROOT, link, "junction");
    links.push(dir);
  }
  const runCmd = (cmd, args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.join(ROOT, "packages", cmd, "bin.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) {
      return { code: e.status, out: String(e.stdout) + String(e.stderr) };
    }
  };
  try {
    const codex = runCmd("claude-plugin-to-codex", ["--source", FIXTURE, "--dry-run"]);
    assert.equal(codex.code, 0, codex.out);
    assert.match(codex.out, /== target: codex ==/);
    assert.match(codex.out, /DRY-RUN/);
    const oc = runCmd("claude-plugin-to-opencode", ["--source", FIXTURE, "--dry-run"]);
    assert.equal(oc.code, 0, oc.out);
    assert.match(oc.out, /== target: opencode ==/);
    const refused = runCmd("claude-plugin-to-codex", ["--source", FIXTURE, "--target", "opencode", "--dry-run"]);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /ports to Codex only\. For OpenCode, use npx claude-plugin-to-opencode/);
    const help = runCmd("claude-plugin-to-codex", ["--help"]).out;
    assert.match(help, /^claude-plugin-to-codex \d+\.\d+\.\d+ - port a Claude Code plugin to Codex\./m);
    assert.ok(/^Codex:/m.test(help) && !/^OpenCode:/m.test(help), "the Codex command shows Codex flags only");
    const helpOc = runCmd("claude-plugin-to-opencode", ["--help"]).out;
    assert.ok(/^OpenCode:/m.test(helpOc) && !/^Codex:/m.test(helpOc), "the OpenCode command shows OpenCode flags only");
    const ag = runCmd("claude-plugin-to-antigravity", ["--source", FIXTURE, "--dry-run"]);
    assert.equal(ag.code, 0, ag.out);
    assert.match(ag.out, /== target: antigravity ==/);
    const agRefused = runCmd("claude-plugin-to-antigravity", ["--source", FIXTURE, "--target", "codex", "--dry-run"]);
    assert.equal(agRefused.code, 1);
    assert.match(agRefused.out, /ports to Antigravity only\. For Codex, use npx claude-plugin-to-codex/);
    const helpAg = runCmd("claude-plugin-to-antigravity", ["--help"]).out;
    assert.match(helpAg, /^claude-plugin-to-antigravity \d+\.\d+\.\d+ - port a Claude Code plugin to Antigravity\./m);
    assert.ok(/^Antigravity:/m.test(helpAg) && !/^Codex:/m.test(helpAg) && !/^OpenCode:/m.test(helpAg), "the Antigravity command shows Antigravity flags only");
    const generic = run(["--help"]);
    assert.match(generic, /^claude-plugin-port \d+\.\d+\.\d+ - port a Claude Code plugin to Codex, OpenCode or Antigravity\./m);
    const marker = JSON.parse(fs.readFileSync(path.join((() => { const t = tmp(); run(["--source", FIXTURE, "--target", "codex", "--bundle", path.join(t, "b")]); return t; })(), "b", "plugins", "demo-plugin", ".claude-plugin-to-codex.json"), "utf8"));
    assert.match(marker.generator, /^claude-plugin-port \d+\.\d+\.\d+$/, "the engine signs what it writes");
  } finally {
    for (const dir of links) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ ports.json

test("ports.json: the plugin states its prefix and per-target exclusions once; flags win", () => {
  const t = tmp();
  const source = path.join(t, "src");
  fs.cpSync(FIXTURE, source, { recursive: true });
  fs.writeFileSync(path.join(source, "ports.json"), JSON.stringify({ internalPrefix: "dp-", exclude: { opencode: ["_internal"] } }));

  const codexOut = run(["--source", source, "--target", "codex", "--bundle", path.join(t, "codex")]);
  assert.ok(fs.existsSync(path.join(t, "codex", "plugins", "demo-plugin", "skills", "dp-internal", "SKILL.md")));
  assert.ok(!fs.existsSync(path.join(t, "codex", "plugins", "demo-plugin", "ports.json")), "the settings file is not shipped");
  assert.match(codexOut, /No warnings\./);

  const ocOut = run(["--source", source, "--target", "opencode", "--bundle", path.join(t, "oc")]);
  const ocSkills = path.join(t, "oc", "skills", "demo-plugin", "skills");
  assert.deepEqual(fs.readdirSync(ocSkills), ["hello"], "left out of OpenCode only");
  assert.match(ocOut, /excluded skill "_internal" is still mentioned in 2 file\(s\)/);

  run(["--source", source, "--target", "codex", "--bundle", path.join(t, "flag"), "--internal-prefix", "zz"]);
  assert.ok(fs.existsSync(path.join(t, "flag", "plugins", "demo-plugin", "skills", "zz-internal")));
});

test("ports.json: hooks only the ports carry join the plugin's own, never Claude Code's", () => {
  const t = tmp();
  const source = path.join(t, "src");
  fs.cpSync(FIXTURE, source, { recursive: true });
  const own = JSON.parse(fs.readFileSync(path.join(source, "hooks", "hooks.json"), "utf8"));
  const portOnly = { PreToolUse: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/port-only.mjs"', timeout: 30 }] }], Stop: [{ hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/port-only.mjs"' }] }] };
  fs.writeFileSync(path.join(source, "ports.json"), JSON.stringify({ hooks: { hooks: portOnly } }));

  // The source is left as it is: Claude Code reads it and never sees these.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(source, "hooks", "hooks.json"), "utf8")), own);

  run(["--source", source, "--target", "codex", "--bundle", path.join(t, "codex")]);
  const ported = JSON.parse(fs.readFileSync(path.join(t, "codex", "plugins", "demo-plugin", "hooks", "hooks.json"), "utf8"));
  const pre = ported.hooks.PreToolUse;
  assert.equal(pre.length, own.hooks.PreToolUse.length + 1, "the plugin's own hooks, then the port's");
  assert.deepEqual(pre.slice(0, own.hooks.PreToolUse.length), own.hooks.PreToolUse);
  assert.match(JSON.stringify(pre.at(-1)), /port-only\.mjs/);
  assert.ok(ported.hooks.Stop?.some((e) => JSON.stringify(e).includes("port-only.mjs")), "an event the plugin had none of gets the port's");

  // Every host reads the same: the hooks it is planned with include the port's.
  const files = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(a, r); else files.push({ path: r, content: fs.readFileSync(a, "utf8") });
    }
  };
  walk(source, "");
  const src = describeSource(files);
  assert.match(JSON.stringify(src.hooks.hooks.PreToolUse), /port-only\.mjs/);
  assert.equal(src.has.hooks, true);

  // A shape that is not hooks/hooks.json's is refused, with the file named.
  fs.writeFileSync(path.join(source, "ports.json"), JSON.stringify({ hooks: { PreToolUse: "node x.mjs" } }));
  assert.throws(() => run(["--source", source, "--target", "codex", "--bundle", path.join(t, "bad")]), /ports\.json/);
});

// --------------------------------------------------------------- opencode

test("opencode: install tree and a plugin that runs the hooks and injects mcp + permissions", async () => {
  const t = tmp();
  const cfgDir = path.join(t, "oc");
  fs.mkdirSync(cfgDir, { recursive: true });
  const userConfig = JSON.stringify({ $schema: "https://opencode.ai/config.json", model: "openai/gpt-x", permission: { bash: "allow" } }, null, 2);
  fs.writeFileSync(path.join(cfgDir, "opencode.json"), userConfig);
  const out = run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents"]);
  const root = path.join(cfgDir, "skills", "demo-plugin");
  const r = fwd(root);

  const skill = read(root, "skills", "hello", "SKILL.md");
  assert.ok(skill.includes(`node "${r}/scripts/hello.mjs" --template "${r}/templates/note.txt"`));
  assert.ok(skill.includes("Run the helper from OpenCode:"));
  assert.ok(skill.includes("use the `question` tool with two options"));
  assert.ok(skill.includes("project AGENTS.md and the global ~/.config/opencode/AGENTS.md"));
  assert.ok(!/^compatibility:/m.test(skill));
  const ocInternal = read(root, "skills", "demo-plugin-internal", "SKILL.md");
  assert.ok(ocInternal.includes("Internal, as OpenCode runs it."), "SKILL.opencode.md replaces SKILL.md in the OpenCode port");
  assert.match(ocInternal, /^name: demo-plugin-internal$/m, "the variant is renamed like the original");
  assert.deepEqual(fs.readdirSync(path.join(root, "skills", "demo-plugin-internal")), ["SKILL.md"], "the variant file itself does not ship");
  assert.ok(read(root, "scripts", "hello.mjs").includes(`path.join(os.homedir(), ".config", "opencode", "AGENTS.md")`));
  assert.ok(fs.existsSync(path.join(root, "hooks", "guard.mjs")));
  assert.equal(read(cfgDir, "opencode.json"), userConfig, "opencode.json is left alone by default");

  const guardFile = path.join(cfgDir, "plugins", "demo-plugin-guard.js");
  const guardSrc = read(guardFile);
  assert.ok(guardSrc.includes(`const ROOT = ${JSON.stringify(r)};`));
  assert.ok(guardSrc.includes('const ASK_MODE = "pass";'), "a permission fragment exists, so ask is left to OpenCode");
  assert.match(out, /No warnings\./);

  const hooks = await loadGuard(guardFile);
  // config injection: mcp servers and permission rules added, user keys kept, bare string widened
  const cfg = { model: "openai/gpt-x", permission: { bash: "allow" }, mcp: { context7: { type: "remote", url: "https://mine" } } };
  await hooks.config(cfg);
  assert.equal(cfg.model, "openai/gpt-x");
  assert.deepEqual(cfg.mcp.context7, { type: "remote", url: "https://mine" }, "an existing server is never replaced");
  assert.deepEqual(cfg.mcp["local-tool"], { type: "local", command: ["npx", "-y", "some-mcp"], environment: { TOKEN: "x" }, enabled: true });
  assert.deepEqual(cfg.permission.bash, { "*": "allow", "git push*": "ask", "git push*--dry-run*": "allow" });
  // the plugin really runs the Claude hook and blocks on deny
  const call = (command) => hooks["tool.execute.before"]({ tool: "bash", sessionID: "s1", callID: "c1" }, { args: { command } });
  await call("ls -la");
  await assert.rejects(call("rm -rf /"), /\[demo-plugin\] Refused: rm -rf \/ \(root=set\)/);
  await call("git push origin main"); // ask, pass mode
  await hooks["tool.execute.before"]({ tool: "read", sessionID: "s1", callID: "c2" }, { args: { filePath: "x" } }); // matcher Bash|Monitor: ignored
});

test("opencode: --write-config merges into opencode.json too, idempotently", () => {
  const t = tmp();
  const cfgDir = path.join(t, "oc");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "opencode.jsonc"), `{\n  // my comment\n  "model": "openai/gpt-x",\n}\n`);
  const out = run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents", "--write-config"]);
  assert.equal(read(cfgDir, "opencode.jsonc"), `{\n  // my comment\n  "model": "openai/gpt-x",\n}\n`, "a commented file is untouched");
  const sibling = JSON.parse(read(cfgDir, "opencode.json"));
  assert.ok(sibling.mcp.context7);
  assert.deepEqual(sibling.permission.bash, { "git push*": "ask", "git push*--dry-run*": "allow" });
  assert.match(out, /has comments, so it was left as is/);
  const before = read(cfgDir, "opencode.json");
  run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents", "--write-config"]);
  assert.equal(read(cfgDir, "opencode.json"), before);
});

test("opencode: soft ask mode blocks once, then lets the identical command through", async () => {
  const t = tmp();
  const cfgDir = path.join(t, "oc");
  run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents", "--ask-mode", "soft"]);
  const hooks = await loadGuard(path.join(cfgDir, "plugins", "demo-plugin-guard.js"), "soft");
  const call = (sessionID, command) => hooks["tool.execute.before"]({ tool: "bash", sessionID, callID: "c" }, { args: { command } });
  await assert.rejects(call("s1", "git push"), /A push publishes\.[\s\S]*explicit confirmation/);
  await call("s1", "git push"); // second identical attempt in the same session passes
  await assert.rejects(call("s2", "git push"), /A push publishes/); // another session asks again
});

test("opencode: mirror ask mode leaves the ask to OpenCode where its rules ask, and blocks once elsewhere", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  // A hook whose pattern is wider than any wildcard: it asks wherever the word appears.
  fs.writeFileSync(path.join(dir, "hooks", "ask.mjs"), 'let raw="";process.stdin.on("data",(c)=>(raw+=c)).on("end",()=>{const c=JSON.parse(raw||"{}")?.tool_input?.command??"";if(/push/i.test(c))process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",permissionDecisionReason:"A push publishes."}}));});\n');
  const render = (file) => fs.writeFileSync(file, renderGuardPlugin({ name: "mirror-plugin", root: { kind: "absolute", path: fwd(dir) }, hooks: [{ matcher: "Bash", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/ask.mjs"', timeout: 20 }], askMode: "mirror", permission: { bash: { "git* push *": "ask", "git* push *--dry-run*": "allow" } }, generator: "test" }));
  const file = path.join(dir, "mirror-guard.js");
  render(file);
  assert.ok(read(file).includes('const ASK_MODE = "mirror";'));
  const hooks = await loadGuard(file, "mirror");
  let n = 0;
  const call = (h, command) => h["tool.execute.before"]({ tool: "bash", sessionID: `s${(n += 1)}`, callID: "c" }, { args: { command } });
  // Before the configuration is merged, nothing is known of OpenCode's rules: the hook's own ask applies.
  await assert.rejects(call(hooks, "git push origin main"), /A push publishes\.[\s\S]*explicit confirmation/);
  const cfg = { permission: { bash: "allow" } };
  await hooks.config(cfg);
  assert.deepEqual(cfg.permission.bash, { "*": "allow", "git* push *": "ask", "git* push *--dry-run*": "allow" });
  // OpenCode asks for these itself: nothing is blocked here.
  for (const c of ["git push origin main", "git push", "git -C repo push origin main", "cd repo && git push origin main", "git status; git push origin main", "echo done | git push origin main"]) await call(hooks, c);
  // OpenCode would not ask for these (measured on 1.18.34), or the reading is unsure: blocked once, as in soft mode.
  for (const c of [
    "FOO=1 git push origin main",
    'git "push" origin main',
    "env git push origin main",
    "time git push origin main",
    'bash -c "true; git push origin main"',
    "bash <<EOF\ngit push origin main\nEOF",
    "echo $(git push origin main)",
    "git push --dry-run origin main", // a later rule of the plugin allows it: OpenCode stays silent
    "GIT PUSH origin main", // the two readings of the case disagree
    "pusher --all", // the hook asks, no rule matches
  ]) await assert.rejects(call(hooks, c), /explicit confirmation/, c);
  // Blocked once, then the identical command passes in the same session.
  const again = (command) => hooks["tool.execute.before"]({ tool: "bash", sessionID: "same", callID: "c" }, { args: { command } });
  await assert.rejects(again("env git push origin main"), /explicit confirmation/);
  await again("env git push origin main");
  // A rule the user wrote for the same pattern wins: OpenCode will not ask, so the hook does.
  const other = path.join(dir, "mirror-user-guard.js");
  render(other);
  const mine = await loadGuard(other, "mirror-user");
  await mine.config({ permission: { bash: { "git* push *": "allow" } } });
  await assert.rejects(call(mine, "git push origin main"), /explicit confirmation/);
  // A file tool has no shell rule to mirror: nothing changes for it.
  await hooks["tool.execute.before"]({ tool: "read", sessionID: "s", callID: "c" }, { args: { filePath: "x" } });
});

test("opencode: --rules-file claude keeps CLAUDE.md everywhere; --out must not be the config dir", () => {
  const t = tmp();
  const cfgDir = path.join(t, "oc");
  run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "claude"]);
  const skill = read(cfgDir, "skills", "demo-plugin", "skills", "hello", "SKILL.md");
  assert.ok(skill.includes("project CLAUDE.md and the global ~/.claude/CLAUDE.md"));
  assert.ok(read(cfgDir, "skills", "demo-plugin", "scripts", "hello.mjs").includes(`".claude", "CLAUDE.md"`));
  assert.throws(() => run(["--source", FIXTURE, "--target", "opencode", "--opencode-dir", t, "--out", t]), /folder of its own/);
});

// ---------------------------------------------------------------- bundles

test("bundle: portable layouts with $HOME anchors, for both hosts", async () => {
  const files = fixtureFiles();
  const codex = buildBundle(files, { target: "codex", generator: "test" });
  const paths = codex.files.map((f) => f.path);
  assert.ok(paths.includes("plugins/demo-plugin/.codex-plugin/plugin.json"));
  assert.ok(paths.includes("plugins/demo-plugin/hooks/hooks.json"));
  assert.ok(paths.includes(".agents/plugins/marketplace.json"));
  assert.ok(paths.includes(`plugins/demo-plugin/${INSTALLER_FILE}`), "the bundle carries its installer");
  assert.equal(codex.unzipInto, "$HOME");
  assert.equal(codex.skillCount, 2);
  const skill = codex.files.find((f) => f.path === "plugins/demo-plugin/skills/hello/SKILL.md").content;
  assert.ok(skill.includes('node "$HOME/plugins/demo-plugin/scripts/hello.mjs" --template "$HOME/plugins/demo-plugin/templates/note.txt"'), "anchors are $HOME-relative");
  assert.ok(skill.includes('cat "$HOME/plugins/demo-plugin/skills/hello/README.md"'));
  const mk = JSON.parse(codex.files.find((f) => f.path === ".agents/plugins/marketplace.json").content);
  assert.equal(mk.plugins[0].source.path, "./plugins/demo-plugin");
  assert.match(JSON.parse(codex.files.find((f) => f.path === "plugins/demo-plugin/.codex-plugin/plugin.json").content).version, /^1\.2\.3\+codex\.bundle-/);
  const marker = JSON.parse(codex.files.find((f) => f.path === "plugins/demo-plugin/.claude-plugin-to-codex.json").content);
  assert.equal(marker.installer, INSTALLER_FILE);
  assert.equal(marker.target, "codex");

  const oc = buildBundle(files, { target: "opencode", generator: "test" });
  const ocPaths = oc.files.map((f) => f.path);
  assert.ok(ocPaths.includes("skills/demo-plugin/skills/hello/SKILL.md"));
  assert.ok(ocPaths.includes("plugins/demo-plugin-guard.js"));
  assert.ok(ocPaths.includes(`skills/demo-plugin/${INSTALLER_FILE}`));
  assert.equal(oc.unzipInto, "$HOME/.config/opencode");
  const ocSkill = oc.files.find((f) => f.path === "skills/demo-plugin/skills/hello/SKILL.md").content;
  assert.ok(ocSkill.includes('node "$HOME/.config/opencode/skills/demo-plugin/scripts/hello.mjs"'));
  const guardSrc = oc.files.find((f) => f.path === "plugins/demo-plugin-guard.js").content;
  assert.ok(guardSrc.includes('const ROOT = path.join(os.homedir(), ...[".config","opencode","skills","demo-plugin"]);'), "root resolved at load time");
  // the bundled plugin resolves its root from the real home and still runs the hook
  const t = tmp();
  const guardFile = path.join(t, "demo-plugin-guard.js");
  fs.writeFileSync(guardFile, guardSrc);
  const home = path.join(os.homedir(), ".config", "opencode", "skills", "demo-plugin", "hooks");
  const hadHook = fs.existsSync(home);
  if (!hadHook) { fs.mkdirSync(home, { recursive: true }); fs.copyFileSync(path.join(FIXTURE, "hooks", "guard.mjs"), path.join(home, "guard.mjs")); }
  try {
    const hooks = await loadGuard(guardFile, "bundle");
    await assert.rejects(hooks["tool.execute.before"]({ tool: "bash", sessionID: "s", callID: "c" }, { args: { command: "rm -rf /" } }), /Refused: rm -rf \/ \(root=set\)/);
  } finally {
    if (!hadHook) fs.rmSync(path.join(os.homedir(), ".config", "opencode", "skills", "demo-plugin"), { recursive: true, force: true });
  }
  assert.equal(codex.warnings.length + oc.warnings.length, 0);
});

test("bundle: the CLI writes the layout to a directory", () => {
  const t = tmp();
  const out = run(["--source", FIXTURE, "--target", "codex", "--bundle", path.join(t, "b")]);
  assert.ok(fs.existsSync(path.join(t, "b", "plugins", "demo-plugin", "skills", "hello", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(t, "b", ".agents", "plugins", "marketplace.json")));
  assert.match(out, /unzip into:\s+\$HOME/);
});

// -------------------------------------------------------------- installer

test("installer (codex): installs, updates with a backup outside ~/plugins, keeps other marketplace entries, refuses a broken bundle", () => {
  const files = fixtureFiles();
  const home = tmp();
  fs.mkdirSync(path.join(home, ".agents", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(home, ".agents", "plugins", "marketplace.json"), JSON.stringify({ name: "mine", plugins: [{ name: "other", source: { source: "local", path: "./plugins/other" } }] }));
  const pluginDir = path.join(home, "plugins", "demo-plugin");

  const first = install("codex", unpack(buildBundle(files, { target: "codex", generator: "test" }), tmp()), home);
  assert.equal(first.code, 0, JSON.stringify(first.out));
  assert.equal(first.out.previousVersion, null);
  assert.equal(first.out.backup, null);
  assert.equal(first.out.refresh, null, "--no-refresh leaves Codex alone");
  assert.ok(fs.existsSync(path.join(pluginDir, "skills", "demo-plugin-internal", "SKILL.md")));
  let mk = JSON.parse(read(home, ".agents", "plugins", "marketplace.json"));
  assert.equal(mk.name, "mine", "the user's marketplace keeps its name");
  assert.deepEqual(mk.plugins.map((p) => p.name), ["other", "demo-plugin"]);

  const second = install("codex", unpack(buildBundle(withVersion(files, "1.2.4"), { target: "codex", generator: "test" }), tmp()), home);
  assert.equal(second.code, 0, JSON.stringify(second.out));
  assert.equal(second.out.previousVersion, "1.2.3");
  assert.equal(second.out.version, "1.2.4");
  assert.ok(fs.existsSync(path.join(second.out.backup, ".codex-plugin", "plugin.json")), "the previous version is kept aside");
  assert.ok(!path.resolve(second.out.backup).startsWith(path.join(home, "plugins")), "never where Codex looks for plugins");
  assert.equal(JSON.parse(read(pluginDir, ".claude-plugin-to-codex.json")).sourceVersion, "1.2.4");
  mk = JSON.parse(read(home, ".agents", "plugins", "marketplace.json"));
  assert.deepEqual(mk.plugins.map((p) => p.name), ["other", "demo-plugin"]);

  const broken = unpack(buildBundle(withVersion(files, "1.2.5"), { target: "codex", generator: "test" }), tmp());
  fs.rmSync(path.join(broken, "plugins", "demo-plugin", ".codex-plugin"), { recursive: true });
  const refused = install("codex", broken, home);
  assert.equal(refused.code, 1);
  assert.match(refused.out.error, /codex-plugin/);
  assert.equal(JSON.parse(read(pluginDir, ".claude-plugin-to-codex.json")).sourceVersion, "1.2.4", "the installed version is untouched");

  const inPlaceHome = tmp();
  unpack(buildBundle(files, { target: "codex", generator: "test" }), inPlaceHome); // unzipped straight into the home folder
  const inPlace = install("codex", inPlaceHome, inPlaceHome);
  assert.equal(inPlace.code, 0, JSON.stringify(inPlace.out));
  assert.equal(inPlace.out.backup, null, "nothing to move when the bundle already sits in place");
});

test("installer (opencode): the skills folder and the generated plugin move together, backups stay out of scanned folders", () => {
  const files = fixtureFiles();
  const home = tmp();
  const first = install("opencode", unpack(buildBundle(files, { target: "opencode", generator: "test" }), tmp()), home);
  assert.equal(first.code, 0, JSON.stringify(first.out));
  const guard = path.join(home, ".config", "opencode", "plugins", "demo-plugin-guard.js");
  assert.ok(fs.existsSync(guard));
  fs.writeFileSync(guard, "// edited by hand\n");

  const second = install("opencode", unpack(buildBundle(withVersion(files, "2.0.0"), { target: "opencode", generator: "test" }), tmp()), home);
  assert.equal(second.code, 0, JSON.stringify(second.out));
  assert.ok(!read(guard).includes("edited by hand"), "the generated plugin follows the new version");
  assert.equal(read(path.dirname(second.out.backup), "guard.js"), "// edited by hand\n");
  assert.ok(!path.resolve(second.out.backup).startsWith(path.join(home, ".config")), "OpenCode never loads the backup's skills");
  assert.equal(JSON.parse(read(home, ".config", "opencode", "skills", "demo-plugin", ".claude-plugin-to-codex.json")).sourceVersion, "2.0.0");
});

// -------------------------------------------------------------- in memory

test("convertFiles: pure and binary-safe", () => {
  const files = [...fixtureFiles(), { path: "assets/logo.png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }];
  const src = describeSource(files);
  assert.equal(src.name, "demo-plugin");
  assert.deepEqual(src.skillNames.sort(), ["_internal", "hello"]);
  assert.equal(src.permission.bash["git push*"], "ask");
  const { files: out, warnings } = convertFiles(files, { target: "opencode", root: "/opt/x", name: "demo-plugin" });
  assert.equal(warnings.length, 0);
  assert.ok(Buffer.isBuffer(out.find((f) => f.path === "assets/logo.png").content));
  assert.ok(out.find((f) => f.path === "skills/hello/SKILL.md").content.includes('"/opt/x/scripts/hello.mjs"'));
  assert.equal(out.find((f) => f.path === "templates/note.txt").content, files.find((f) => f.path === "templates/note.txt").content.replace("${CLAUDE_PLUGIN_ROOT}", "/opt/x"));
});

test("convertFiles: settings given in memory, and unexpected frontmatter reported", () => {
  const res = convertFiles(fixtureFiles(), { target: "codex", root: "/opt/x", name: "demo-plugin", ports: { internalPrefix: "dp", exclude: ["hello"] } });
  assert.deepEqual(res.renamedSkills, { _internal: "dp-internal" });
  assert.deepEqual(res.excludedSkills, ["hello"]);
  assert.equal(res.skillCount, 1);
  assert.ok(!res.files.some((f) => f.path.startsWith("skills/hello/")));

  const odd = convertFiles([
    { path: ".claude-plugin/plugin.json", content: '{"name":"x"}' },
    { path: "skills/a/SKILL.md", content: "---\nname: a\ndescription: A skill.\nversion: 2\nmetadata:\n  owner: me\n---\nBody\n" },
  ], { target: "opencode", root: "/r", name: "x", excludeSkills: ["nope"] });
  assert.equal(odd.files.find((f) => f.path === "skills/a/SKILL.md").content, "---\nname: a\ndescription: A skill.\nmetadata:\n  owner: me\n---\nBody\n");
  assert.deepEqual(odd.warnings, ['exclude: no skill named "nope"', 'frontmatter key "version" dropped from 1 skill(s): OpenCode does not read it']);
});

test("skill names: whole tokens only, and never a collision", () => {
  const renames = planSkillNames(["_setup-auth", "_setup-auth-admin", "deploy", "Big_Name"], { prefix: "hv-" });
  assert.deepEqual(Object.fromEntries(renames), { "_setup-auth": "hv-setup-auth", "_setup-auth-admin": "hv-setup-auth-admin", "Big_Name": "big-name" });
  const text = "Run `_setup-auth-admin`, then _setup-auth; skills/_setup-auth/SKILL.md, hypervibe:_setup-auth. Not my_setup-auth nor _setup-authx.";
  assert.equal(rewriteSkillNames(text, renames), "Run `hv-setup-auth-admin`, then hv-setup-auth; skills/hv-setup-auth/SKILL.md, hypervibe:hv-setup-auth. Not my_setup-auth nor _setup-authx.");
  assert.throws(() => planSkillNames(["_deploy", "hv-deploy"], { prefix: "hv-" }), /already uses/);
});

// ------------------------------------------------- real plugin, when present

const HYPERVIBE = path.join(os.homedir(), ".claude", "plugins", "marketplaces", "local-desktop-app-uploads", "hypervibe");
// The plugin's own test bench (scripts/tests/) names ${CLAUDE_*} on purpose, in
// comments and in the strings it checks: what is left there is not a miss.
const misses = (out, re = /residual/) => out.split(/\r?\n/).filter((l) => re.test(l) && !/scripts\/tests\/[^:]*: residual/.test(l));
test("hypervibe (local only): both targets and both bundles build, and the guard denies a sweeping stage", { skip: !fs.existsSync(HYPERVIBE) }, async () => {
  const t = tmp();
  const outCodex = run(["--source", HYPERVIBE, "--target", "codex", "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install", "--no-validate"]);
  assert.deepEqual(misses(outCodex), []);
  const cfgDir = path.join(t, "oc");
  const outOc = run(["--source", HYPERVIBE, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents"]);
  assert.deepEqual(misses(outOc), []);
  const hooks = await loadGuard(path.join(cfgDir, "plugins", "hypervibe-guard.js"), "hv");
  const call = (command) => hooks["tool.execute.before"]({ tool: "bash", sessionID: "s", callID: "c" }, { args: { command } });
  await assert.rejects(call("git add -A && git commit -m x"), /^Error: \[Hypervibe\] Sweeping stage refused/, "the hook's own signature is kept, not doubled");
  await assert.rejects(call("git push --no-verify"), /pre-push hook/);
  await call("git add src/index.ts");
  const agDir = path.join(t, "ag");
  const outAg = run(["--source", HYPERVIBE, "--target", "antigravity", "--plugins-dir", agDir]);
  assert.deepEqual(misses(outAg, /residual|check FAILED/), []);
  assert.deepEqual(checkAntigravityPlugin(path.join(agDir, "hypervibe")), []);
  const agGuard = guardRun(path.join(agDir, "hypervibe"), "git add -A && git commit -m x");
  assert.equal(agGuard.decision, "deny");
  assert.match(agGuard.reason, /^\[Hypervibe\] Sweeping stage refused/);
  for (const target of ["codex", "opencode", "antigravity"]) {
    const out = run(["--source", HYPERVIBE, "--target", target, "--bundle", path.join(t, `bundle-${target}`)]);
    assert.deepEqual(misses(out), []);
  }
  assert.deepEqual(checkCodexPlugin(path.join(t, "hypervibe")), [], "the real plugin passes the Codex check");
  const bundled = read(t, "bundle-codex", "plugins", "hypervibe", "skills", "start", "SKILL.md");
  assert.ok(bundled.includes('PLUGIN_DIR="$HOME/plugins/hypervibe/skills/start/../.."'));
});

// ------------------------------------------------- the Codex check (no Python)

test("codex check: the demo port passes, and each broken rule is named", () => {
  const t = tmp();
  run(["--source", FIXTURE, "--target", "codex", "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install"]);
  const dir = fs.readdirSync(t, { withFileTypes: true }).find((d) => d.isDirectory()).name;
  const root = path.join(t, dir);
  assert.deepEqual(checkCodexPlugin(root), []);

  const manifestFile = path.join(root, ".codex-plugin", "plugin.json");
  const m = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  fs.writeFileSync(manifestFile, JSON.stringify({ ...m, version: "1.2", hooks: "./hooks.json", interface: { ...m.interface, defaultPrompt: undefined } }));
  const skill = fs.readdirSync(path.join(root, "skills"))[0];
  fs.writeFileSync(path.join(root, "skills", skill, "SKILL.md"), "---\nname: x\n---\nNo description.\n");
  const errors = checkCodexPlugin(root);
  assert.ok(errors.some((e) => /`hooks` is not accepted/.test(e)), errors.join("\n"));
  assert.ok(errors.some((e) => /strict semver/.test(e)));
  assert.ok(errors.some((e) => /defaultPrompt` is required/.test(e)));
  assert.ok(errors.some((e) => new RegExp(`skill \`${skill}\` frontmatter field \`description\``).test(e)));
});

test("codex check: frontmatter fields, folded blocks and quotes", () => {
  assert.deepEqual(frontmatterFields("---\nname: a\ndescription: >-\n  First line\n  second line\n---\nBody").fields, { name: "a", description: "First line second line" });
  assert.equal(frontmatterFields("---\nname: 'a b'\n---\n").fields.name, "a b");
  assert.match(frontmatterFields("no frontmatter").error, /must start/);
  assert.match(frontmatterFields("---\nname: a\n").error, /not closed/);
});

// ------------------------------------------------------------- antigravity

/** Feeds the generated adapter what Antigravity feeds a PreToolUse hook. */
function guardRun(pluginDir, command, tool = "run_command") {
  const input = JSON.stringify({ toolCall: { name: tool, args: { CommandLine: command, Cwd: os.tmpdir() } }, conversationId: "c", workspacePaths: [os.tmpdir()] });
  const out = execFileSync(process.execPath, ["hooks/antigravity-guard.mjs"], { cwd: pluginDir, input, encoding: "utf8" });
  return out.trim() ? JSON.parse(out) : null;
}

test("antigravity: plugin folder with manifest, mcp, hooks.json, and an adapter that answers in Antigravity's terms", () => {
  const t = tmp();
  const out = run(["--source", FIXTURE, "--target", "antigravity", "--plugins-dir", t]);
  const dir = path.join(t, "demo-plugin");
  assert.match(out, /check: manifest, skills, hooks.json and mcp_config.json/);
  assert.ok(!/no Antigravity tool for Monitor/.test(out), "a Claude-only tool is left out without a warning");
  assert.deepEqual(checkAntigravityPlugin(dir), []);
  const manifest = JSON.parse(read(dir, "plugin.json"));
  assert.deepEqual(Object.keys(manifest), ["name", "displayName", "version", "description"]);
  assert.equal(manifest.version, "1.2.3");
  assert.deepEqual(JSON.parse(read(dir, "mcp_config.json")).mcpServers.context7, { serverUrl: "https://mcp.context7.com/mcp" });
  const hooks = JSON.parse(read(dir, "hooks.json"));
  assert.equal(hooks["demo-plugin-guard"].PreToolUse[0].matcher, "run_command");
  assert.equal(hooks["demo-plugin-guard"].PreToolUse[0].hooks[0].command, "node hooks/antigravity-guard.mjs PreToolUse");
  for (const f of [".mcp.json", "hooks/hooks.json", "hooks/opencode.permission.json"]) {
    assert.ok(!fs.existsSync(path.join(dir, ...f.split("/"))), `${f} stays out of the port`);
  }
  assert.ok(fs.existsSync(path.join(dir, ".claude-plugin", "plugin.json")), "scripts may read their own manifest: it stays");
  assert.ok(fs.existsSync(path.join(dir, "hooks", "guard.mjs")), "the hook script itself ships");
  const skill = read(dir, "skills", "hello", "SKILL.md");
  assert.ok(skill.includes(`node "${fwd(dir)}/scripts/hello.mjs"`), "anchors become the absolute install path");
  assert.ok(!skill.includes("CLAUDE.md"), "Antigravity reads AGENTS.md");

  const deny = guardRun(dir, "rm -rf /");
  assert.equal(deny.decision, "deny");
  assert.match(deny.reason, /Refused: rm -rf \/ \(root=set\)/, "the hook sees CLAUDE_PLUGIN_ROOT");
  assert.match(deny.reason, /^\[demo-plugin\] /, "an unsigned reason gets the plugin's name");
  assert.deepEqual(guardRun(dir, "git push origin main"), { decision: "ask", reason: "[demo-plugin] A push publishes." });
  assert.equal(guardRun(dir, "echo hello"), null, "no opinion = no output at all (Antigravity reads {} as a refusal)");
  assert.equal(guardRun(dir, "rm -rf /", "view_file"), null, "other tools are not the Bash hook's business");

  // a second run updates in place: a file gone from the source disappears, the folder stays
  fs.writeFileSync(path.join(dir, "stale.txt"), "old");
  const again = run(["--source", FIXTURE, "--target", "antigravity", "--plugins-dir", t]);
  assert.match(again, /1 file\(s\) of the previous version removed/);
  assert.ok(!fs.existsSync(path.join(dir, "stale.txt")));
});

test("antigravity: bundle unzips into ~/.gemini/config, and its installer updates in place with a copied backup", () => {
  const files = fixtureFiles();
  const bundle = buildBundle(files, { target: "antigravity", generator: "test", defaultPrompt: ["Say hello", "", "Two", "Three", "Four"] });
  assert.equal(bundle.unzipInto, "$HOME/.gemini/config");
  const paths = bundle.files.map((f) => f.path);
  for (const p of ["plugins/demo-plugin/plugin.json", "plugins/demo-plugin/hooks.json", "plugins/demo-plugin/hooks/antigravity-guard.mjs", "plugins/demo-plugin/mcp_config.json", `plugins/demo-plugin/${INSTALLER_FILE}`]) {
    assert.ok(paths.includes(p), p);
  }
  assert.ok(!paths.includes("plugins/demo-plugin/.mcp.json"));
  assert.deepEqual(JSON.parse(bundle.files.find((f) => f.path === "plugins/demo-plugin/plugin.json").content).suggestedPrompts, ["Say hello", "Two", "Three"]);
  const skill = bundle.files.find((f) => f.path === "plugins/demo-plugin/skills/hello/SKILL.md").content;
  assert.ok(skill.includes('node "$HOME/.gemini/config/plugins/demo-plugin/scripts/hello.mjs"'), "$HOME anchors: PowerShell and POSIX shells both expand them");
  assert.equal(bundle.warnings.length, 0, bundle.warnings.join("\n"));

  const home = tmp();
  const pluginDir = path.join(home, ".gemini", "config", "plugins", "demo-plugin");
  const first = install("antigravity", unpack(bundle, tmp()), home);
  assert.equal(first.code, 0, JSON.stringify(first.out));
  assert.match(first.out.next, /Quit Antigravity/);
  assert.ok(fs.existsSync(path.join(pluginDir, "plugin.json")));
  const before = fs.statSync(pluginDir).ino;
  fs.writeFileSync(path.join(pluginDir, "stale.txt"), "old");

  const second = install("antigravity", unpack(buildBundle(withVersion(files, "1.3.0"), { target: "antigravity", generator: "test" }), tmp()), home);
  assert.equal(second.code, 0, JSON.stringify(second.out));
  assert.equal(second.out.previousVersion, "1.2.3");
  assert.equal(fs.statSync(pluginDir).ino, before, "the folder is updated in place, never moved (a running Antigravity holds it open)");
  assert.ok(!fs.existsSync(path.join(pluginDir, "stale.txt")), "files gone from the new version are removed");
  assert.ok(fs.existsSync(path.join(second.out.backup, "stale.txt")), "the backup is a full copy of the previous folder");
  assert.ok(!path.resolve(second.out.backup).startsWith(path.join(home, ".gemini")), "Antigravity never loads the backup");
  assert.equal(JSON.parse(read(pluginDir, ".claude-plugin-to-codex.json")).sourceVersion, "1.3.0");

  const broken = unpack(buildBundle(withVersion(files, "1.4.0"), { target: "antigravity", generator: "test" }), tmp());
  fs.rmSync(path.join(broken, "plugins", "demo-plugin", "plugin.json"));
  const refused = install("antigravity", broken, home);
  assert.equal(refused.code, 1);
  assert.match(refused.out.error, /plugin\.json/);
  assert.equal(JSON.parse(read(pluginDir, ".claude-plugin-to-codex.json")).sourceVersion, "1.3.0", "the installed version is untouched");
});

test("commands: claude-plugin-to-antigravity is a target like the others", () => {
  const help = run(["--help"]);
  assert.match(help, /claude-plugin-to-antigravity --source/);
  assert.match(help, /--target <t>\s+codex \| opencode \| antigravity/);
  assert.throws(() => run(["--source", FIXTURE, "--target", "nope"]), /--target must be codex, opencode, antigravity/);
});

// ------------------------------------------------- every hook event, every host

const EVENTS = path.join(here, "fixtures", "events-plugin");
function eventFiles() {
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(a, r); else out.push({ path: r, content: fs.readFileSync(a, "utf8") });
    }
  };
  walk(EVENTS, "");
  return out;
}
const eventHooks = () => JSON.parse(read(EVENTS, "hooks", "hooks.json"));
/** Runs `fn` with $HOOK_LOG pointing at a fresh file, and returns the events the hook saw. */
async function logged(fn) {
  const log = path.join(tmp(), "hook.log");
  const before = process.env.HOOK_LOG;
  process.env.HOOK_LOG = log;
  try { await fn(); } finally { if (before === undefined) delete process.env.HOOK_LOG; else process.env.HOOK_LOG = before; }
  return fs.existsSync(log) ? read(log).trim().split(/\r?\n/) : [];
}

test("hook plans: each host ports the events it has a counterpart for and names the others", () => {
  const hooks = eventHooks();
  const codex = hookPlan("codex", hooks);
  assert.deepEqual([...codex.dropped].sort(), ["Notification", "PostToolUseFailure"]);
  assert.deepEqual([...codex.unmappedTools].sort(), ["Glob", "Read"], "Codex hooks no read or glob tool");
  const oc = hookPlan("opencode", hooks);
  assert.deepEqual(oc.dropped, ["PostToolUseFailure"]);
  assert.deepEqual(oc.unmappedTools, []);
  const ag = hookPlan("antigravity", hooks);
  assert.deepEqual([...ag.dropped].sort(), ["Notification", "PermissionRequest", "PreCompact", "SessionEnd"]);
  assert.deepEqual(ag.unmappedTools, []);
  assert.deepEqual(hookWarnings("antigravity", ag, "Antigravity"), ["hooks: Antigravity has no equivalent for PermissionRequest, PreCompact, SessionEnd, Notification; those hooks are not ported"]);
  assert.deepEqual(hookPlan("codex", JSON.parse(read(FIXTURE, "hooks", "hooks.json"))).unmappedTools, [], "Monitor is a Claude-only tool: no warning");
});

test("codex: every hook event is carried verbatim, and what Codex does not run is reported", () => {
  const t = tmp();
  const out = run(["--source", EVENTS, "--target", "codex", "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install", "--no-validate"]);
  assert.equal(read(t, "events-plugin", "hooks", "hooks.json"), read(EVENTS, "hooks", "hooks.json"));
  assert.match(out, /- hooks: PreToolUse, PostToolUse, PermissionRequest, UserPromptSubmit, SessionStart, SubagentStart, Stop, SubagentStop, PreCompact, SessionEnd/);
  assert.match(out, /! hooks: Codex has no equivalent for PostToolUseFailure, Notification; those hooks are not ported/);
  assert.match(out, /! hooks: Codex does not hook Read, Glob; matchers naming only those tools never fire there/);
});

test("opencode: the generated plugin runs every event through OpenCode's plugin hooks", async () => {
  const t = tmp();
  const file = path.join(t, "events-plugin-guard.js");
  fs.writeFileSync(file, renderGuardPlugin({ name: "events-plugin", root: { kind: "absolute", path: fwd(EVENTS) }, hooks: eventHooks(), askMode: "pass", generator: "test" }));
  const prompts = [];
  const client = {
    session: {
      get: async ({ path: { id } }) => ({ data: { id, parentID: id.startsWith("child") ? "main" : undefined } }),
      promptAsync: async (req) => { prompts.push(req); },
    },
  };
  const g = await loadGuard(file, "events", client);
  for (const key of ["tool.execute.before", "tool.execute.after", "permission.ask", "chat.message", "experimental.chat.system.transform", "experimental.session.compacting", "event"]) {
    assert.equal(typeof g[key], "function", key);
  }
  const seen = await logged(async () => {
    // PreToolUse: deny from JSON and from exit code 2, args mapped to Claude Code's names
    await assert.rejects(g["tool.execute.before"]({ tool: "bash", sessionID: "main", callID: "1" }, { args: { command: "rm -rf /" } }), /\[events-plugin\] no rm -rf \//);
    await assert.rejects(g["tool.execute.before"]({ tool: "read", sessionID: "main", callID: "2" }, { args: { filePath: "/x/secret.txt" } }), /secrets stay closed/);
    await g["tool.execute.before"]({ tool: "read", sessionID: "main", callID: "3" }, { args: { filePath: "/x/notes.txt" } });
    // PostToolUse: added context and a block reason follow the output the model reads
    const ok = { title: "", output: "all green", metadata: {} };
    await g["tool.execute.after"]({ tool: "bash", sessionID: "main", callID: "4", args: { command: "npm test" } }, ok);
    assert.equal(ok.output, "all green\n\nchecked after Bash");
    const ko = { title: "", output: "1 FAIL", metadata: {} };
    await g["tool.execute.after"]({ tool: "edit", sessionID: "main", callID: "5", args: { filePath: "a.js" } }, ko);
    assert.equal(ko.output, "1 FAIL\n\n[events-plugin] the tests failed, fix them");
    // PermissionRequest decides OpenCode's permission prompt
    const allow = { status: "ask" };
    await g["permission.ask"]({ type: "bash", pattern: "ls", sessionID: "main" }, allow);
    assert.equal(allow.status, "allow");
    const deny = { status: "ask" };
    await g["permission.ask"]({ type: "bash", pattern: "deploy prod", sessionID: "main" }, deny);
    assert.equal(deny.status, "deny");
    // SessionStart and UserPromptSubmit reach the model through the system prompt
    await g.event({ event: { type: "session.created", properties: { info: { id: "main" } } } });
    await g["chat.message"]({ sessionID: "main" }, { message: {}, parts: [{ type: "text", text: "draw page 3" }] });
    const sys = { system: [] };
    await g["experimental.chat.system.transform"]({ sessionID: "main" }, sys);
    assert.deepEqual(sys.system, ["session context (startup)", "Context for the prompt: draw page 3"]);
    const next = { system: [] };
    await g["experimental.chat.system.transform"]({ sessionID: "main" }, next);
    assert.deepEqual(next.system, ["session context (startup)"], "prompt context is used once, session context always");
    await assert.rejects(g["chat.message"]({ sessionID: "main" }, { message: {}, parts: [{ type: "text", text: "a forbidden word" }] }), /that word is forbidden here/);
    // Stop: a block prompts the session again with the reason; the next idle passes stop_hook_active
    await g.event({ event: { type: "session.idle", properties: { sessionID: "main" } } });
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0], { path: { id: "main" }, body: { parts: [{ type: "text", text: "[events-plugin] run the tests before stopping" }] } });
    await g["chat.message"]({ sessionID: "main" }, { message: {}, parts: [{ type: "text", text: "(continuation)" }] }); // our own prompt: no hook
    await g.event({ event: { type: "session.idle", properties: { sessionID: "main" } } });
    assert.equal(prompts.length, 1, "stop_hook_active: the hook lets the session stop");
    // a child session: SubagentStart and SubagentStop, never prompted again
    await g.event({ event: { type: "session.created", properties: { info: { id: "child-1", parentID: "main" } } } });
    await g.event({ event: { type: "session.idle", properties: { sessionID: "child-1" } } });
    assert.equal(prompts.length, 1);
    // PreCompact, SessionEnd, Notification
    const compaction = { context: [] };
    await g["experimental.session.compacting"]({ sessionID: "main" }, compaction);
    assert.deepEqual(compaction.context, ["keep the decisions"]);
    await g.event({ event: { type: "session.deleted", properties: { info: { id: "main" } } } });
    await g.event({ event: { type: "permission.asked", properties: { sessionID: "main", title: "Run deploy?" } } });
  });
  assert.deepEqual(seen, [
    "PreToolUse Bash", "PreToolUse Read", "PreToolUse Read", "PostToolUse Bash", "PostToolUse Edit",
    "PermissionRequest Bash", "PermissionRequest Bash", "SessionStart startup", "UserPromptSubmit", "UserPromptSubmit",
    "Stop", "Stop", "SubagentStart general", "SubagentStop", "PreCompact", "SessionEnd other", "Notification permission_prompt",
  ]);
});

test("opencode: a plugin with only PreToolUse hooks keeps its single hook, and the CLI reports what has no counterpart", async () => {
  const t = tmp();
  const cfgDir = path.join(t, "oc");
  const out = run(["--source", EVENTS, "--target", "opencode", "--opencode-dir", cfgDir, "--rules-file", "agents"]);
  assert.match(out, /- hooks: PreToolUse -> tool\.execute\.before, PostToolUse -> tool\.execute\.after/);
  assert.match(out, /! hooks: OpenCode has no equivalent for PostToolUseFailure; those hooks are not ported/);
  const file = path.join(t, "d-guard.js");
  fs.writeFileSync(file, renderGuardPlugin({ name: "d", root: { kind: "absolute", path: "/x" }, hooks: [{ matcher: "Bash", command: "true", timeout: 5 }], askMode: "soft", generator: "test" }));
  const g = await loadGuard(file, "only-pre");
  assert.deepEqual(Object.keys(g).sort(), ["config", "tool.execute.before"], "older callers may still pass a PreToolUse list; no other hook is installed");
});

/** Runs the Antigravity adapter of an unpacked plugin for one event. */
function agRun(pluginDir, event, input, data) {
  const out = execFileSync(process.execPath, [path.join("hooks", "antigravity-guard.mjs"), event], {
    cwd: pluginDir, input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, PLUGIN_DATA: data },
  });
  return out.trim() ? JSON.parse(out) : null;
}

test("antigravity: hooks.json carries every event Antigravity has, and the adapter answers each in its terms", async () => {
  const bundle = buildBundle(eventFiles(), { target: "antigravity", generator: "test" });
  assert.deepEqual(bundle.warnings, ["hooks: Antigravity has no equivalent for PermissionRequest, PreCompact, SessionEnd, Notification; those hooks are not ported"]);
  const dir = path.join(unpack(bundle, tmp()), "plugins", "events-plugin");
  assert.deepEqual(checkAntigravityPlugin(dir), []);
  const spec = JSON.parse(read(dir, "hooks.json"))["events-plugin-guard"];
  assert.deepEqual(Object.keys(spec), ["PreToolUse", "PostToolUse", "PreInvocation", "SessionStart", "Stop"]);
  assert.equal(spec.PreToolUse[0].matcher, "run_command|view_file|replace_file_content|multi_replace_file_content|write_to_file|find_by_name");
  assert.equal(spec.PostToolUse[0].matcher, "run_command|replace_file_content|multi_replace_file_content");
  assert.equal(spec.PostToolUse[0].hooks[0].command, "node hooks/antigravity-guard.mjs PostToolUse");
  for (const flat of ["PreInvocation", "SessionStart", "Stop"]) {
    assert.ok(!("matcher" in spec[flat][0]) && spec[flat][0].command === `node hooks/antigravity-guard.mjs ${flat}`, `${flat} is a flat list of handlers`);
  }
  const data = tmp();
  const common = { conversationId: "conv-1", workspacePaths: [os.tmpdir()], cwd: os.tmpdir() };
  const seen = await logged(async () => {
    assert.deepEqual(agRun(dir, "PreToolUse", { ...common, toolCall: { name: "view_file", args: { AbsolutePath: "/x/secret.env" } } }, data), { decision: "deny", reason: "[events-plugin] secrets stay closed" });
    assert.equal(agRun(dir, "PreToolUse", { ...common, toolCall: { name: "view_file", args: { AbsolutePath: "/x/notes.md" } } }, data), null, "no opinion = no output");
    assert.deepEqual(agRun(dir, "PostToolUse", { ...common, toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, result: "2 FAIL" }, data), {});
    assert.deepEqual(agRun(dir, "PostToolUse", { ...common, toolCall: { name: "run_command", args: { CommandLine: "npm x" } }, error: "exit status 1" }, data), {});
    // The answers of PostToolUse, and the prompt's context, reach the model at its next call.
    assert.deepEqual(agRun(dir, "PreInvocation", { ...common, lastUserInput: "draw page 3", invocationNum: 1 }, data), {
      injectSteps: [
        { systemMessage: { systemMessage: "[events-plugin] the tests failed, fix them" } },
        { systemMessage: { systemMessage: "the call failed: exit status 1" } },
        { systemMessage: { systemMessage: "Context for the prompt: draw page 3" } },
      ],
    });
    assert.deepEqual(agRun(dir, "PreInvocation", { ...common, lastUserInput: "draw page 3", invocationNum: 2 }, data), {}, "the same message is not submitted twice");
    assert.deepEqual(agRun(dir, "PreInvocation", { ...common, lastUserInput: "a forbidden word", invocationNum: 1 }, data), {
      terminationBehavior: "terminate", injectSteps: [{ errorMessage: { userMessage: "[events-plugin] that word is forbidden here" } }],
    });
    assert.deepEqual(agRun(dir, "SessionStart", { ...common }, data), { injectSteps: [{ systemMessage: { systemMessage: "session context (startup)" } }] });
    assert.deepEqual(agRun(dir, "SessionStart", { ...common, conversationId: "sub-1", parentConversationId: "conv-1" }, data), { injectSteps: [{ systemMessage: { systemMessage: "subagent context" } }] });
    assert.deepEqual(agRun(dir, "Stop", { ...common, continuationActive: false, terminationReason: "NO_TOOL_CALL" }, data), { decision: "continue", reason: "[events-plugin] run the tests before stopping" });
    assert.deepEqual(agRun(dir, "Stop", { ...common, continuationActive: true }, data), {});
    assert.deepEqual(agRun(dir, "Stop", { ...common, conversationId: "sub-1", parentConversationId: "conv-1" }, data), {});
  });
  assert.deepEqual(seen, [
    "PreToolUse Read", "PreToolUse Read", "PostToolUse Bash", "PostToolUseFailure Bash", "UserPromptSubmit", "UserPromptSubmit",
    "SessionStart startup", "SubagentStart self", "Stop", "Stop", "SubagentStop self",
  ]);
});

// ------------------------------------------------------------- subagents

test("subagents: each host gets its own tool, a note with the parallel way and a said fallback, once", () => {
  const files = eventFiles();
  const expect = {
    codex: ["Un subagent (`spawn_agent`, agent type `default`), avec cette mission", "(subagent, agent type `default`)", "use the `spawn_agent` tool, agent type `default`.", "**Subagents on Codex.**", "codex exec --ephemeral"],
    opencode: ["Un subagent (the `task` tool, `subagent_type: general`), avec", "(subagent, subagent_type `general`)", "use the `task` tool, subagent_type `general`.", "**Subagents on OpenCode.**", "opencode run"],
    antigravity: ["Un subagent (`invoke_subagent`, type `self`), avec", "(subagent, type `self`)", "use the `invoke_subagent` tool, type `self`.", "**Subagents on Antigravity.**", "agy -p"],
  };
  for (const [target, needles] of Object.entries(expect)) {
    const res = convertFiles(files, { target, root: "/r", name: "events-plugin" });
    assert.deepEqual(res.subagentSkills, ["judge"], target);
    const judge = res.files.find((f) => f.path === "skills/judge/SKILL.md").content;
    for (const n of needles) assert.ok(judge.includes(n), `${target}: ${n}\n${judge}`);
    assert.ok(!/general-purpose|\bAgent tool/.test(judge), `${target}: no Claude Code tool left`);
    assert.match(judge, /^---\nname: judge\ndescription: [^\n]+\n---\n\n<!-- claude-plugin-port: subagents -->\n> \*\*Subagents on /, "the note sits right after the frontmatter");
    assert.match(judge, /not blind, so it is weaker, and the user should know/, "the fallback is said to the user");
    assert.equal(judge.split("claude-plugin-port: subagents").length, 2, "one note");
    const again = convertFiles(res.files, { target, root: "/r", name: "events-plugin" });
    assert.equal(again.files.find((f) => f.path === "skills/judge/SKILL.md").content, judge, `${target}: converting the port again changes nothing`);
    assert.ok(!res.files.find((f) => f.path === "skills/plain/SKILL.md").content.includes("Subagents on"), "a skill without subagents gets no note");
    assert.ok(!res.files.find((f) => f.path === "skills/judge/grille.md").content.includes("Subagents on"));
    assert.deepEqual(portSummary(res).slice(-1), [`- subagents: 1 skill(s) launch one (judge); rewritten to ${res.subagentWay}, and told to say so when a judgment could not be made by a fresh agent`]);
  }
  const t = tmp();
  run(["--source", EVENTS, "--target", "codex", "--plugins-dir", t, "--marketplace-file", path.join(t, "mk.json"), "--no-install"]);
  assert.deepEqual(checkCodexPlugin(path.join(t, "events-plugin")), [], "the note keeps the skill valid for Codex's check");
});

test("subagents: rewrites keep the prose and leave other words alone", () => {
  const s = SUBAGENTS.opencode;
  assert.equal(rewriteSubagentTools("Launch a judge (Agent, type general-purpose). The Task tool too. A task to do, an agent of change.", s),
    "Launch a judge (the `task` tool, `subagent_type: general`). The `task` tool too. A task to do, an agent of change.");
  assert.equal(addSubagentNote("No frontmatter.\n", s).split("\n")[0], "<!-- claude-plugin-port: subagents -->");
  assert.match(addSubagentNote("---\r\nname: a\r\ndescription: b\r\n---\r\nBody\r\n", s), /^---\r\nname: a\r\ndescription: b\r\n---\r\n\r\n<!-- claude-plugin-port: subagents -->\r\n/, "CRLF files stay CRLF");
});

// ------------------------------------------------------------ mistral vibe

test("vibe: a native Agent Plugins package, anchors on the install dir, and an adapter that runs the hooks", () => {
  const t = tmp();
  const out = run(["--source", FIXTURE, "--target", "vibe", "--plugins-dir", t]);
  const root = path.join(t, "demo-plugin");
  assert.ok(!/check FAILED|residual/.test(out), out);
  assert.deepEqual(checkVibePlugin(root), []);
  const manifest = JSON.parse(read(root, "plugin.json"));
  assert.equal(manifest.$schema, VIBE_SCHEMA);
  assert.equal(manifest.name, "demo-plugin");
  assert.equal(manifest.extensions["ai.mistral.vibe"].schemaVersion, 1);
  assert.ok(!fs.existsSync(path.join(root, ".mcp.json")), "Claude Code's own MCP file stays out");
  assert.equal(JSON.parse(read(root, ".claude-plugin-to-codex.json")).target, "vibe");
  for (const skill of fs.readdirSync(path.join(root, "skills"))) {
    const text = read(root, "skills", skill, "SKILL.md");
    assert.ok(!text.includes("${CLAUDE_"), skill);
    assert.ok(text.replace(/\r\n/g, "\n").startsWith("---\nname: " + skill + "\n"), "the name is the folder's");
  }
  // The hooks: one hooks.toml entry per event, and an adapter that speaks Vibe's protocol.
  const toml = read(root, "ai.mistral.vibe", "hooks.toml");
  assert.ok(toml.includes('type = "pre_tool"') && toml.includes('command = "node ai.mistral.vibe/claude-hooks.mjs PreToolUse"'), toml);
  assert.ok(!fs.existsSync(path.join(root, "hooks", "hooks.json")), "Claude Code's hooks.json stays out");
  const data = tmp();
  const vibeRun = (command, tool = "file_system.bash") => {
    const input = JSON.stringify({ hook_event_name: "pre_tool", session_id: "s", cwd: os.tmpdir(), tool_name: tool, tool_call_id: "c", tool_input: { command } });
    const answer = execFileSync(process.execPath, ["ai.mistral.vibe/claude-hooks.mjs", "PreToolUse"], { cwd: root, input, encoding: "utf8", env: { ...process.env, PLUGIN_ROOT: root, PLUGIN_DATA: data } });
    return answer.trim() ? JSON.parse(answer) : null;
  };
  assert.equal(vibeRun("rm -rf /").decision, "deny");
  assert.equal(vibeRun("rm -rf /", "process.start").decision, "deny", "a background command is a shell command too");
  assert.equal(vibeRun("echo hello"), null, "no opinion = no output");
  assert.equal(vibeRun("rm -rf /", "file_system.read_file"), null, "other tools are not the Bash hook's business");
  const asked = vibeRun("git push origin main");
  assert.equal(asked.decision, "deny", "Vibe has no ask: the first call is denied");
  assert.ok(asked.reason.startsWith("[demo-plugin] A push publishes.") && asked.reason.includes("Ask the user first"), asked.reason);
  assert.equal(vibeRun("git push origin main"), null, "the identical call passes once the user agreed");

  const broken = { ...manifest, $schema: "https://example.com/other.json", interface: {} };
  fs.writeFileSync(path.join(root, "plugin.json"), JSON.stringify(broken));
  const problems = checkVibePlugin(root).join(" | ");
  assert.ok(problems.includes("$schema must be exactly"), problems);
  assert.ok(problems.includes('"interface" is not an Agent Plugins 1.0 field'), problems);
});

test("vibe: mcp.json keeps stdio and streamable HTTP, drops sse, and speaks ${PLUGIN_ROOT}", () => {
  const warnings = [];
  const mcp = mcpForVibe({ mcpServers: {
    local: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"], env: { DATA: "${CLAUDE_PLUGIN_ROOT}/data", PLUGIN_ROOT: "x" } },
    remote: { type: "http", url: "https://example.com/mcp", headers: { "X-A": "b" } },
    old: { type: "sse", url: "https://example.com/sse" },
  } }, warnings);
  assert.deepEqual(mcp.mcpServers.local, { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs"], env: { DATA: "${PLUGIN_ROOT}/data" } });
  assert.deepEqual(mcp.mcpServers.remote, { type: "streamable-http", url: "https://example.com/mcp", headers: { "X-A": "b" } });
  assert.ok(!("old" in mcp.mcpServers));
  assert.match(warnings.join(" | "), /"old" uses the sse transport/);
  assert.equal(mcpForVibe({ mcpServers: {} }), null);
});

test("vibe: the bundle unzips into ~/.vibe and its installer updates the plugin", () => {
  const files = fixtureFiles();
  const first = buildBundle(withVersion(files, "1.0.0"), { target: "vibe" });
  assert.equal(first.unzipInto, "$HOME/.vibe");
  assert.ok(first.files.some((f) => f.path === "plugins/demo-plugin/plugin.json"));
  assert.ok(first.files.every((f) => typeof f.content !== "string" || !f.path.includes("/skills/") || !f.content.includes("${CLAUDE_")));
  const home = tmp();
  const a = install("vibe", unpack(first, tmp()), home);
  assert.equal(a.code, 0, JSON.stringify(a.out));
  assert.equal(a.out.previousVersion, null);
  const dir = path.join(home, ".vibe", "plugins", "demo-plugin");
  assert.deepEqual(checkVibePlugin(dir), []);
  const b = install("vibe", unpack(buildBundle(withVersion(files, "1.1.0"), { target: "vibe" }), tmp()), home);
  assert.equal(b.code, 0, JSON.stringify(b.out));
  assert.equal(b.out.previousVersion, "1.0.0");
  assert.equal(b.out.version, "1.1.0");
  assert.ok(b.out.next.includes("/reload-plugins"), b.out.next);
});

const HYPERBD = "C:/DEV/hyperbd";
test("hyperbd (local only): the subagent skills are rewritten for every host", { skip: !fs.existsSync(HYPERBD) }, () => {
  for (const target of ["codex", "opencode", "antigravity", "vibe"]) {
    const out = run(["--source", HYPERBD, "--target", target, "--bundle", path.join(tmp(), "b"), "--dry-run"]);
    const line = out.split(/\r?\n/).find((l) => l.startsWith("- subagents:")) ?? "";
    for (const skill of ["bd-audit", "bd-couverture", "bd-dialogues", "bd-voix", "hyperbd-juge", "hyperbd-vision-qa"]) assert.ok(line.includes(skill), `${target}: ${skill}\n${line}`);
  }
});

test("templates: anchors are rewritten, the rest is payload, a leftover is reported", () => {
  const files = [
    { path: ".claude-plugin/plugin.json", content: '{"name":"x","version":"1.0.0"}' },
    { path: "skills/a/SKILL.md", content: "---\nname: a\ndescription: A skill.\n---\nRead the template.\n" },
    { path: "templates/guide.md", content: 'node "${CLAUDE_SKILL_DIR}/../../scripts/go.mjs"\nnode "${CLAUDE_PLUGIN_ROOT}/scripts/go.mjs"\nWrite it to CLAUDE.md.\n' },
    { path: "templates/lost.md", content: 'cat "${CLAUDE_SKILL_DIR}/notes.md"\n' },
  ];
  for (const target of ["codex", "opencode", "antigravity", "vibe"]) {
    const res = convertFiles(files, { target, root: "/r", name: "x" });
    assert.equal(res.files.find((f) => f.path === "templates/guide.md").content, 'node "/r/scripts/go.mjs"\nnode "/r/scripts/go.mjs"\nWrite it to CLAUDE.md.\n', target);
    assert.deepEqual(res.warnings, ["templates/lost.md: residual ${CLAUDE_*} token"], target);
  }
});

// ---------------------------------------------- what a port carries as it is

const plugin = (extra) => [
  { path: ".claude-plugin/plugin.json", content: '{"name":"maker","version":"1.0.0"}' },
  { path: "skills/a/SKILL.md", content: "---\nname: a\ndescription: A skill.\n---\nRun it.\n" },
  ...extra,
];
const TARGETS_ALL = ["codex", "opencode", "antigravity", "vibe"];

test("ports.json: verbatim files and folders reach the port byte for byte", () => {
  const payload = 'export const LINE = \'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"\';\n// goes into the CLAUDE.md of what this plugin builds, next to _helper\n';
  const files = plugin([
    { path: "ports.json", content: JSON.stringify({ verbatim: ["scripts/for-built-plugins.mjs", "./blueprint/"] }) },
    { path: "skills/_helper/SKILL.md", content: "---\nname: _helper\ndescription: Internal.\n---\nHelp.\n" },
    { path: "scripts/for-built-plugins.mjs", content: payload },
    { path: "scripts/own.mjs", content: payload },
    { path: "blueprint/skills/start/SKILL.md", content: 'H="${CLAUDE_SKILL_DIR}/../.."\n' },
  ]);
  for (const target of TARGETS_ALL) {
    const res = convertFiles(files, { target, root: "/r", name: "maker" });
    const get = (rel) => res.files.find((f) => f.path === rel)?.content;
    assert.equal(get("scripts/for-built-plugins.mjs"), payload, `${target}: a verbatim file is not rewritten`);
    assert.equal(get("blueprint/skills/start/SKILL.md"), 'H="${CLAUDE_SKILL_DIR}/../.."\n', `${target}: nor a file of a verbatim folder`);
    assert.ok(get("scripts/own.mjs").includes('node "/r/hooks/guard.mjs"') && get("scripts/own.mjs").includes("AGENTS.md") && get("scripts/own.mjs").includes("maker-helper"), `${target}: the plugin's own scripts still are`);
    assert.deepEqual(res.warnings, [], `${target}: nothing is reported about a verbatim file`);
  }
  assert.throws(() => convertFiles(plugin([{ path: "ports.json", content: '{"verbatim":"scripts/x.mjs"}' }]), { target: "codex", root: "/r", name: "maker" }), /ports\.json: "verbatim"/);
});

const HOOKS = {
  hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "node -e 'process.exit(0)' 2>/dev/null || echo \"Node is missing\"", timeout: 10 }] }],
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"; exit 0', timeout: 10 }, { type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/plain.mjs"' }] },
      { matcher: "Write", hooks: [{ type: "command", command: "node own.mjs; exit 3", commandWindows: "node own-windows.mjs" }] },
    ],
  },
};

test("ports.json: excludeHooks leaves a hook out of the ports, for every host or for some", () => {
  const withPorts = (ports) => plugin([
    { path: "hooks/hooks.json", content: JSON.stringify(HOOKS) },
    { path: "hooks/guard.mjs", content: "process.exit(0);\n" },
    { path: "ports.json", content: JSON.stringify(ports) },
  ]);
  // Every host: the POSIX line is gone, the event with it, the other hooks stay.
  for (const target of TARGETS_ALL) {
    const files = withPorts({ excludeHooks: ["|| echo"] });
    const src = describeSource(files, { target });
    assert.equal(src.hooks.hooks.SessionStart, undefined, `${target}: the event is left out with its only hook`);
    assert.equal(src.hooks.hooks.PreToolUse.length, 2, target);
    const bundle = buildBundle(files, { target });
    assert.ok(!bundle.files.some((f) => typeof f.content === "string" && f.content.includes("Node is missing")), `${target}: no file of the port carries the line`);
  }
  // Without a target (Claude Code's own view of the plugin), nothing is left out.
  assert.ok(describeSource(withPorts({ excludeHooks: ["|| echo"] })).hooks.hooks.SessionStart);
  // Keyed by target.
  const keyed = withPorts({ excludeHooks: { antigravity: ["|| echo"] } });
  assert.equal(describeSource(keyed, { target: "antigravity" }).hooks.hooks.SessionStart, undefined);
  assert.ok(describeSource(keyed, { target: "codex" }).hooks.hooks.SessionStart);
  assert.throws(() => describeSource(withPorts({ excludeHooks: [42] }), { target: "codex" }), /ports\.json: "excludeHooks"/);
});

test("codex: a hook command ending with '; exit N' gets a form that starts in every Windows shell (commandWindows)", () => {
  const files = plugin([{ path: "hooks/hooks.json", content: JSON.stringify(HOOKS) }, { path: "hooks/guard.mjs", content: "process.exit(0);\n" }]);
  const codex = JSON.parse(convertFiles(files, { target: "codex", root: "/r", name: "maker" }).files.find((f) => f.path === "hooks/hooks.json").content);
  const [guard, plain] = codex.hooks.PreToolUse[0].hooks;
  assert.equal(guard.command, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"; exit 0', "the POSIX form is kept: Codex reads it everywhere else");
  assert.equal(guard.commandWindows, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"');
  assert.equal(plain.commandWindows, undefined, "a command without the tail runs as it is in cmd.exe");
  assert.equal(codex.hooks.PreToolUse[1].hooks[0].commandWindows, "node own-windows.mjs", "a hook that states its own Windows form keeps it");
  // OpenCode keeps the file as the plugin wrote it: its generated plugin applies the tail itself.
  const oc = convertFiles(files, { target: "opencode", root: "/r", name: "maker" }).files.find((f) => f.path === "hooks/hooks.json").content;
  assert.equal(oc, JSON.stringify(HOOKS), "untouched outside Codex");
  if (process.platform === "win32") {
    // In the real cmd.exe and the real PowerShell: only the form without a tail runs in both.
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "guard.mjs"), 'process.stdout.write("ran");\n');
    const cmd = (line) => {
      try {
        return { out: execFileSync(process.env.COMSPEC || "cmd.exe", ["/C", `"${line}"`], { encoding: "utf8", windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "ignore"] }), code: 0 };
      } catch (e) {
        return { out: String(e.stdout ?? ""), code: e.status };
      }
    };
    const script = path.join(dir, "guard.mjs");
    assert.notEqual(cmd(`node "${script}"; exit 0`).out, "ran", "cmd.exe glues the ';' to the path: the hook never starts");
    assert.deepEqual(cmd(`node "${script}"`), { out: "ran", code: 0 });
    const ps = (line) => {
      try {
        return execFileSync("powershell.exe", ["-NoProfile", "-Command", line], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch (e) {
        return String(e.stdout ?? "").trim();
      }
    };
    assert.notEqual(ps(`node "${script}" & exit /b 0`), "ran", "in PowerShell, the cmd.exe tail is a syntax error");
    assert.equal(ps(`node "${script}"`), "ran");
  }
});

test("SKILL.port.md: one text for every port, with the host's own words filled in", () => {
  const files = plugin([
    { path: "skills/update/SKILL.md", content: "---\nname: update\ndescription: Updates the plugin in Claude Code.\n---\nOpen the plugins screen of Claude Code.\n" },
    { path: "skills/update/SKILL.port.md", content: "---\nname: update\ndescription: Updates the plugin in {{port.host}}.\n---\nTake the {{port.target}} archive, unpack it into {{port.unzipInto}}. {{port.reload}} {{port.unknown}}\n" },
    { path: "skills/update/DOC.fr.port.md", content: "Pour {{port.host}}.\n" },
    { path: "skills/update/DOC.fr.md", content: "Pour Claude Code.\n" },
    { path: "skills/update/SKILL.vibe.md", content: "---\nname: update\ndescription: Vibe has its own text.\n---\nOnly Vibe reads this.\n" },
  ]);
  const of = (target) => {
    const res = convertFiles(files, { target, root: "/r", name: "maker" });
    assert.ok(!res.files.some((f) => /\.(port|codex|opencode|antigravity|vibe)\.md$/.test(f.path)), `${target}: no variant file ships`);
    return (rel) => res.files.find((f) => f.path === rel).content;
  };
  const codex = of("codex");
  assert.match(codex("skills/update/SKILL.md"), /description: Updates the plugin in Codex\./);
  assert.match(codex("skills/update/SKILL.md"), /Take the codex archive, unpack it into the home folder\. Start a new Codex thread/);
  assert.match(codex("skills/update/SKILL.md"), /\{\{port\.unknown\}\}/, "a word the engine does not know is left as written");
  assert.equal(codex("skills/update/DOC.fr.md"), "Pour Codex.\n", "any file of a skill folder has its port text");
  assert.match(of("antigravity")("skills/update/SKILL.md"), /Quit Antigravity completely and open it again/);
  assert.match(of("opencode")("skills/update/SKILL.md"), /unpack it into ~\/\.config\/opencode\. Start a new OpenCode session/);
  assert.match(of("vibe")("skills/update/SKILL.md"), /Only Vibe reads this\./, "a host's own variant wins over the port's");
  assert.equal(of("vibe")("skills/update/DOC.fr.md"), "Pour Mistral Vibe.\n");
});

test("vibe: plugins are reloaded by /reload-plugins, not /reload", () => {
  const res = convertFiles(plugin([{ path: "skills/a/SKILL.port.md", content: "---\nname: a\ndescription: A skill.\n---\n{{port.reload}}\n" }]), { target: "vibe", root: "/r", name: "maker" });
  assert.match(res.files.find((f) => f.path === "skills/a/SKILL.md").content, /Type \/reload-plugins in Vibe, or start a new session/);
  const installer = buildBundle(plugin([]), { target: "vibe" }).files.find((f) => f.path.endsWith(INSTALLER_FILE)).content;
  assert.ok(installer.includes("/reload-plugins") && !/\/reload(?!-plugins)/.test(installer), "the installer says the same");
});

test("codex: an MCP server that lives in the plugin starts from the plugin's folder", () => {
  const own = { mcpServers: { brain: { type: "stdio", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/mcp.mjs"] } } };
  const files = [
    { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "demo", version: "1.0.0" }) },
    { path: ".mcp.json", content: JSON.stringify(own) },
  ];
  const out = buildBundle(files, { target: "codex" }).files.find((f) => f.path.endsWith(".mcp.json"));
  assert.deepEqual(JSON.parse(out.content).mcpServers.brain, { type: "stdio", command: "node", args: ["./scripts/mcp.mjs"], cwd: "." });
});

test("ports.json keepText: a text the plugin owns is never rewritten", () => {
  const files = [
    { path: ".claude-plugin/plugin.json", content: JSON.stringify({ name: "demo", version: "1.0.0" }) },
    { path: "ports.json", content: JSON.stringify({ keepText: ["vault/CLAUDE.md"] }) },
    { path: "skills/a/SKILL.md", content: "---\nname: a\ndescription: b\n---\nRead vault/CLAUDE.md, then CLAUDE.md.\n" },
    { path: "scripts/x.mjs", content: 'const f = ["CLAUDE.md", "vault/CLAUDE.md"];\n' },
  ];
  const { files: out, warnings } = convertFiles(files, { target: "codex", root: "/r", name: "demo", rulesMode: "agents" });
  assert.ok(out.find((f) => f.path === "skills/a/SKILL.md").content.includes("Read vault/CLAUDE.md, then AGENTS.md."));
  assert.equal(out.find((f) => f.path === "scripts/x.mjs").content, 'const f = ["AGENTS.md", "vault/CLAUDE.md"];\n');
  assert.deepEqual(warnings, []);
});
