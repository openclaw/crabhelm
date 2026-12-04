# Interactive coding workspaces

`crabhelm-workspace` is the operator-side command for personal, reconnectable
coding sessions. It uses the configured Crabbox Serve broker to lease a Linux
x86-64 workspace, installs a pinned harness, and syncs the checkout once.
Crabbox continues to own capacity, SSH, idle timeout, and expiry.

## Start and reconnect

Run from the Git checkout you want to work on, using Node.js 22.19+ and a logged-in
`crabbox` CLI. Point `workspace` at this checkout of Crabhelm:

```sh
workspace="$HOME/Projects/oss/crabhelm/agent-run/bin/crabhelm-workspace.mjs"
node "$workspace" start my-project opencode --connect --local-port 14096
```

The OpenCode V2 server listens on loopback inside the lease. Keep the command
running while you use Rune. Once it reports `http://127.0.0.1:14096`, add that URL
in Rune's **Settings → Server → Add server → Use password**. Get the password
with `node "$workspace" password my-project`. On the Rune home screen, use **Add
project** under that server and select the guest checkout. The folder picker
starts in the checkout; if needed, run `pwd` in the workspace shell to find it.

The URL and password stay the same for this workspace, so `node "$workspace"
connect my-project` reuses the saved entry. Give each simultaneous OpenCode
workspace its own local port.

## T3 Code workspaces

Start an isolated T3 Code server on a Crabbox Serve lease and link it into your
local T3 Code instance:

```sh
node "$workspace" start my-project t3 --local-port 13773
```

`start` mints a per-workspace ClawRouter key, installs T3 Code (`0.1.13`) plus
pinned provider runtimes (`claude`, `codex`, `pi`, controlled via
`CRABHELM_T3_PROVIDERS=claude,codex,pi` or `none`), starts `t3 serve` on
loopback inside the lease, opens a detached dual SSH tunnel (`-L` local port
`13773` by default to guest `3773`, and `-R` guest `18789` back to ClawRouter),
and links the workspace into local T3 Code (`t3 environment link --access
full-access`). Only the key name and `environmentId` are stored in the owner-only
workspace state file; the ClawRouter token never lands in logs or state JSON.

Use `node "$workspace" connect my-project` to ensure the remote T3 Code server
and dual SSH tunnel are alive, or `node "$workspace" stop my-project` to tear
down the tunnel, unlink the T3 Code environment, revoke and verify the
ClawRouter key, and release the Crabbox lease. Give each simultaneous `t3`
workspace its own `--local-port`.

For terminal harnesses, replace `opencode` with any of these names and omit
`--local-port`:

| Name | What opens on `connect` |
| --- | --- |
| `pi` | Upstream Pi |
| `pii` | The pinned leo-labs Pi fork with a fresh Pi profile; add Linux-compatible Pi packages inside the workspace as needed |
| `rusty` | Rusty's native readline client backed by `rustyd`, with one named Rusty session |
| `codex` | Codex CLI |
| `claude` | Claude Code |

Detach a terminal session with **Ctrl+B, D**. Reconnect with the same name to
attach to the existing tmux session. If you quit the harness itself, its native
session files still live on the lease; use its resume command from the workspace
shell.

## Model access

Each workspace starts with its own home directory. Use the harness's normal
provider setup or login from Rune or the terminal. To configure or log in using
the installed CLI and the same home directory, run:

```sh
node "$workspace" shell my-project
```

For Rusty, that shell needs `~/.rusty-router` containing the reachable ClawRouter
origin and `~/.pi/agent/models.json` with the Rusty launcher's
`providers.clawrouter.apiKey` setting. Use a workspace-scoped ClawRouter key.
Building Rusty's pinned appliance also requires local GitHub access to
`leo-labs-ai/rusty-core`; Crabbox does not receive the GitHub credential.

## Status and lifetime

```sh
node "$workspace" status my-project
node "$workspace" stop my-project
```

`connect` never resyncs the checkout. Crabbox ties the lease to the local checkout
path; keep that directory in place until you finish with the workspace. The
workspace, provider logins, edits and session history survive disconnects while
the lease exists. Nothing is saved back to your Mac when the lease expires or
you run `stop`. Save changes you want
to keep before releasing the lease. Use a new name or clear the old lease with
`stop` before creating a replacement.

The defaults are the existing `cpu2` Serve class, a 75-minute idle timeout and a
90-minute TTL. Attaching a terminal refreshes the idle timer; the SSH terminal
does not send Crabbox heartbeats after it attaches. Set
`CRABHELM_WORKSPACE_MACHINE` to pin a trusted Serve donor,
`CRABHELM_WORKSPACE_IDLE_TIMEOUT` to change the idle timeout, or
`CRABHELM_WORKSPACE_TTL` to change the requested maximum lifetime (the broker
still enforces its policy). A failed start attempts to release its exact lease;
if the broker cannot confirm release, the local record stays so `stop` can retry.

This command lives alongside [`agent-run`](agent-run/design.md). These are personal
coding leases; the hosted Crabhelm console still manages OpenClaw claws.
