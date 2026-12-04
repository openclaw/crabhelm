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
  const { appendFileSync, writeFileSync } = require("node:fs");
  const args = process.argv.slice(2);
  if (args[0] === "-T") process.stdin.resume();
  appendFileSync(process.env.TEST_LOG, JSON.stringify(["transport", ...args]) + "\n");
  if (args.includes("-N")) {
    const lIdx = args.indexOf("-L");
    const forward = lIdx >= 0 ? args[lIdx + 1] : "";
    const port = Number(forward.split(":")[1]);
    const http = require("node:http");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("t3-ok");
    });
    server.listen(port, "127.0.0.1", () => {
      if (process.env.TEST_TUNNEL_READY_FILE) writeFileSync(process.env.TEST_TUNNEL_READY_FILE, String(process.pid));
    });
    const shutdown = () => server.close(() => process.exit(0));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    return;
  }
  if (args.at(-1)?.endsWith("/guest.sh pair")) {
    console.log("Pairing with 127.0.0.1:3773\nToken: testpairtok123\nExpires: 2026-12-04T12:00:00Z");
  }
}

function stubT3() {
  const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
  const args = process.argv.slice(2);
  const sub = args.slice(0, 2).join(" ");
  if (sub === "environment link") {
    const stdin = readFileSync(0, "utf8").trim();
    const [url, token] = stdin.split(/\s+/);
    appendFileSync(process.env.TEST_LOG, JSON.stringify(["t3", "environment", "link", "--url", url, "--has-token", Boolean(token)]) + "\n");
    writeFileSync(process.env.TEST_T3_ENVS, JSON.stringify([{
      environmentId: "env-t3-test-001",
      label: "t3-workspace",
      urls: [url],
      status: "reachable",
    }]));
    return;
  }
  if (sub === "environment list") {
    appendFileSync(process.env.TEST_LOG, JSON.stringify(["t3", ...args]) + "\n");
    try { process.stdout.write(readFileSync(process.env.TEST_T3_ENVS, "utf8")); }
    catch { process.stdout.write("[]"); }
    return;
  }
  if (sub === "environment unlink") {
    appendFileSync(process.env.TEST_LOG, JSON.stringify(["t3", ...args]) + "\n");
    writeFileSync(process.env.TEST_T3_ENVS, "[]");
    return;
  }
  appendFileSync(process.env.TEST_LOG, JSON.stringify(["t3", ...args]) + "\n");
}

