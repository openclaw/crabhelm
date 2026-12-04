import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ensureAppliance, loadPins, withCacheLock, writeFileAtomic } from "./appliance.mjs";
import { ClawRouterAdmin, newKeyName } from "./clawrouter.mjs";
import { BANNED_CRABBOX_MACHINES, loadConfig } from "./config.mjs";
import { Crabbox, sshCommand } from "./crabbox.mjs";
import { harness as getHarness } from "./harnesses.mjs";
import { childEnv, run } from "./proc.mjs";
import { quote } from "./shell.mjs";

export const PROFILES = Object.freeze({
  opencode: "opencode", pi: "pi", pii: "pi", rusty: "rustyd", codex: "codex", claude: "claude", t3: "t3",
});

const guest = fileURLToPath(new URL("./workspace-guest.sh", import.meta.url));
const remotePort = 4096;
const t3RemotePort = 3773;
const bootstrapTimeout = 25 * 60_000;
const T3_DEFAULT_PROVIDERS = ["claude", "codex", "pi"];
const T3_ALLOWED_PROVIDERS = new Set(T3_DEFAULT_PROVIDERS);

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

function parseT3Providers(env = process.env) {
  const raw = env.CRABHELM_T3_PROVIDERS;
  if (raw === undefined) return [...T3_DEFAULT_PROVIDERS];
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "none") return [];
  const names = [...new Set(trimmed.split(",").map((item) => item.trim()).filter(Boolean))];
  for (const name of names) {
    if (!T3_ALLOWED_PROVIDERS.has(name)) {
      throw new Error("Unsupported CRABHELM_T3_PROVIDERS entry: " + name + " (expected claude, codex, pi, or none)");
    }
  }
  return names;
}

function buildPiModelsJson(config) {
  if (existsSync(config.piModelsFile)) {
    const files = getHarness("pi").remoteConfig({
      config, remoteBaseUrl: "http://127.0.0.1:" + config.remotePort,
    });
    return files["pi/models.json"];
  }
  return JSON.stringify({
    providers: {
      [config.piProvider]: {
        baseUrl: "http://127.0.0.1:" + config.remotePort + "/v1",
        api: "openai-responses",
        apiKey: "$CLAWROUTER_API_KEY",
        models: [
          { id: "gpt-6.2-astra-200k", name: "gpt-6.2-astra-200k", reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 16384 },
        ],
      },
    },
  }, null, 2) + "\n";
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function t3TunnelLogPath(config, name) {
  return join(config.stateDir, name + ".tunnel.log");
}

function readLogTail(path) {
  try { return readFileSync(path, "utf8").trim().split("\n").slice(-8).join("\n"); }
  catch { return ""; }
}

async function killTunnel(pid, logPath) {
  if (pidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 15 && pidAlive(pid); i++) await delay(100);
    if (pidAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  if (logPath) rmSync(logPath, { force: true });
}

async function isHttpListening(url) {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1_500) });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

async function startT3Tunnel(config, record, crabbox) {
  const base = await crabbox.sshArgv(record.leaseId);
  const router = new URL(config.routerOrigin);
  const routerPort = router.port || (router.protocol === "https:" ? "443" : "80");
  const args = sshCommand(base, {
    options: [
      "-N", "-T",
      "-o", "ExitOnForwardFailure=yes",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=3",
      "-L", "127.0.0.1:" + record.localPort + ":127.0.0.1:" + t3RemotePort,
      "-R", "127.0.0.1:" + config.remotePort + ":" + router.hostname + ":" + routerPort,
    ],
  });
  const logPath = t3TunnelLogPath(config, record.name);
  const logFd = openSync(logPath, "w", 0o600);
  let child;
  try {
    child = spawn("ssh", args, {
      cwd: record.repo, env: childEnv(), detached: true, stdio: ["ignore", logFd, logFd],
    });
  } finally {
    closeSync(logFd);
  }
  if (!child.pid) throw new Error("Failed to spawn SSH tunnel for " + record.name);
  let exitState = null;
  child.once("exit", (code, signal) => { exitState = { code, signal }; });
  child.unref();

  const localUrl = "http://127.0.0.1:" + record.localPort + "/";
  for (let attempt = 0; attempt < 60; attempt++) {
    if (exitState) {
      const detail = readLogTail(logPath);
      throw new Error("SSH tunnel for " + record.name + " exited early (" + (exitState.code ?? exitState.signal) + ")" + (detail ? "\n" + detail : ""));
    }
    if (await isHttpListening(localUrl)) return child.pid;
    await delay(250);
  }
  const detail = readLogTail(logPath);
  await killTunnel(child.pid, logPath);
  throw new Error("SSH tunnel for " + record.name + " did not become ready on 127.0.0.1:" + record.localPort + (detail ? "\n" + detail : ""));
}

