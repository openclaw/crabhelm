import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { applianceKey, loadPins } from "../lib/appliance.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/crabhelm-workspace.mjs", import.meta.url));
function stubCrabbox() {
  const { appendFileSync } = require("node:fs");
  const args = process.argv.slice(2);
  const { TEST_LOG, TEST_INIT_FAILED, TEST_WRONG_RELEASE } = process.env;
  const id = (flag) => args[args.indexOf(flag) + 1];
  appendFileSync(TEST_LOG, JSON.stringify(args) + "\n");
  switch (args[0]) {
    case "warmup": console.log("leased " + id("--lease-id") + " slug=" + id("--slug")); break;
    case "ssh": console.log("ssh workspace-test-host"); break;
    case "run":
      if (TEST_INIT_FAILED) {
        console.error("broken workspace bootstrap");
        process.exitCode = 1;
      }
      break;
    case "stop": console.log("released lease=" + (TEST_WRONG_RELEASE || id("--id"))); break;
    case "status": console.log(JSON.stringify({ id: id("--id"), ready: true })); break;
    default: process.exitCode = 2;
  }
}

function stubSsh() {
  const { appendFileSync } = require("node:fs");
  const args = process.argv.slice(2);
  if (args[0] === "-T") process.stdin.resume();
  appendFileSync(process.env.TEST_LOG, JSON.stringify(["transport", ...args]) + "\n");
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "crabhelm-workspace-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const cache = join(dir, "cache");
  const log = join(dir, "calls");
  const state = join(dir, "state");
  mkdirSync(bin);
  mkdirSync(join(cache, "appliances"), { recursive: true });
  const pins = loadPins();
  Object.assign(pins.harnesses, pins.workspaceHarnesses);
  const path = join(cache, "fake.tgz");
  const archive = Buffer.from("fixture handled by fake SSH");
  writeFileSync(path, archive);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const index = Object.fromEntries(["pi", "opencode"].map((name) => [applianceKey(pins, name), {
    path, sha256, version: pins.harnesses[name].version,
  }]));
  writeFileSync(join(cache, "appliances", "index.json"), JSON.stringify(index));

  for (const [name, stub] of [["crabbox", stubCrabbox], ["ssh", stubSsh]]) {
    writeFileSync(join(bin, name), "#!" + process.execPath + "\n(" + stub.toString() + ")()\n", { mode: 0o755 });
  }
  await exec("git", ["init", "-q"], { cwd: dir });
  const env = {
    PATH: bin + ":" + process.env.PATH, HOME: dir, TEST_LOG: log,
    AGENT_RUN_CACHE_DIR: cache, CRABHELM_WORKSPACE_STATE_DIR: state,
  };
  return {
    call: (args, extraEnv) => exec(process.execPath, [cli, ...args], { cwd: dir, env: { ...env, ...extraEnv } }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").map(JSON.parse),
    record: (name) => join(state, name + ".json"),
  };
}

test("concurrent starts provision once and reconnect never syncs the checkout", async (t) => {
  const { call, calls, record } = await fixture(t);
  await Promise.all([call(["start", "repo", "pi"]), call(["start", "repo", "pi"])]);
  const { leaseId } = JSON.parse(readFileSync(record("repo"), "utf8"));
  await call(["connect", "repo"]);
  await call(["connect", "repo"]);
  await call(["stop", "repo"]);
  const trace = calls();
  assert.equal(trace.filter(([action]) => action === "warmup").length, 1);
  assert.equal(trace.filter(([action]) => action === "run").length, 1);
  assert.equal(trace.filter(([action, flag]) => action === "transport" && flag === "-tt").length, 2);
  assert.deepEqual(trace.at(-1), ["stop", "--provider", "serve", "--id", leaseId]);
});

test("an unconfirmed cleanup retains the exact lease and an owner-only Rune password", async (t) => {
  const { call, calls, record } = await fixture(t);
  await assert.rejects(call(["start", "repo", "opencode"], {
    TEST_INIT_FAILED: "1", TEST_WRONG_RELEASE: "cbx_other123",
  }), /Run stop repo to retry lease cleanup/);
  const state = JSON.parse(readFileSync(record("repo"), "utf8"));
  const warmup = calls().find(([action]) => action === "warmup");
  assert.match(state.leaseId, /^cbx_[a-f0-9]{12}$/);
  assert.equal(warmup[warmup.indexOf("--lease-id") + 1], state.leaseId);
  assert.equal(statSync(record("repo")).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(calls()).includes(state.password));
  await assert.rejects(call(["connect", "repo"]), /unfinished start/);
  await call(["stop", "repo"]);
  assert.throws(() => statSync(record("repo")), { code: "ENOENT" });
});
