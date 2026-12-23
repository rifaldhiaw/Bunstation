#!/usr/bin/env bash
set -euo pipefail

# Runs inside the Ubuntu VM as root: install a published release with the VPS
# installer, then upgrade it through the dashboard API and wait for the new
# version. Use scripts/vm.sh upgrade so the source tree is synced first.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FROM="${1:-v0.2.4}"
TO="${2:-v0.2.4}"
BUN_VERSION="${BUNSTATION_BUN_VERSION:-1.5.0}"
BUN_DIR="/opt/bun/versions/${BUN_VERSION}"
CONFIG_DIR="/etc/bunstation"
REPO="${BUNSTATION_REPO:-rifaldhiaw/Bunstation}"
PORT="${BUNSTATION_PORT:-7777}"

say() {
  printf '[vm-upgrade] %s\n' "$*"
}

fail() {
  printf '[vm-upgrade] %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run as root."
[ -x "${BUN_DIR}/bun" ] || fail "Missing Bun at ${BUN_DIR}/bun."
case "${FROM}" in v*) ;; *) FROM="v${FROM}" ;; esac
case "${TO}" in v*) ;; *) TO="v${TO}" ;; esac
FROM_VERSION="${FROM#v}"
TO_VERSION="${TO#v}"

ARCH="$(uname -m)"
case "${ARCH}" in
  x86_64 | amd64) ASSET_ARCH="x64" ;;
  aarch64 | arm64) ASSET_ARCH="arm64" ;;
  *) fail "Unsupported architecture: ${ARCH}" ;;
esac
asset_url="https://github.com/${REPO}/releases/download/${TO}/bunstation-linux-${ASSET_ARCH}.aot"
if ! curl -fsSI -L "${asset_url}" >/dev/null 2>&1; then
  fail "Release asset for ${TO} is not published yet: ${asset_url} (wait for the Release workflow)."
fi
from_url="https://github.com/${REPO}/releases/download/${FROM}/bunstation-linux-${ASSET_ARCH}.aot"
if ! curl -fsSI -L "${from_url}" >/dev/null 2>&1; then
  fail "Release asset for ${FROM} was not found: ${from_url}"
fi

say "installing ${FROM} with scripts/install.sh"
rm -f "${CONFIG_DIR}/agent.env"
cd "${ROOT}"
BUNSTATION_RELEASE="${FROM}" \
  BUNSTATION_BUN_VERSION="${BUN_VERSION}" \
  BUNSTATION_REPO="${REPO}" \
  BUNSTATION_PORT="${PORT}" \
  bash scripts/install.sh

base="http://127.0.0.1:${PORT}"
health_version() {
  curl -fsS --max-time 2 "${base}/api/v1/health" 2>/dev/null |
    sed -n 's/.*"version":"\([^"]*\)".*/\1/p' | head -n 1 || true
}
wait_version() {
  local expected="$1" i=0 current=""
  while [ "${i}" -lt 360 ]; do
    current="$(health_version)"
    if [ "${current}" = "${expected}" ]; then
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
  done
  say "expected version ${expected}, last health version was '${current}'"
  return 1
}

wait_version "${FROM_VERSION}" || fail "Installed agent never reported ${FROM_VERSION}."
if ! grep -q "^BUNSTATION_REPO=${REPO}$" "${CONFIG_DIR}/agent.env"; then
  fail "installer did not record BUNSTATION_REPO in ${CONFIG_DIR}/agent.env"
fi
meta="$(curl -fsS "${base}/api/v1/meta")"
case "${meta}" in
  *'"upgradeSupported":true'*) ;;
  *) fail "meta says upgrade is not supported: ${meta}" ;;
esac
before_invocation="$(systemctl show -p InvocationID --value bunstation.service)"
say "installed ${FROM_VERSION}; requesting upgrade to ${TO}"

status="$(curl -sS -o /tmp/vm-upgrade-request.json -w '%{http_code}' \
  -X POST -H 'content-type: application/json' \
  -d "{\"release\":\"${TO}\"}" "${base}/api/v1/system/upgrade")"
[ "${status}" = "202" ] ||
  fail "upgrade request returned ${status}: $(cat /tmp/vm-upgrade-request.json)"
rm -f /tmp/vm-upgrade-request.json

restarted=0
for _ in $(seq 1 360); do
  current_invocation="$(systemctl show -p InvocationID --value bunstation.service)"
  if [ "${current_invocation}" != "${before_invocation}" ] &&
    [ "$(health_version)" = "${TO_VERSION}" ]; then
    restarted=1
    break
  fi
  sleep 0.5
done
if [ "${restarted}" != "1" ]; then
  journalctl -u bunstation-upgrade -n 80 --no-pager >&2 || true
  journalctl -u bunstation.service -n 40 --no-pager >&2 || true
  fail "agent did not restart as ${TO_VERSION}."
fi

idle=0
for _ in $(seq 1 60); do
  check="$(curl -fsS --max-time 2 "${base}/api/v1/system/update" 2>/dev/null || true)"
  case "${check}" in
    *'"upgrading":false'*)
      idle=1
      break
      ;;
  esac
  sleep 0.5
done
[ "${idle}" = "1" ] || fail "update status never went idle: ${check}"
if ! journalctl -u bunstation-upgrade --no-pager -n 100 2>/dev/null |
  grep -q "upgraded Bunstation ${FROM_VERSION} -> ${TO_VERSION}"; then
  journalctl -u bunstation-upgrade -n 80 --no-pager >&2 || true
  fail "upgrade helper did not log the success line."
fi
say "ok: upgraded ${FROM_VERSION} -> ${TO_VERSION} through the dashboard API"
