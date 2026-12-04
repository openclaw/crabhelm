#!/usr/bin/env node
import { parseArgs } from "node:util";
import { PROFILES, workspace } from "../lib/workspace.mjs";

const usage = [
  "Usage: crabhelm-workspace start <name> <harness> [--connect] [--local-port <port>]",
  "       crabhelm-workspace connect|shell|status|password|stop <name>",
  "Harnesses: " + Object.keys(PROFILES).join(", "),
].join("\n");

async function main() {
  const { values, positionals: [command, name, harness, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" }, connect: { type: "boolean" }, "local-port": { type: "string" } },
  });
  if (values.help) { console.log(usage); return; }
  if (extra.length || !["start", "connect", "shell", "status", "password", "stop"].includes(command)) throw new Error(usage);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name ?? "")) throw new Error("Use a workspace name of 1–40 lowercase letters, digits or hyphens, starting with a letter or digit.");
  if (command === "start" ? !Object.hasOwn(PROFILES, harness) : harness !== undefined) throw new Error(usage);
  const portHarnesses = new Set(["opencode", "t3"]);
  const port = values["local-port"];
  if (port !== undefined && (command !== "start" || !portHarnesses.has(harness) || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error("--local-port is only for OpenCode and T3 Code workspaces and must be in 1..65535.");
  }
  if (values.connect && command !== "start") throw new Error("--connect is only for starting a workspace.");
  const defaultPort = harness === "t3" ? 13773 : 14096;
  const options = { name, harness, localPort: Number(port ?? defaultPort) };
  const exitCode = await workspace(command, options);
  return values.connect ? await workspace("connect", options) : exitCode;
}

try {
  process.exitCode = await main() ?? 0;
} catch (error) {
  console.error("crabhelm-workspace: " + error.message);
  process.exitCode = 1;
}
