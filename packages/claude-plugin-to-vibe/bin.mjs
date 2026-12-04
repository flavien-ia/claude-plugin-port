#!/usr/bin/env node
// claude-plugin-to-vibe - port a Claude Code plugin to Mistral Vibe.
// The conversion is done by the claude-plugin-port engine; this command is its
// Mistral Vibe face: the host is set, the help and the README speak Vibe only.
import { main } from "claude-plugin-port/cli";

process.exitCode = await main(process.argv.slice(2), { host: "vibe", program: "claude-plugin-to-vibe" });
