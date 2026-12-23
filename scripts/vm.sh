#!/usr/bin/env bash
set -euo pipefail

# Local integration harness: a real Ubuntu/systemd VM (Lima) for Bunstation.
# Unit tests stay offline; this runs the systemd service, installer and
# dashboard upgrade paths for real.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VM="${BUNSTATION_VM_NAME:-bunstation}"
BUN_VERSION="${BUNSTATION_BUN_VERSION:-1.5.0}"
BUN_DIR="/opt/bun/versions/${BUN_VERSION}"
REMOTE_DIR=""
REMOTE_BUN="${BUN_DIR}/bun"

usage() {
  cat <<'USAGE'
Usage: scripts/vm.sh <command> [args]

Commands:
  up                     Create/start the Ubuntu 24.04 Lima VM and provision it
  down                   Stop the VM
  delete                 Stop and delete the VM
  sync                   Copy the working tree into the VM (no node_modules/dist)
  test                   Sync, then run fmt/check/lint/test/build inside the VM
  smoke                  Sync, build, install the local AOT as a systemd service
                         and verify meta/health, dashboard and CORS checks
  upgrade [from] [to]    Sync, install a GitHub release (default v0.2.4), then
                         upgrade to <to> (default v0.2.4, a reinstall; pass a
                         newer tag after that release publishes) via the API
  shell                  Sync and open a shell in the VM's working tree
  logs [upgrade]         Show recent bunstation (or bunstation-upgrade) journal

Environment:
  BUNSTATION_VM_NAME     Lima instance name (default bunstation)
  BUNSTATION_BUN_VERSION Bun version in the VM (default 1.5.0)
  BUNSTATION_REPO        GitHub repo for releases (default rifaldhiaw/Bunstation)

The first `up` downloads Ubuntu and installs Bun inside the VM, so it needs
network. Later commands also need network for `bun install`, `bun run build`
and the optional upgrade/installer tests.
USAGE
}

lima_exists() {
  limactl list --format '{{.Name}}' 2>/dev/null | grep -qx "${VM}"
}

provision() {
  local need_tools need_bun
  need_tools="$(limactl shell "${VM}" -- bash -lc \
    'command -v curl unzip >/dev/null 2>&1 && echo ok || echo missing')"
  if [ "${need_tools}" != "ok" ]; then
    echo "[vm] installing curl, unzip and ca-certificates"
    limactl shell "${VM}" -- bash -lc \
      'set -euo pipefail; sudo -n apt-get update -qq; sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl unzip ca-certificates >/dev/null'
  fi
  need_bun="$(limactl shell "${VM}" -- bash -lc \
    "if [ -x '${REMOTE_BUN}' ]; then echo ok; else echo missing; fi")"
  if [ "${need_bun}" != "ok" ]; then
    echo "[vm] installing Bun ${BUN_VERSION}"
    limactl shell "${VM}" -- bash -lc "set -euo pipefail
case \"\$(uname -m)\" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=aarch64 ;;
  *) echo \"Unsupported architecture: \$(uname -m)\" >&2; exit 1 ;;
esac
tmp=\"\$(mktemp -d)\"
trap 'rm -rf \"\$tmp\"' EXIT
curl -fsSL \"https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-\${ARCH}.zip\" -o \"\$tmp/bun.zip\"
unzip -q \"\$tmp/bun.zip\" -d \"\$tmp\"
sudo install -d '${BUN_DIR}'
sudo install -m 0755 \"\$tmp/bun-linux-\${ARCH}/bun\" '${REMOTE_BUN}'
'"
  fi
}

ensure_vm() {
  if ! command -v limactl >/dev/null 2>&1; then
    printf 'limactl not found. Install Lima first: brew install lima\n' >&2
    exit 1
  fi
  if ! lima_exists; then
    echo "[vm] creating ${VM} (Ubuntu 24.04, systemd)"
    limactl start --name "${VM}" --tty=false --cpus 4 --memory 4 --disk 30 \
      template:ubuntu-24.04
  else
    local status
    status="$(limactl list --format '{{.Name}} {{.Status}}' 2>/dev/null |
      awk -v name="${VM}" '$1 == name { print $2 }')"
    if [ "${status}" != "Running" ]; then
      echo "[vm] starting ${VM}"
      limactl start --name "${VM}" --tty=false
    fi
  fi
  REMOTE_DIR="$(limactl shell "${VM}" -- bash -lc 'printf %s "$HOME/bunstation"')"
  provision
}

sync_src() {
  echo "[vm] syncing working tree to ${REMOTE_DIR}"
  COPYFILE_DISABLE=1 tar -C "${ROOT}" \
    --no-xattrs --no-mac-metadata \
    --exclude .git --exclude node_modules --exclude dist \
    --exclude '.data*' --exclude '.DS_Store' --exclude '.tools' \
    -czf - . |
    limactl shell "${VM}" -- bash -lc "set -euo pipefail
rm -rf '${REMOTE_DIR}'
mkdir -p '${REMOTE_DIR}'
tar -xzf - -C '${REMOTE_DIR}'
"
}

remote() {
  limactl shell "${VM}" -- bash -lc "set -euo pipefail
export PATH='${BUN_DIR}:\$PATH'
cd '${REMOTE_DIR}'
${1}
"
}

command="${1:-help}"
if [ "$#" -gt 0 ]; then shift; fi

case "${command}" in
  up)
    ensure_vm
    echo "[vm] ready: limactl shell ${VM}"
    ;;
  down)
    if lima_exists; then
      limactl stop "${VM}"
    fi
    ;;
  delete)
    if lima_exists; then
      limactl stop "${VM}" 2>/dev/null || true
      limactl delete --force "${VM}"
    fi
    ;;
  sync)
    ensure_vm
    sync_src
    ;;
  test)
    ensure_vm
    sync_src
    remote 'bun install --frozen-lockfile
bun fmt --check
bun check --no-script
bun lint
bun test
bun run build'
    ;;
  smoke)
    ensure_vm
    sync_src
    remote 'bun install --frozen-lockfile
bun run build'
    limactl shell "${VM}" -- bash -lc \
      "cd '${REMOTE_DIR}' && sudo -n bash scripts/vm-smoke.sh"
    ;;
  upgrade)
    ensure_vm
    sync_src
    from="${1:-v0.2.4}"
    to="${2:-v0.2.4}"
    limactl shell "${VM}" -- bash -lc \
      "cd '${REMOTE_DIR}' && sudo -n BUNSTATION_REPO='${BUNSTATION_REPO:-rifaldhiaw/Bunstation}' bash scripts/vm-upgrade.sh '${from}' '${to}'"
    ;;
  shell)
    ensure_vm
    sync_src
    limactl shell "${VM}" --workdir "${REMOTE_DIR}"
    ;;
  logs)
    ensure_vm
    unit="bunstation"
    if [ "${1:-}" = "upgrade" ]; then
      unit="bunstation-upgrade"
    fi
    limactl shell "${VM}" -- bash -lc \
      "sudo -n journalctl -u '${unit}' -n 100 --no-pager 2>/dev/null || journalctl -u '${unit}' -n 100 --no-pager"
    ;;
  help | -h | --help)
    usage
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
