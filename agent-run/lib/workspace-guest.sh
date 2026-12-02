#!/usr/bin/env bash
# shellcheck disable=SC2154
set -euo pipefail
umask 077

root="$(dirname "$0")"
# shellcheck disable=SC1091
source "$root/settings"

unpack() {
  local target="$1" digest="$2" archive="$root/$1.tgz"
  printf '%s  %s\n' "$digest" "$archive" | sha256sum -c --status
  mkdir "$root/$target"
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
export PI_CODING_AGENT_DIR="$HOME/.pi/$profile" RUSTY_HERDR_REPORT=0

if [[ "$profile" == rusty ]]; then
  launcher="$root/launcher/rusty-release/rusty-core-v$version"
  export PATH="$launcher/scripts:$PATH"
fi

mux() { tmux -f /dev/null -L "crabhelm-$socket" "$@"; }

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
    fi
    ;;
  connect)
    cd -- "$(<"$root/checkout")"
    if [[ "$profile" == opencode ]]; then
      start_opencode
    else
      if [[ "$profile" == rusty && ( ! -s "$HOME/.pi/agent/models.json" || ! -s "$HOME/.rusty-router" ) ]]; then
        echo 'Configure Rusty in the workspace shell, then reconnect.' >&2
        exit 1
      fi
      mux new-session -A -s agent -- bash "$0" terminal
    fi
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
  shell)
    cd -- "$(<"$root/checkout")"
    exec bash --noprofile --norc
    ;;
  *) exit 2 ;;
esac
