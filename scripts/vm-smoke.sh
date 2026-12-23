#!/usr/bin/env bash
set -euo pipefail

# Runs inside the Ubuntu VM as root: install the locally built AOT as the
# systemd service and verify the real runtime paths and guards.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AOT="${BUNSTATION_AOT:-${ROOT}/dist/bunstation.aot}"
BUN_VERSION="${BUNSTATION_BUN_VERSION:-1.5.0}"
BUN_DIR="/opt/bun/versions/${BUN_VERSION}"
INSTALL_DIR="/opt/bunstation"
CONFIG_DIR="/etc/bunstation"
DATA_DIR="/var/lib/bunstation"
PORT="${BUNSTATION_PORT:-7777}"
DEPLOY_PORT="${BUNSTATION_DEPLOY_PORT:-7778}"
REPO="${BUNSTATION_REPO:-rifaldhiaw/Bunstation}"
EXPECTED="$(sed -n 's/^export const AGENT_VERSION = "\([^"]*\)";$/\1/p' "${ROOT}/apps/agent/src/lib/version.ts" | head -n 1)"

say() {
  printf '[vm-smoke] %s\n' "$*"
}

fail() {
  printf '[vm-smoke] %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run as root."
[ -f "${AOT}" ] || fail "Missing ${AOT}; run bun run build first."
[ -x "${BUN_DIR}/bun" ] || fail "Missing Bun at ${BUN_DIR}/bun."
[ -n "${EXPECTED}" ] || fail "Could not read AGENT_VERSION."
say "installing local build ${EXPECTED} from ${AOT}"

systemctl stop bunstation.service 2>/dev/null || true
install -d -m 0755 "${INSTALL_DIR}" "${CONFIG_DIR}" "${DATA_DIR}"
install -m 0644 "${AOT}" "${INSTALL_DIR}/bunstation.aot"
install -d -m 0755 "${DATA_DIR}"
cat > "${CONFIG_DIR}/agent.env" <<EOF
BUNSTATION_DATA_DIR=${DATA_DIR}
BUNSTATION_HOST=127.0.0.1
BUNSTATION_PORT=${PORT}
BUNSTATION_DEPLOY_PORT=${DEPLOY_PORT}
BUNSTATION_REPO=${REPO}
EOF
chmod 0600 "${CONFIG_DIR}/agent.env"
cat > /etc/systemd/system/bunstation.service <<EOF
[Unit]
Description=Bunstation agent and dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${BUN_DIR}/bun --aot-program-file ${INSTALL_DIR}/bunstation.aot
EnvironmentFile=${CONFIG_DIR}/agent.env
Restart=always
RestartSec=1
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable bunstation.service >/dev/null
systemctl restart bunstation.service

base="http://127.0.0.1:${PORT}"
ready=0
for _ in $(seq 1 60); do
  if systemctl is-active --quiet bunstation.service &&
    curl -fsS --max-time 2 "${base}/api/v1/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "${ready}" != "1" ]; then
  systemctl status bunstation.service --no-pager >&2 || true
  journalctl -u bunstation.service -n 30 --no-pager >&2 || true
  fail "bunstation.service did not come up."
fi

health="$(curl -fsS "${base}/api/v1/health")"
case "${health}" in
  *"\"version\":\"${EXPECTED}\""*) ;;
  *) fail "health did not report ${EXPECTED}: ${health}" ;;
esac
meta="$(curl -fsS "${base}/api/v1/meta")"
case "${meta}" in
  *'"upgradeSupported":true'*) ;;
  *) fail "meta says upgrade is not supported: ${meta}" ;;
esac
dashboard_status="$(curl -sS -o /dev/null -w '%{http_code}' "${base}/")"
[ "${dashboard_status}" = "200" ] ||
  fail "dashboard returned ${dashboard_status}"

evil_status="$(curl -sS -o /tmp/vm-smoke-evil.json -w '%{http_code}' \
  -X POST -H 'origin: https://evil.example' "${base}/api/v1/agent-backups")"
[ "${evil_status}" = "403" ] ||
  fail "cross-origin POST returned ${evil_status}: $(cat /tmp/vm-smoke-evil.json)"
grep -q 'CROSS_ORIGIN' /tmp/vm-smoke-evil.json ||
  fail "cross-origin POST was not CROSS_ORIGIN: $(cat /tmp/vm-smoke-evil.json)"
local_status="$(curl -sS -o /tmp/vm-smoke-local.json -w '%{http_code}' \
  -X POST -H "origin: ${base}" "${base}/api/v1/agent-backups")"
[ "${local_status}" = "201" ] ||
  fail "same-origin POST returned ${local_status}: $(cat /tmp/vm-smoke-local.json)"
rm -f /tmp/vm-smoke-evil.json /tmp/vm-smoke-local.json

say "ok: version=${EXPECTED}, dashboard served, CORS guard enforced"
say "logs: journalctl -u bunstation"
