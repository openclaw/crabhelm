import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ensureAppliance, loadPins, withCacheLock, writeFileAtomic } from "./appliance.mjs";
import { BANNED_CRABBOX_MACHINES, loadConfig } from "./config.mjs";
import { Crabbox, sshCommand } from "./crabbox.mjs";
import { childEnv, run } from "./proc.mjs";
import { quote } from "./shell.mjs";

export const PROFILES = Object.freeze({
  opencode: "opencode", pi: "pi", pii: "pi", rusty: "rustyd", codex: "codex", claude: "claude",
});

const guest = fileURLToPath(new URL("./workspace-guest.sh", import.meta.url));
const remotePort = 4096;
const bootstrapTimeout = 12 * 60_000;

function configForWorkspace(env = process.env) {
  const config = loadConfig(env);
  const machine = env.CRABHELM_WORKSPACE_MACHINE || config.crabboxMachine || env.CRABBOX_SERVE_MACHINE;
  if (BANNED_CRABBOX_MACHINES.includes(machine)) throw new Error("Client production hosts cannot run coding workspaces.");
  return {
    ...config,
    stateDir: resolve(env.CRABHELM_WORKSPACE_STATE_DIR || join(env.HOME || homedir(), ".local/state/crabhelm-workspaces")),
    crabboxProvider: "serve",
    crabboxMachine: machine,
    leaseIdleTimeout: env.CRABHELM_WORKSPACE_IDLE_TIMEOUT || "75m",
    leaseTtl: env.CRABHELM_WORKSPACE_TTL || "90m",
  };
}

function remoteRoot(record) {
  return '"$HOME/.local/state/crabhelm-workspaces/' + record.socket + '"';
}

function crabboxArgs(command, record) {
  return [command, "--provider", "serve", "--id", record.leaseId];
}

async function checked(command, args, options, description) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-8).join("\n");
    throw new Error(description + " (exit " + result.code + ")" + (detail ? "\n" + detail : ""));
  }
  return result.stdout;
}

function loadRecord(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function install(config, record, appliances, crabbox) {
  const stage = mkdtempSync(join(config.stateDir, ".upload-"));
  try {
    const [runtime, launcher] = appliances;
    const settings = {
      profile: record.harness, binary: PROFILES[record.harness], socket: record.socket,
      version: runtime.version, runtime_digest: runtime.sha256, launcher_digest: launcher?.sha256 ?? "",
    };
    writeFileSync(join(stage, "settings"), Object.entries(settings).map(([key, value]) => key + "=" + quote(value) + "\n").join(""));
    symlinkSync(guest, join(stage, "guest.sh"));
    symlinkSync(resolve(runtime.path), join(stage, "runtime.tgz"));
    if (launcher) symlinkSync(resolve(launcher.path), join(stage, "launcher.tgz"));
    if (record.password) writeFileSync(join(stage, "password"), record.password + "\n", { mode: 0o600 });
    const archive = join(stage, "upload.tar");
    await checked("tar", ["-chf", archive, "-C", stage, "settings", "guest.sh", "runtime.tgz",
      ...(launcher ? ["launcher.tgz"] : []), ...(record.password ? ["password"] : []),
    ], { env: childEnv(process.env, { COPYFILE_DISABLE: "1" }) }, "Could not pack the workspace appliance");

    const base = await crabbox.sshArgv(record.leaseId);
    const root = remoteRoot(record);
    const unpack = 'umask 077; root=' + root + '; mkdir -p "$root" && tar --no-same-owner -xf - -C "$root"';
    const upload = createReadStream(archive);
    const size = statSync(archive).size;
    console.error("Uploading " + record.harness + " appliance (" + Math.ceil(size / (1024 * 1024)) + " MiB)…");
    const progress = setInterval(() => console.error("Appliance upload: " + Math.floor(upload.bytesRead * 100 / size) + "%"), 30_000);
    progress.unref();
    try {
      await checked("ssh", sshCommand(base, { options: ["-T"], remote: unpack }), {
        cwd: record.repo, input: upload, timeoutMs: bootstrapTimeout,
      }, "Could not upload the workspace appliance");
    } finally {
      clearInterval(progress);
      upload.destroy();
    }
    console.error("Syncing checkout and installing " + record.harness + "…");
    await checked("crabbox", [...crabboxArgs("run", record), "--stop-after", "never", "--", "/bin/bash", "-c", "bash " + root + "/guest.sh install"], {
      cwd: record.repo, timeoutMs: bootstrapTimeout,
    }, "Could not sync and initialize the workspace");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function release(path, record, config) {
  const crabbox = new Crabbox(config, { cwd: existsSync(record.repo) ? record.repo : config.stateDir });
  const result = await crabbox.stop(record.leaseId);
  if (!result.stopped || (!result.absent && result.lease !== record.leaseId)) {
    throw new Error("Crabbox did not confirm release of " + record.leaseId + "; kept the workspace record.");
  }
  rmSync(path);
}

async function start(path, current, config, { name, harness, localPort }) {
  const repo = (await checked("git", ["rev-parse", "--show-toplevel"], {}, "Start from a Git checkout")).trimEnd();
  if (current) {
    if (current.state !== "ready") throw new Error(name + " has an unfinished start; run status or stop before retrying.");
    if (current.repo !== repo || current.harness !== harness || current.localPort !== localPort) {
      throw new Error(name + " already belongs to a different checkout, runtime or port.");
    }
    const status = await checked("crabbox", [...crabboxArgs("status", current), "--json"], { cwd: repo }, "Existing workspace lease unavailable; inspect it with status");
    const lease = JSON.parse(status);
    if (lease.id !== current.leaseId || (lease.state !== "active" && lease.ready !== true)) {
      throw new Error("Existing workspace lease is not active; inspect it with status.");
    }
    return current;
  }

  const pins = loadPins();
  Object.assign(pins.harnesses, pins.workspaceHarnesses);
  const crabbox = new Crabbox(config, { cwd: repo });
  const applianceNames = harness === "rusty" ? [harness, "rusty-launcher"] : [harness];
  const appliances = await Promise.all(applianceNames.map((name) => ensureAppliance({ config, pins, harness: name, crabbox })));
  const socket = randomBytes(10).toString("hex");
  const record = {
    name, repo, harness, localPort, socket, state: "starting", leaseId: "cbx_" + randomBytes(6).toString("hex"),
    version: appliances[0].version,
    ...(harness === "opencode" ? { password: randomBytes(32).toString("base64url") } : {}),
  };
  const save = () => writeFileAtomic(path, JSON.stringify(record) + "\n", { mode: 0o600 });
  save();
  try {
    const { leaseId } = await crabbox.warmup("crabhelm-" + socket, process.stderr, { leaseId: record.leaseId });
    if (leaseId !== record.leaseId) throw new Error("Crabbox returned " + leaseId + " instead of requested lease " + record.leaseId + ".");
    await install(config, record, appliances, crabbox);
    record.state = "ready";
    save();
    return record;
  } catch (error) {
    try { await release(path, record, config); }
    catch {
      throw new Error(error.message + "\nRelease of " + record.leaseId + " was not confirmed. Run stop " + name + " to retry lease cleanup.");
    }
    throw error;
  }
}

function foreground(command, args, { cwd, stdout = "inherit", stdin = "inherit" }) {
  const child = spawn(command, args, { cwd, env: childEnv(), stdio: [stdin, stdout, "inherit"] });
  const interrupt = () => child.kill("SIGTERM");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? (signal ? 130 : 1)));
  }).finally(() => {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  });
  return { child, done };
}

