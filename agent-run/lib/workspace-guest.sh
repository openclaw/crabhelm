#!/usr/bin/env bash
# shellcheck disable=SC2154
set -euo pipefail
umask 077

root="$(dirname "$0")"
# shellcheck disable=SC1091
source "$root/settings"

unpack() {
  local target="$1" digest="$2" archive="${3:-$root/$1.tgz}"
  printf '%s  %s\n' "$digest" "$archive" | sha256sum -c --status
  mkdir -p "$root/$target"
  tar -xzf "$archive" -C "$root/$target"
  local node="$root/$target/node"
  if [[ -f "$node.tgz" ]]; then
    mkdir -p "$node"
    tar -xzf "$node.tgz" -C "$node" --strip-components=1
    rm "$node.tgz"
  fi
  rm "$archive"
}

export CRABHELM_WORKSPACE_ROOT="$root"
export HOME="$root/home" XDG_CONFIG_HOME="$root/home/.config" XDG_DATA_HOME="$root/home/.local/share"
export XDG_STATE_HOME="$root/home/.local/state" XDG_CACHE_HOME="$root/home/.cache"
export PATH="$root/runtime/bin:$root/runtime/app/node_modules/.bin:$root/runtime/node/bin:$PATH"
if [[ -d "$root/providers" ]]; then
  for pdir in "$root/providers"/*; do
    [[ -d "$pdir" ]] || continue
    for bindir in "$pdir/bin" "$pdir/app/node_modules/.bin" "$pdir/node/bin"; do
      [[ -d "$bindir" ]] && PATH="$bindir:$PATH"
    done
  done
  export PATH
fi
if [[ "$profile" == t3 ]]; then
  export PI_CODING_AGENT_DIR="$HOME/.pi/agent"
else
  export PI_CODING_AGENT_DIR="$HOME/.pi/$profile"
fi
export RUSTY_HERDR_REPORT=0

if [[ "$profile" == rusty ]]; then
  launcher="$root/launcher/rusty-release/rusty-core-v$version"
  export PATH="$launcher/scripts:$PATH"
fi

json_str() {
  local s="$1"
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  printf '"%s"' "$s"
}

mux() { tmux -f /dev/null -L "crabhelm-$socket" "$@"; }

start_t3() (
  flock 9
  if ! mux has-session -t '=t3' 2>/dev/null; then
    mux new-session -d -s t3 -- bash "$0" serve-t3 9>&-
  fi
  for ((i = 0; i < 60; ++i)); do
    if [[ -s "$root/t3/userdata/server-runtime.json" ]] &&
      curl --noproxy '*' -sS --max-time 2 --output /dev/null http://127.0.0.1:3773/ 2>/dev/null; then
      return
    fi
    mux has-session -t '=t3' 2>/dev/null || break
    sleep 1
  done
  echo "T3 Code did not become ready; see $root/t3.log." >&2
  return 1
) 9>"$root/t3.lock"

start_opencode() (
  flock 9
  if ! mux has-session -t '=opencode' 2>/dev/null; then
    mux new-session -d -s opencode -- bash "$0" serve 9>&-
  fi
  local password
  password=$(<"$root/password")
  for ((i = 0; i < 60; ++i)); do
    if printf 'user = "opencode:%s"\n' "$password" |
      curl --noproxy '*' --config - -fsS --max-time 2 --output /dev/null http://127.0.0.1:4096/api/info 2>/dev/null; then
      return
    fi
    mux has-session -t '=opencode' 2>/dev/null || break
    sleep 1
  done
  echo "OpenCode did not become ready; see $root/opencode.log." >&2
  return 1
) 9>"$root/opencode.lock"

case "$1" in
  install)
    [[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || { echo 'Coding workspaces require Linux x86_64.' >&2; exit 1; }
    packages=(tmux)
    if [[ "$profile" == rusty ]]; then
      packages+=(python3 jq)
    elif [[ "$profile" == t3 ]]; then
      packages+=(curl)
    fi
    missing=()
    for package in "${packages[@]}"; do
      command -v "$package" >/dev/null || missing+=("$package")
    done
    if (( ${#missing[@]} )); then
      apt=(apt-get)
      if (( EUID != 0 )); then apt=(sudo -n apt-get); fi
      "${apt[@]}" update -qq
      "${apt[@]}" install -y -qq "${missing[@]}"
    fi
    mkdir -p "$HOME"
    unpack runtime "$runtime_digest"
    if [[ "$profile" == rusty ]]; then
      unpack launcher "$launcher_digest"
      mkdir -p "$launcher/target/release"
      install -m 755 "$root/runtime/bin/rustyd" "$launcher/target/release/rustyd"
      rusty --version
    fi
    "$binary" --version
    printf '%s\n' "$PWD" > "$root/checkout"
    if [[ "$profile" == opencode ]]; then
      start_opencode
    elif [[ "$profile" == t3 ]]; then
      for provider in ${providers:-}; do
        digest_var="provider_${provider}_digest"
        unpack "providers/$provider" "${!digest_var}" "$root/provider-$provider.tgz"
        bindir="$root/providers/$provider/bin"
        appbin="$root/providers/$provider/app/node_modules/.bin"
        nodebin="$root/providers/$provider/node/bin"
        [[ -d "$nodebin" ]] && export PATH="$nodebin:$PATH"
        [[ -d "$appbin" ]] && export PATH="$appbin:$PATH"
        [[ -d "$bindir" ]] && export PATH="$bindir:$PATH"
      done
      token="$(tr -d '\r\n' < "$root/clawrouter-token")"
      rm -f "$root/clawrouter-token"
      router_base="http://127.0.0.1:${clawrouter_port:-18789}"
      mkdir -p "$root/t3/userdata" "$HOME/.codex" "$HOME/.pi/agent"
      cat > "$root/t3/userdata/service.env" <<ENVEOF
CLAWROUTER_API_KEY=$token
OPENAI_API_KEY=$token
OPENAI_BASE_URL=$router_base/v1
ANTHROPIC_AUTH_TOKEN=$token
ANTHROPIC_BASE_URL=$router_base
CODEX_HOME=$HOME/.codex
PI_CODING_AGENT_DIR=$HOME/.pi/agent
ENVEOF
      chmod 0600 "$root/t3/userdata/service.env"

      catalog_line=""
      if [[ -s "$root/codex-model-catalog.json" ]]; then
        install -m 0600 "$root/codex-model-catalog.json" "$HOME/.codex/model-catalog.clawrouter.json"
        rm -f "$root/codex-model-catalog.json"
        catalog_line="model_catalog_json = $(json_str "$HOME/.codex/model-catalog.clawrouter.json")"
      fi
      cat > "$HOME/.codex/config.toml" <<CODEXEOF
model_provider = "clawrouter"
${catalog_line}
model = "clawrouter/gpt-6.2-sol-200k"
model_reasoning_effort = "medium"
sandbox_mode = "danger-full-access"
approval_policy = "never"

[model_providers.clawrouter]
name = "clawrouter"
base_url = $(json_str "$router_base/v1")
env_key = "CLAWROUTER_API_KEY"
wire_api = "responses"
supports_websockets = true
CODEXEOF
      chmod 0600 "$HOME/.codex/config.toml"

      if [[ -s "$root/pi-models.json" ]]; then
        install -m 0600 "$root/pi-models.json" "$HOME/.pi/agent/models.json"
        rm -f "$root/pi-models.json"
      fi

      cat > "$root/t3/userdata/settings.json" <<SETTINGSEOF
{
  "enableDeviceSupport": false,
  "defaultThreadEnvMode": "worktree",
  "linkedEnvironmentsEnabled": true,
  "defaultModelSelection": {
    "instanceId": "codex",
    "model": "clawrouter/gpt-6.2-sol-200k",
    "options": [{ "id": "reasoningEffort", "value": "high" }]
  },
  "providerInstances": {
    "claude-clawrouter": {
      "driver": "claudeAgent",
      "displayName": "Claude (ClawRouter)",
      "enabled": true,
      "environment": [
        { "name": "ANTHROPIC_BASE_URL", "value": $(json_str "$router_base"), "sensitive": false },
        { "name": "ANTHROPIC_AUTH_TOKEN", "value": $(json_str "$token"), "sensitive": true }
      ],
      "config": {
        "customModels": [
          "claude-haiku-5-5-100k",
          "claude-sonnet-5-5-200k",
          "claude-fable-5-2-200k"
        ]
      }
    },
    "claudeAgent": {
      "driver": "claudeAgent",
      "environment": [
        { "name": "ANTHROPIC_BASE_URL", "value": $(json_str "$router_base"), "sensitive": false },
        { "name": "ANTHROPIC_AUTH_TOKEN", "value": $(json_str "$token"), "sensitive": true }
      ]
    },
    "codex": {
      "driver": "codex",
      "displayName": "Codex",
      "enabled": true
    },
    "pi": {
      "driver": "pi",
      "displayName": "Pi (ClawRouter)",
      "enabled": true,
      "config": {
        "launchArgs": "--provider clawrouter --model gpt-6.2-astra-200k"
      }
    }
  }
}
SETTINGSEOF
      chmod 0600 "$root/t3/userdata/settings.json"
      start_t3
    fi
    ;;
  connect)
    cd -- "$(<"$root/checkout")"
    if [[ "$profile" == opencode ]]; then
      start_opencode
    elif [[ "$profile" == t3 ]]; then
      start_t3
    else
      if [[ "$profile" == rusty && ( ! -s "$HOME/.pi/agent/models.json" || ! -s "$HOME/.rusty-router" ) ]]; then
        echo 'Configure Rusty in the workspace shell, then reconnect.' >&2
        exit 1
      fi
      mux new-session -A -s agent -- bash "$0" terminal
    fi
    ;;
  pair)
    [[ "$profile" == t3 ]] || { echo "Pairing is only for T3 Code workspaces." >&2; exit 2; }
    start_t3
    export T3CODE_HOME="$root/t3"
    exec t3 pair --base-dir "$root/t3" --ttl 15m
    ;;
  terminal)
    if [[ "$profile" == rusty ]]; then
      RUSTY_ROUTER="$(<"$HOME/.rusty-router")"
      export RUSTY_ROUTER
      exec rusty --plain --no-worktree --session workspace
    fi
    exec "$binary"
    ;;
  serve)
    OPENCODE_PASSWORD="$(<"$root/password")"
    export OPENCODE_PASSWORD
    exec opencode serve --hostname 127.0.0.1 --port 4096 >"$root/opencode.log" 2>&1
    ;;
  serve-t3)
    set -a
    # shellcheck disable=SC1091
    source "$root/t3/userdata/service.env"
    set +a
    export T3CODE_HOME="$root/t3"
    cd -- "$(<"$root/checkout")"
    exec t3 serve --mode web --port 3773 --host 127.0.0.1 --no-browser --base-dir "$root/t3" "$(<"$root/checkout")" >"$root/t3.log" 2>&1
    ;;
  shell)
    cd -- "$(<"$root/checkout")"
    exec bash --noprofile --norc
    ;;
  *) exit 2 ;;
esac