function stubKubectl() {
  const { appendFileSync } = require("node:fs");
  const args = process.argv.slice(2);
  const eIdx = args.indexOf("-e");
  const op = args[eIdx + 2];
  const name = args[eIdx + 3];
  const sha = args[eIdx + 4];
  appendFileSync(process.env.TEST_LOG, JSON.stringify(["kubectl", op, name, Boolean(sha)]) + "\n");
  if (op === "put") {
    console.log(JSON.stringify({ ok: true, op, credentials: [{ credentialId: name, enabled: true, active: true }] }));
    return;
  }
  if (op === "revoke" || op === "get") {
    console.log(JSON.stringify({ ok: true, op, credentials: [{ credentialId: name, enabled: false, active: false }] }));
    return;
  }
  console.log(JSON.stringify({ ok: true, op, credentials: [] }));
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "crabhelm-workspace-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const cache = join(dir, "cache");
  const log = join(dir, "calls");
  const state = join(dir, "state");
  const envs = join(dir, "t3-envs.json");
  mkdirSync(bin);
  mkdirSync(join(cache, "appliances"), { recursive: true });
  writeFileSync(envs, "[]");
  const pins = loadPins();
  Object.assign(pins.harnesses, pins.workspaceHarnesses);
  const path = join(cache, "fake.tgz");
  const archive = Buffer.from("fixture handled by fake SSH");
  writeFileSync(path, archive);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const index = Object.fromEntries(["pi", "opencode", "t3", "claude", "codex"].map((name) => [applianceKey(pins, name), {
    path, sha256, version: pins.harnesses[name].version,
  }]));
  writeFileSync(join(cache, "appliances", "index.json"), JSON.stringify(index));

  for (const [name, stub] of [["crabbox", stubCrabbox], ["ssh", stubSsh], ["t3", stubT3], ["kubectl", stubKubectl]]) {
    writeFileSync(join(bin, name), "#!" + process.execPath + "\n(" + stub.toString() + ")()\n", { mode: 0o755 });
  }
  await exec("git", ["init", "-q"], { cwd: dir });
  const env = {
    PATH: bin + ":" + process.env.PATH, HOME: dir, TEST_LOG: log, TEST_T3_ENVS: envs,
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

test("t3 workspace provisions dual SSH tunnel, links into T3 Code, reconnects if tunnel dies, and revokes on stop", async (t) => {
  const { call, calls, record } = await fixture(t);
  const net = await import("node:net");
  const port = await new Promise((resolvePort, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address().port;
      s.close(() => resolvePort(addr));
    });
    s.on("error", reject);
  });

  await call(["start", "t3dev", "t3", "--local-port", String(port)], { CRABHELM_T3_PROVIDERS: "pi" });
  const state = JSON.parse(readFileSync(record("t3dev"), "utf8"));
  t.after(() => { try { if (state.tunnelPid) process.kill(state.tunnelPid, "SIGKILL"); } catch {} });

  assert.equal(state.harness, "t3");
  assert.equal(state.state, "ready");
  assert.equal(state.localPort, port);
  assert.equal(state.environmentId, "env-t3-test-001");
  assert.match(state.clawrouterKeyName, /^agentrun_/);
  assert.ok(!("clawrouterToken" in state) && !("token" in state));
  assert.ok(Number.isInteger(state.tunnelPid) && state.tunnelPid > 0);
  process.kill(state.tunnelPid, 0);

  const trace = calls();
  const tunnelCall = trace.find((row) => row[0] === "transport" && row.includes("-N"));
  assert.ok(tunnelCall);
  assert.ok(tunnelCall.includes("127.0.0.1:" + port + ":127.0.0.1:3773"));
  assert.ok(tunnelCall.includes("127.0.0.1:18789:clawrouter-lue.tail59faed.ts.net:8789"));
  assert.ok(trace.some((row) => row[0] === "t3" && row[1] === "environment" && row[2] === "link" && row[4] === "http://127.0.0.1:" + port && row[6] === true));
  assert.ok(!JSON.stringify(trace).includes("testpairtok123"));

  // Simulate dropped tunnel and verify connect revives it cleanly
  process.kill(state.tunnelPid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 150));
  const conn = await call(["connect", "t3dev"]);
  assert.equal(conn.stdout.trim(), "http://127.0.0.1:" + port);
  const reconnected = JSON.parse(readFileSync(record("t3dev"), "utf8"));
  assert.notEqual(reconnected.tunnelPid, state.tunnelPid);
  t.after(() => { try { process.kill(reconnected.tunnelPid, "SIGKILL"); } catch {} });
  process.kill(reconnected.tunnelPid, 0);

  await call(["stop", "t3dev"]);
  assert.throws(() => statSync(record("t3dev")), { code: "ENOENT" });
  assert.throws(() => process.kill(reconnected.tunnelPid, 0), { code: "ESRCH" });
  const stopTrace = calls();
  assert.ok(stopTrace.some((row) => row[0] === "t3" && row[1] === "environment" && row[2] === "unlink" && row[3] === "env-t3-test-001"));
  assert.ok(stopTrace.some((row) => row[0] === "kubectl" && row[1] === "revoke" && row[2] === state.clawrouterKeyName));
});

test("t3 workspace cleans up lease and ClawRouter key if provisioning fails", async (t) => {
  const { call, calls, record } = await fixture(t);
  await assert.rejects(call(["start", "t3fail", "t3", "--local-port", "14779"], {
    TEST_INIT_FAILED: "1",
    CRABHELM_T3_PROVIDERS: "none",
  }), /Could not sync and initialize the workspace/);
  assert.throws(() => statSync(record("t3fail")), { code: "ENOENT" });
  const trace = calls();
  const putRow = trace.find((row) => row[0] === "kubectl" && row[1] === "put");
  assert.ok(putRow);
  assert.ok(trace.some((row) => row[0] === "kubectl" && row[1] === "revoke" && row[2] === putRow[2]));
  assert.ok(trace.some((row) => row[0] === "stop"));
});
