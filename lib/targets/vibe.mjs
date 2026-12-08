import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fwd, exists, walkFiles } from "../fsutil.mjs";
import { convertFiles } from "../convert.mjs";
import { vibeExtras, checkVibePlugin, CLAUDE_ONLY_FILES } from "../vibe.mjs";
import { portSummary } from "../ports.mjs";
import { hookPlan, hookSummary } from "../hooks.mjs";
import { writeFiles } from "./codex.mjs";

/**
 * Mistral Vibe target. The plugin lands in ~/.vibe/plugins/<name>/ as a native
 * Agent Plugins 1.0 package: plugin.json, the converted skills (each one is
 * /<plugin>:<skill>), the plugin's scripts and templates, mcp.json. Vibe runs
 * hooks and MCP servers from a read-only copy of the plugin made for the
 * session, and has no variable for a skill's folder, so the anchors become the
 * install path, which stays on disk and is the one the scripts write next to.
 */
export function buildVibe({ srcDir, files, src, fsx, opts, log, warnings, generator, port = {} }) {
  const HOME = os.homedir();
  const pluginsDir = path.resolve(opts.get("--plugins-dir", path.join(HOME, ".vibe", "plugins")));
  const installDir = path.join(pluginsDir, src.name);

  log("\n== target: vibe ==");
  log(`source:      ${srcDir}`);
  log(`plugin:      ${src.name}  (v${src.version})`);
  log(`install dir: ${installDir}`);
  log("rules file:  AGENTS.md (global ~/.vibe/AGENTS.md); Vibe never reads CLAUDE.md");
  log(`mode:        ${fsx.dry ? "DRY-RUN (no writes)" : "WRITE"}\n`);

  const converted = convertFiles(files, {
    target: "vibe", root: fwd(installDir), name: src.name, rulesMode: "agents",
    rebrand: !opts.has("--no-rebrand"), shortDescriptions: opts.has("--short-descriptions"),
    ...port,
  });
  converted.files = converted.files.filter((f) => !CLAUDE_ONLY_FILES.has(f.path));
  warnings.push(...converted.warnings);

  const askMode = opts.get("--ask-mode", "soft");
  if (!["soft", "pass"].includes(askMode)) throw new Error("--ask-mode must be soft or pass.");
  const extras = vibeExtras(src, { warnings, generator, askMode });
  // Updated in place: the files of a previous version that are gone are removed,
  // nothing else in the folder moves while a session may be reading it.
  const keep = new Set([...converted.files, ...extras].map((f) => f.path));
  keep.add(".claude-plugin-to-codex.json");
  const stale = exists(installDir) ? [...walkFiles(installDir)].filter((f) => !keep.has(f.rel)) : [];
  if (!fsx.dry) for (const f of stale) fs.rmSync(f.abs, { force: true });
  if (stale.length) log(`- ${stale.length} file(s) of the previous version removed`);
  fsx.mkdir(installDir);
  writeFiles(fsx, installDir, converted.files);
  writeFiles(fsx, installDir, extras);
  fsx.write(path.join(installDir, ".claude-plugin-to-codex.json"), JSON.stringify({
    generator, target: "vibe", source: srcDir, sourceVersion: src.version, date: new Date().toISOString(),
    renamedSkills: converted.renamedSkills, excludedSkills: converted.excludedSkills,
  }, null, 2) + "\n");
  log(`- ${converted.skillCount} skills, ${converted.files.length + extras.length} files; each skill answers to /${src.name}:<skill-name>`);
  portSummary(converted).forEach((line) => log(line));
  hookSummary(hookPlan("vibe", src.hooks)).forEach((line) => log(line));
  if (extras.some((f) => f.path === "mcp.json")) log("- mcp.json written from .mcp.json (${PLUGIN_ROOT} in place of ${CLAUDE_PLUGIN_ROOT})");

  if (!fsx.dry && !opts.has("--no-validate")) {
    const problems = checkVibePlugin(installDir);
    if (problems.length) {
      log("- check FAILED:\n" + problems.map((p) => "    " + p).join("\n"));
      warnings.push(`check failed (${problems.length} problem(s))`);
    } else log("- check: manifest, skills and mcp.json are what Vibe reads");
  }

  log("\nNext: type /reload-plugins in Vibe (or start a new session): it picks the plugin up without a restart. /plugins lists it.");
  return { installDir };
}