async function tunnel(record, cwd) {
  const origin = "http://127.0.0.1:" + record.localPort;
  const { child, done } = foreground("crabbox", [...crabboxArgs("tunnel", record), "--local-port", String(record.localPort), String(remotePort)], {
    cwd, stdout: "pipe", stdin: "ignore",
  });
  const output = createInterface({ input: child.stdout });
  const exited = done.then((code) => { throw new Error("Crabbox tunnel exited (" + code + ") before OpenCode was reachable."); });
  try {
    const address = await Promise.race([exited, output[Symbol.asyncIterator]().next()]);
    if (address.value !== origin) throw new Error("Crabbox did not report the requested loopback listener.");
    const url = new URL("/api/info", origin);
    const headers = { Authorization: "Basic " + Buffer.from("opencode:" + record.password).toString("base64") };
    const prove = async () => {
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          const options = { redirect: "error", signal: AbortSignal.timeout(2_000) };
          const [anonymous, authenticated] = await Promise.all([fetch(url, options), fetch(url, { ...options, headers })]);
          const info = authenticated.ok ? await authenticated.json() : undefined;
          await anonymous.body?.cancel();
          if (!authenticated.ok) await authenticated.body?.cancel();
          if (anonymous.status === 401 && info?.version?.replace(/^v/, "") === record.version && Number.isInteger(info.pid)) return;
        } catch { /* The SSH listener can be ready before it forwards HTTP. */ }
        await delay(300, undefined, { ref: false });
      }
      throw new Error("The tunnel did not return a healthy, authenticated OpenCode V2 API.");
    };
    await Promise.race([exited, prove()]);
    console.log(origin);
    return await done;
  } finally {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await done.catch(() => {});
  }
}

export async function workspace(command, options) {
  const config = configForWorkspace();
  const { name } = options;
  const stateDir = config.stateDir;
  const path = join(stateDir, name + ".json");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const state = lstatSync(stateDir);
  if (!state.isDirectory() || state.uid !== process.getuid() || (state.mode & 0o077) !== 0) {
    throw new Error("Workspace state must be an owner-only directory: " + stateDir);
  }
  if (command === "start" || command === "stop") {
    await withCacheLock({ cacheDir: config.stateDir }, name, {}, async () => {
      const current = loadRecord(path);
      if (command === "start") {
        const record = await start(path, current, config, options);
        console.log(name + " ready: " + record.harness + " " + record.version + " on " + record.leaseId);
      } else if (current) {
        await release(path, current, config);
        console.log(name + " stopped");
      } else throw new Error("Unknown workspace " + name);
    });
    return;
  }

  const record = loadRecord(path);
  if (!record) throw new Error("Unknown workspace " + name);
  if (command === "status") {
    console.log(name + " " + record.harness + " " + record.state);
    const cwd = existsSync(record.repo) ? record.repo : stateDir;
    return (await run("crabbox", crabboxArgs("status", record), { cwd, stdout: "inherit", stderr: "inherit" })).code;
  }
  if (record.state !== "ready") throw new Error(name + " has an unfinished start; run status or stop before retrying.");
  if (command === "password") {
    if (!record.password) throw new Error("Only OpenCode workspaces have a server password.");
    process.stdout.write(record.password + "\n");
    return;
  }

  const cwd = record.repo;
  if (!existsSync(cwd)) throw new Error("Restore the local checkout path to reconnect to its Crabbox lease: " + cwd);
  const base = await new Crabbox(config, { cwd }).sshArgv(record.leaseId);
  const remote = "bash " + remoteRoot(record) + "/guest.sh " + command;
  if (command === "connect" && record.harness === "opencode") {
    await checked("ssh", sshCommand(base, { options: ["-T"], remote }), { cwd, timeoutMs: 180_000 }, "Could not start OpenCode");
    return await tunnel(record, cwd);
  }
  return await foreground("ssh", sshCommand(base, { options: ["-tt"], remote }), { cwd }).done;
}
