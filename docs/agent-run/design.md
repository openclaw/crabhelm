# agent-run: run any harness agent off the laptop on Crabbox

Status: design for HLM-1 (lane t-20261106-8b12), 2026-11-06. Brief: `~/Projects/personal/agent-manager/docs/design/2026-11-06-crabhelm-harness-agents-brief.md`.
Credential scheme: [credentials.md](credentials.md) (Luke's standing approval, decision `d-20261106-4eaa`).

## Result

`agent-run --harness <h> --prompt-file F [--model M] [--thinking T] [--attach P..] [--out DIR]` runs one non-interactive harness turn.
It asks Harbor capacity placement first. On `local` it runs the harness on the laptop. On `remote` or `queue` it runs the harness on a Crabbox broker lease without asking anyone.
`agent-run place --harness <h> [--run-id ID]` prints the placement decision without running a harness. Pass that JSON file later with `--placement-decision FILE` to reuse the decision and avoid a second capacity check.
It returns the harness exit code, streams stdout and stderr, and writes reports, session files and `receipt.json` into `--out`. See the [dispatch runbook](../../agent-run/docs/ORCHESTRATION.md) for donor selection, result paths and patch return.

## Where it lives

`agent-run/` in the valkyriweb/crabhelm fork: one dependency-free Node 22+ CLI (`agent-run/bin/agent-run.mjs`) plus `node:test` tests.
Crabhelm already owns the same pattern for OpenClaw claws: a Crabbox workspace, a digest-pinned appliance and a scoped ClawRouter child credential.
agent-run is the one-shot version of that pattern. Fleet-specific values (placement helper path, kube context, ClawRouter tailnet origin) are defaults that environment variables override, so the code stays generic.
Skills and the Pi Agent tool call the `agent-run` binary; they do not import the code.

## Flow

```
agent-run ──placement──▶ harbor-capacity-placement.mjs --kind agent
   │ local ─────────────▶ exec harness on the laptop (today's behaviour)
   │ remote/queue
   ├─ mint per-run key ──▶ kubectl exec deploy/clawrouter (admin token stays in the pod env)
   ├─ crabbox warmup --provider serve --type cpu2 (coordinator admits the lease)
   ├─ ssh: upload inputs; restore the appliance tgz from the lease cache, else upload it (sha256 checked on the box)
   ├─ ssh -R 127.0.0.1:18789 → clawrouter-lue.tail59faed.ts.net:8789 ; run harness, stream output
   ├─ ssh: tar reports and sessions back into --out
   └─ finally: revoke key (in-pod) ▸ prove revoked ▸ crabbox stop ▸ write receipt.json
```

## Target choice

| Placement | Target | Why |
|---|---|---|
| `local` | laptop | Load ≤ 16 and memory fine; same as today. |
| `remote` with a reservation | the named reservation (broker only in v1) | Fleet already chose it. |
| `queue` | broker, `--provider serve --type cpu2` | Default fleet path; the coordinator admits leases. Agents are I/O bound, so cpu2 is enough. |

The broker CLI already waits up to 10 minutes for capacity. If it still fails, agent-run exits 75 and leaves the placement queue receipt. After a successful dispatch agent-run removes its own queue receipt, as `docs/capacity-placement.md` requires of the owner.
`lue-kube-pool` is explicit-only (a Fleet port-forward), and the CrabboxJob queue returns only an exit code, so v1 uses neither.

## Model access from the box

Observed 2026-11-06 on broker leases: the box resolves but cannot reach the tailnet ClawRouter (100.76.128.14:443 closed), and `clawrouter.myhorizon.co.za` sits behind Cloudflare Access.
agent-run therefore opens an SSH remote forward from the laptop: the box calls `http://127.0.0.1:18789`, and the laptop's SSH client carries it to the cluster ClawRouter on the tailnet. A probe through this forward returned `/v1/health` 200 from a broker lease.
No infrastructure change, no Access token and no tailnet key reach the box. The cost is that the run depends on the laptop's SSH session, which is light.

## Harness appliances

Each npm harness has one pinned, content-addressed tarball: Node linux-x64 (SHASUMS-verified) plus the harness package at an exact version with its lockfile. Rusty uses a pinned Linux x86_64 release artifact downloaded through authenticated `gh release download`. Grok uses the official xAI CLI installer artifact for Linux x86_64, pinned by version and SHA-256. Prime Agent uses its pinned Linux x64 release bundle, including the Python runtime and bundled resources. Credentials stay on the laptop.
`agent-run appliance build <h>` works in two parts:

1. The laptop resolves the npm lockfile (registry metadata only), downloads the linux-x64 glibc tarballs it lists, and checks each one against its lockfile integrity.
2. If no locked package has an install script, the laptop assembles the tree itself: `npm ci --offline --ignore-scripts --os=linux --cpu=x64 --libc=glibc`. Node stays packed as `node.tgz`, and the box unpacks it per run. The codex appliance took 45 seconds this way.
3. Otherwise a Crabbox lease receives the tarballs over SSH and runs `npm ci --offline`, so install scripts run on Linux and stay off the laptop. Pi takes this path (`@google/genai`, `protobufjs`).

The laptop downloads because broker boxes reach the npm registry at only 6-47 KB/s (measured 2026-11-07); the first Pi build, which downloaded on the box, took about 20 minutes. Fleet confirmed this is a lease-network defect on all three lue-kube donors (`receipts/lease-egress-slow.md`). The same donors carry the SSH relay at about 290 KB/s up and 175 KB/s down, so a 229 MB codex appliance takes about 13 minutes to upload per run until Fleet fixes it. The result is stored under `~/.cache/agent-run/appliances/<h>-<version>-<sha12>.tgz`, and the index records the tarball sha256 and the lockfile sha256.
Each run streams the cached tarball over SSH; the box checks the sha256 before it unpacks it. Nothing is downloaded or installed on the box per run.

| Harness | Box config written per run (key only from env) |
|---|---|
| pi | `models.json` provider `clawrouter`, `baseUrl http://127.0.0.1:18789`, `api anthropic-messages`, `apiKey CLAWROUTER_API_KEY`; `pi -p` |
| codex | fresh `CODEX_HOME` with `config.toml`: `model_provider clawrouter`, `base_url http://127.0.0.1:18789/v1`, `env_key CLAWROUTER_API_KEY`, `wire_api responses`, `supports_websockets true`; `codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox` (the lease is a disposable container; Codex's own sandbox needs Landlock and seccomp, which rootless broker containers do not reliably provide). Codex prefers WebSocket and owns session-scoped HTTP/SSE fallback when the upgrade is unavailable or stream retries are exhausted. Incomplete responses may be retried after text deltas; this is not an exactly-once transport guarantee. The rollout under `$CODEX_HOME/sessions` and the last message are copied back. |
| claude | `CLAUDE_CONFIG_DIR` per run, `ANTHROPIC_BASE_URL http://127.0.0.1:18789`, `ANTHROPIC_API_KEY` set from `CLAWROUTER_API_KEY` (sent as `x-api-key`, which ClawRouter accepts); `claude -p --bare --dangerously-skip-permissions`, prompt on stdin. The pin sets `ignoreScripts` and `entry`: the postinstall only copies the native binary over a stub, so the laptop links `bin/claude` to that binary instead. Project transcripts are copied back. |
| rusty | Pinned rustyd 0.1.5 Linux x86_64 release artifact; rustyd print uses the Responses transport through the forwarded ClawRouter endpoint, an env-backed per-run OPENAI_API_KEY, and an isolated no-tools profile; session JSONL is returned under --out/session. |
| grok | Pinned Grok CLI 1.0.78 Linux x86_64 binary; isolated `GROK_HOME`; custom model uses Chat Completions at `http://127.0.0.1:18789/v1` and env-backed `XAI_API_KEY`; session database is returned under --out/session. |
| prime-agent | Pinned Prime Agent 0.10.0 Linux x64 release bundle; isolated `HOME`; one print-mode turn uses OpenAI Responses at `http://127.0.0.1:18789/v1`, a custom model entry, env-backed `OPENAI_API_KEY`, and an isolated session directory under --out/session. Telemetry and startup network operations are disabled. |

ClawRouter allows the `xai` provider on per-run keys under the approval recorded in PR #7 (merged SHA `97c1728257b17ea172f08405541ec887bbe2be53`). The Grok slice uses `xai/grok-4.7` through that provider.

## Receipts and exit codes

`receipt.json`: placement JSON, target, lease id, slug, crabbox run id, harness, appliance sha256, model, exit code, key name, revoke proof, `lease cleanup stopped=true`. It holds no key material.
Exit codes: the harness's own code; 75 queued without capacity; 3 agent-run infrastructure failure (cleanup still ran).

## Cleanup

All remote work runs inside one `try/finally` with SIGINT and SIGTERM handlers: revoke the key, check that it is revoked, then `crabbox stop`.
Each lease has `--idle-timeout 75m --ttl 90m`, so a lease left by a killed agent-run ends within 75 minutes.
The idle timeout is the run budget, not a short keepalive window: on serve leases a raw SSH session closes at the lease's idle timeout even while `crabbox heartbeat` refreshes the lease (observed 2026-11-06 with a 3-minute timeout).
Keys have no expiry in ClawRouter, so every agent-run first runs a sweep: it revokes an enabled `agentrun_*` device only when its local run lock identifies a dead process. Keys without a local ownership record may belong to another control host and are left alone.

## Pi Agent tool and Workflow hook

The my-pi subagent hook currently probes placement but keeps all children local. It does not dispatch children through the prompt-only adapter. Workflow children use the same spawn path.

The opt-in [Pi child-context transport](pi-context.md) adds `--pi-context-file` for an exact effective system prompt, enforced stock tool allow-list and normalized prior history. It uses the pinned Pi SDK rather than the CLI preamble. Unsupported configurations and local placement fail closed; callers retain their existing local sessions. Remote hook enablement belongs in a separate my-pi change after this adapter merges. Reflection acceptance waits for that change to merge and be installed.

## Slices

1. Pi: placement, key mint and revoke, broker lease, appliance, reverse forward, receipts, sweep.
2. Codex, 3. Claude, 4. Grok, 5. prime-agent, 6. Rusty (this slice), 7. OpenClaw: one appliance and one config writer each.
8. Pi Agent/Workflow hook; then the reflect acceptance for session 01a1acec.
