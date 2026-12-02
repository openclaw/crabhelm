import { StringDecoder } from "node:string_decoder";
import { run } from "./proc.mjs";
import { quote, splitWords } from "./shell.mjs";

// Thin wrapper over the crabbox CLI: one warmed broker lease per run, raw ssh
// for upload, the run itself (with a remote forward) and download, then stop.
export class Crabbox {
  #config;
  #run;
  #cwd;

  constructor(config, { runner = run, cwd } = {}) {
    this.#config = config;
    this.#run = runner;
    this.#cwd = cwd;
  }

  #providerArgs() {
    return ["--provider", this.#config.crabboxProvider];
  }

  async warmup(slug, log = process.stderr, { onSpawn, leaseId } = {}) {
    const c = this.#config;
    const watchProgress = (stream) => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      const writeLines = (text) => {
        const lines = (pending + text).split("\n");
        pending = lines.pop();
        for (const line of lines) if (/^(leased|ready|warmup complete|serve route|run details|waiting)/.test(line)) log.write("agent-run: crabbox " + line + "\n");
      };
      stream.on("data", (chunk) => writeLines(decoder.write(chunk)));
      stream.once("end", () => writeLines(decoder.end() + "\n"));
    };
    const result = await this.#run("crabbox", [
      "warmup", ...this.#providerArgs(), "--type", c.crabboxType, "--class", "standard", "--slug", slug,
      ...(leaseId ? ["--lease-id", leaseId] : []),
      ...(c.crabboxProvider === "serve" && c.crabboxMachine ? ["--serve-machine", c.crabboxMachine] : []),
      "--idle-timeout", c.leaseIdleTimeout, "--ttl", c.leaseTtl,
    ], { cwd: this.#cwd, stdout: "capture", stderr: "capture", onSpawn: (child) => {
      onSpawn?.(child);
      watchProgress(child.stdout);
      watchProgress(child.stderr);
    } });
    const text = result.stdout + "\n" + result.stderr;
    const leased = /leased (\S+) slug=(\S+)/.exec(text);
    if (result.code !== 0 || !leased) {
      const capacity = /serve_capacity_unavailable|awaiting-capacity/.test(text);
      const error = new Error("crabbox warmup failed (exit " + result.code + ")" + (capacity ? ": no broker capacity" : ""));
      error.capacity = capacity;
      error.leaseId = leased?.[1];
      throw error;
    }
    return { leaseId: leased[1], slug: leased[2] };
  }

  // argv for ssh to the lease, as printed by "crabbox ssh".
  async sshArgv(slug) {
    const result = await this.#run("crabbox", ["ssh", ...this.#providerArgs(), "--id", slug], { cwd: this.#cwd });
    if (result.code !== 0) throw new Error("crabbox ssh failed (exit " + result.code + ")");
    const line = result.stdout.trim().split("\n").filter((l) => l.startsWith("'ssh'") || l.startsWith("ssh ")).at(-1);
    if (!line) throw new Error("crabbox ssh printed no ssh command");
    const argv = splitWords(line);
    if (argv[0] !== "ssh" || argv.length < 2) throw new Error("unexpected crabbox ssh output");
    if (this.#config.serveProxyCommand) {
      if (this.#config.crabboxProvider !== "serve") throw new Error("AGENT_RUN_SERVE_PROXY_COMMAND requires provider serve");
      return withServeProxy(argv, this.#config.serveProxyCommand);
    }
    return argv;
  }

  async stop(slug) {
    const result = await this.#run("crabbox", ["stop", ...this.#providerArgs(), "--id", slug], { cwd: this.#cwd });
    const text = result.stdout + "\n" + result.stderr;
    const released = /released lease=(\S+)/.exec(text);
    // The coordinator has no such lease (for example a warmup cancelled by a signal): nothing is left running.
    if (!released && /\/release: http 404\b/.test(text)) return { stopped: true, absent: true, exitCode: result.code, lease: null };
    return { stopped: result.code === 0 && Boolean(released), exitCode: result.code, lease: released?.[1] ?? null };
  }
}

// Replace only the broker relay transport. Both donor and lease SSH authentication
// (including pinned host keys) remain in the CLI-generated command.
export function withServeProxy(argv, proxyCommand) {
  const result = [...argv];
  const index = result.findIndex((arg, i) => i > 0 && result[i - 1] === "-o" && arg.startsWith("ProxyCommand="));
  if (index === -1) throw new Error("serve SSH command has no relay hop to replace");
  const donor = splitWords(result[index].slice("ProxyCommand=".length));
  const relay = donor.findIndex((arg, i) => i > 0 && donor[i - 1] === "-o" && arg.startsWith("ProxyCommand=") && arg.includes("__serve-relay-proxy"));
  if (donor[0] !== "ssh" || relay === -1) throw new Error("serve SSH command has no recognized broker relay hop");
  donor[relay] = "ProxyCommand=" + proxyCommand;
  result[index] = "ProxyCommand=" + donor.map(quote).join(" ");
  return result;
}

// Insert ssh options before the destination (the last word of the argv).
export function sshCommand(baseArgv, { options = [], remote }) {
  const destination = baseArgv.at(-1);
  return [...baseArgv.slice(1, -1), ...options, destination, ...(remote ? [remote] : [])];
}