function parsePairingToken(output) {
  const match = /^Token:\s*(\S+)$/m.exec(output);
  if (!match) throw new Error("Could not extract pairing token from T3 Code pair output.");
  return match[1];
}

async function linkT3Environment(localUrl, pairingToken) {
  const link = await run("t3", ["environment", "link", "--from", "-", "--access", "full-access"], {
    input: localUrl + " " + pairingToken + "\n",
  });
  if (link.code !== 0) {
    const detail = (link.stderr.trim() || link.stdout.trim()).split("\n").slice(-5).join("\n");
    throw new Error("Could not link T3 Code workspace environment (exit " + link.code + ")" + (detail ? "\n" + detail : ""));
  }
  const rawList = await checked("t3", ["environment", "list", "--json"], {}, "Could not list T3 Code environments");
  const list = JSON.parse(rawList);
  const matched = Array.isArray(list) ? list.find((entry) => Array.isArray(entry.urls) && entry.urls.includes(localUrl)) : undefined;
  if (!matched?.environmentId) throw new Error("Linked T3 Code environment was not found for " + localUrl);
  return matched.environmentId;
}

async function unlinkT3Environment(environmentId) {
  if (!environmentId) return;
  const result = await run("t3", ["environment", "unlink", environmentId]);
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join("\n");
    console.error("crabhelm-workspace: warning: could not unlink T3 Code environment " + environmentId + (detail ? " (" + detail + ")" : ""));
  }
}

async function install(config, record, appliances, crabbox, extra = {}) {
  const stage = mkdtempSync(join(config.stateDir, ".upload-"));
  try {
    const [runtime, ...rest] = appliances;
    const launcher = record.harness === "rusty" ? rest[0] : undefined;
    const providerNames = extra.providers ?? [];
    const providerAppliances = record.harness === "t3" ? rest : [];
    const settings = {
      profile: record.harness, binary: PROFILES[record.harness], socket: record.socket,
      version: runtime.version, runtime_digest: runtime.sha256, launcher_digest: launcher?.sha256 ?? "",
      ...(record.harness === "t3" ? {
        clawrouter_port: String(config.remotePort),
        providers: providerNames.join(" "),
        ...Object.fromEntries(providerNames.map((pname, i) => ["provider_" + pname + "_digest", providerAppliances[i].sha256])),
      } : {}),
    };
    writeFileSync(join(stage, "settings"), Object.entries(settings).map(([key, value]) => key + "=" + quote(value) + "\n").join(""));
    symlinkSync(guest, join(stage, "guest.sh"));
    symlinkSync(resolve(runtime.path), join(stage, "runtime.tgz"));
    const tarFiles = ["settings", "guest.sh", "runtime.tgz"];
    if (launcher) {
      symlinkSync(resolve(launcher.path), join(stage, "launcher.tgz"));
      tarFiles.push("launcher.tgz");
    }
    if (record.password) {
      writeFileSync(join(stage, "password"), record.password + "\n", { mode: 0o600 });
      tarFiles.push("password");
    }
    if (record.harness === "t3") {
      for (let i = 0; i < providerNames.length; i++) {
        const archiveName = "provider-" + providerNames[i] + ".tgz";
        symlinkSync(resolve(providerAppliances[i].path), join(stage, archiveName));
        tarFiles.push(archiveName);
      }
      if (extra.clawrouterToken) {
        writeFileSync(join(stage, "clawrouter-token"), extra.clawrouterToken + "\n", { mode: 0o600 });
        tarFiles.push("clawrouter-token");
      }
      if (extra.piModelsJson) {
        writeFileSync(join(stage, "pi-models.json"), extra.piModelsJson, { mode: 0o600 });
        tarFiles.push("pi-models.json");
      }
      if (extra.codexCatalogPath && existsSync(extra.codexCatalogPath)) {
        symlinkSync(resolve(extra.codexCatalogPath), join(stage, "codex-model-catalog.json"));
        tarFiles.push("codex-model-catalog.json");
      }
    }
    const archive = join(stage, "upload.tar");
    await checked("tar", ["-chf", archive, "-C", stage, ...tarFiles], { env: childEnv(process.env, { COPYFILE_DISABLE: "1" }) }, "Could not pack the workspace appliance");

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
  await killTunnel(record.tunnelPid, t3TunnelLogPath(config, record.name));
  await unlinkT3Environment(record.environmentId);
  let keyError;
  if (record.clawrouterKeyName) {
    const proof = await new ClawRouterAdmin(config).revokeAndProve(record.clawrouterKeyName);
    if (!proof.ok) {
      keyError = new Error("ClawRouter did not confirm revocation of " + record.clawrouterKeyName + (proof.error ? " (" + proof.error + ")" : "") + "; kept the workspace record.");
    }
  }
  const crabbox = new Crabbox(config, { cwd: existsSync(record.repo) ? record.repo : config.stateDir });
  const result = await crabbox.stop(record.leaseId);
  if (!result.stopped || (!result.absent && result.lease !== record.leaseId)) {
    throw new Error("Crabbox did not confirm release of " + record.leaseId + "; kept the workspace record.");
  }
  if (keyError) throw keyError;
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

  if (harness === "t3" && await isHttpListening("http://127.0.0.1:" + localPort + "/")) {
    throw new Error("Local port " + localPort + " is already in use; pass --local-port with a free port.");
  }

  const pins = loadPins();
  Object.assign(pins.harnesses, pins.workspaceHarnesses);
  const crabbox = new Crabbox(config, { cwd: repo });
  const providerNames = harness === "t3" ? parseT3Providers() : [];
  const applianceNames = harness === "rusty" ? [harness, "rusty-launcher"] : [harness, ...providerNames];
  const appliances = await Promise.all(applianceNames.map((item) => ensureAppliance({ config, pins, harness: item, crabbox })));
  const socket = randomBytes(10).toString("hex");
  const minted = harness === "t3" ? await new ClawRouterAdmin(config).mint(newKeyName()) : undefined;
  const record = {
    name, repo, harness, localPort, socket, state: "starting", leaseId: "cbx_" + randomBytes(6).toString("hex"),
    version: appliances[0].version,
    ...(harness === "opencode" ? { password: randomBytes(32).toString("base64url") } : {}),
    ...(minted ? { clawrouterKeyName: minted.name } : {}),
  };
  const save = () => writeFileAtomic(path, JSON.stringify(record) + "\n", { mode: 0o600 });
  save();
  try {
    const { leaseId } = await crabbox.warmup("crabhelm-" + socket, process.stderr, { leaseId: record.leaseId });
    if (leaseId !== record.leaseId) throw new Error("Crabbox returned " + leaseId + " instead of requested lease " + record.leaseId + ".");
    const extra = harness === "t3" ? {
      providers: providerNames,
      clawrouterToken: minted.token,
      piModelsJson: buildPiModelsJson(config),
      codexCatalogPath: join(process.env.HOME || homedir(), ".codex/model-catalog.clawrouter.json"),
    } : {};
    await install(config, record, appliances, crabbox, extra);
    if (harness === "t3") {
      record.tunnelPid = await startT3Tunnel(config, record, crabbox);
      save();
      const base = await crabbox.sshArgv(record.leaseId);
      const pairOut = await checked("ssh", sshCommand(base, {
        options: ["-T"], remote: "bash " + remoteRoot(record) + "/guest.sh pair",
      }), { cwd: repo, timeoutMs: 60_000 }, "Could not mint T3 Code pairing token");
      const token = parsePairingToken(pairOut);
      record.environmentId = await linkT3Environment("http://127.0.0.1:" + record.localPort, token);
    }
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
  const crabbox = new Crabbox(config, { cwd });
  const base = await crabbox.sshArgv(record.leaseId);
  const remote = "bash " + remoteRoot(record) + "/guest.sh " + command;
  if (command === "connect" && record.harness === "opencode") {
    await checked("ssh", sshCommand(base, { options: ["-T"], remote }), { cwd, timeoutMs: 180_000 }, "Could not start OpenCode");
    return await tunnel(record, cwd);
  }
  if (command === "connect" && record.harness === "t3") {
    await checked("ssh", sshCommand(base, { options: ["-T"], remote }), { cwd, timeoutMs: 180_000 }, "Could not start T3 Code");
    const localUrl = "http://127.0.0.1:" + record.localPort;
    if (!pidAlive(record.tunnelPid) || !await isHttpListening(localUrl + "/")) {
      await killTunnel(record.tunnelPid, t3TunnelLogPath(config, record.name));
      record.tunnelPid = await startT3Tunnel(config, record, crabbox);
      writeFileAtomic(path, JSON.stringify(record) + "\n", { mode: 0o600 });
    }
    console.log(localUrl);
    if (record.environmentId) console.error("Linked environment: " + record.environmentId);
    return;
  }
  return await foreground("ssh", sshCommand(base, { options: ["-tt"], remote }), { cwd }).done;
}
