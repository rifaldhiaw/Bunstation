#!/usr/bin/env bash
set -euo pipefail

# Bunstation installer for a Debian/Ubuntu (or other systemd) Linux VPS.
# Usage:
#   curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<vps> bash
# Optional environment:
#   BUNSTATION_RELEASE=v0.1.0   install a specific GitHub release (default: latest)
#   BUNSTATION_WEBHOOK_SECRET   written to /etc/bunstation/agent.env on first install
#   BUNSTATION_GITHUB_TOKEN     for private repos; also used to download the release
#   BUNSTATION_DATA_DIR         default /var/lib/bunstation

REPO="${BUNSTATION_REPO:-rifaldhiaw/Bunstation}"
RELEASE="${BUNSTATION_RELEASE:-}"
BUN_VERSION="${BUNSTATION_BUN_VERSION:-1.5.0}"
DATA_DIR="${BUNSTATION_DATA_DIR:-/var/lib/bunstation}"
CONFIG_DIR="/etc/bunstation"
INSTALL_DIR="/opt/bunstation"
BUN_DIR="/opt/bun/versions/${BUN_VERSION}"
CLOUDFLARED_BIN="${BUNSTATION_CLOUDFLARED:-/usr/local/bin/cloudflared}"
HOST="${BUNSTATION_HOST:-127.0.0.1}"
PORT="${BUNSTATION_PORT:-7777}"
DEPLOY_PORT="${BUNSTATION_DEPLOY_PORT:-7778}"

say() {
  printf '[bunstation] %s\n' "$*"
}

fail() {
  printf '[bunstation] %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "Run the installer as root (for example: ssh root@<vps> bash)."
[ "$(uname -s)" = "Linux" ] || fail "Bunstation runs on Linux with systemd."
[ -d /run/systemd/system ] || fail "systemd is required (/run/systemd/system was not found)."
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required."

case "$(uname -m)" in
  x86_64 | amd64)
    ARCH="x64"
    BUN_ARCH="x64"
    CLOUDFLARED_ARCH="amd64"
    ;;
  aarch64 | arm64)
    ARCH="arm64"
    BUN_ARCH="aarch64"
    CLOUDFLARED_ARCH="arm64"
    ;;
  *)
    fail "Unsupported CPU architecture: $(uname -m). Use x86_64 or aarch64."
    ;;
esac

say "architecture linux-${ARCH}, Bun ${BUN_VERSION}"

missing=()
command -v curl >/dev/null 2>&1 || missing+=(curl)
command -v unzip >/dev/null 2>&1 || missing+=(unzip)
if [ "${#missing[@]}" -gt 0 ]; then
  say "installing ${missing[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y
    apt-get install -y "${missing[@]}" ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y "${missing[@]}" ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache "${missing[@]}" ca-certificates
  else
    fail "Install curl and unzip first."
  fi
fi
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required."
command -v useradd >/dev/null 2>&1 || fail "useradd is required."

WORKDIR="$(mktemp -d)"
trap 'rm -rf "${WORKDIR}"' EXIT

download() {
  if [ -n "${BUNSTATION_GITHUB_TOKEN:-}" ]; then
    curl -fsSL -H "authorization: Bearer ${BUNSTATION_GITHUB_TOKEN}" -o "$2" "$1"
  else
    curl -fsSL -o "$2" "$1"
  fi
}

# Pinned Bun runtime, shared by the agent and every app.
if [ -x "${BUN_DIR}/bun" ] && [ "$("${BUN_DIR}/bun" --version 2>/dev/null || true)" = "${BUN_VERSION}" ]; then
  say "Bun ${BUN_VERSION} already at ${BUN_DIR}/bun"
else
  say "downloading Bun ${BUN_VERSION}"
  mkdir -p "${BUN_DIR}"
  BUN_URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip"
  download "${BUN_URL}" "${WORKDIR}/bun.zip"
  unzip -q "${WORKDIR}/bun.zip" -d "${WORKDIR}"
  install -m 0755 "${WORKDIR}/bun-linux-${BUN_ARCH}/bun" "${BUN_DIR}/bun.new"
  mv -f "${BUN_DIR}/bun.new" "${BUN_DIR}/bun"
  say "Bun $("${BUN_DIR}/bun" --version) installed at ${BUN_DIR}/bun"
fi

# cloudflared runs the tunnel; the agent creates/owns its unit on connect.
if [ -x "${CLOUDFLARED_BIN}" ]; then
  say "cloudflared already at ${CLOUDFLARED_BIN}"
else
  say "downloading cloudflared"
  mkdir -p "$(dirname "${CLOUDFLARED_BIN}")"
  CLOUDFLARED_URL="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CLOUDFLARED_ARCH}"
  download "${CLOUDFLARED_URL}" "${WORKDIR}/cloudflared"
  install -m 0755 "${WORKDIR}/cloudflared" "${CLOUDFLARED_BIN}.new"
  mv -f "${CLOUDFLARED_BIN}.new" "${CLOUDFLARED_BIN}"
  say "cloudflared installed at ${CLOUDFLARED_BIN}"
fi

# Agent + embedded dashboard (AOT program file).
say "installing Bunstation agent"
mkdir -p "${INSTALL_DIR}"
if [ -n "${RELEASE}" ]; then
  ASSET_BASE="https://github.com/${REPO}/releases/download/${RELEASE}"
else
  ASSET_BASE="https://github.com/${REPO}/releases/latest/download"
fi
ASSET="bunstation-linux-${ARCH}.aot"
if ! download "${ASSET_BASE}/${ASSET}" "${WORKDIR}/${ASSET}"; then
  fail "Could not download ${ASSET_BASE}/${ASSET}. Publish a release tag first (for example v0.1.0) or set BUNSTATION_RELEASE=v0.1.0."
fi
if download "${ASSET_BASE}/SHA256SUMS" "${WORKDIR}/SHA256SUMS" 2>/dev/null; then
  line="$(grep " ${ASSET}\$" "${WORKDIR}/SHA256SUMS" || true)"
  if [ -n "${line}" ]; then
    (cd "${WORKDIR}" && printf '%s\n' "${line}" | sha256sum -c - >/dev/null) || fail "SHA256 checksum mismatch for ${ASSET}."
    say "checksum verified"
  else
    say "warning: ${ASSET} is not listed in SHA256SUMS; skipping checksum"
  fi
else
  say "warning: no SHA256SUMS in the release; skipping checksum"
fi
install -m 0644 "${WORKDIR}/${ASSET}" "${INSTALL_DIR}/bunstation.aot.new"
mv -f "${INSTALL_DIR}/bunstation.aot.new" "${INSTALL_DIR}/bunstation.aot"

mkdir -p "${DATA_DIR}" "${CONFIG_DIR}"
chmod 0755 "${DATA_DIR}"

if [ ! -f "${CONFIG_DIR}/agent.env" ]; then
  say "writing ${CONFIG_DIR}/agent.env"
  umask 077
  {
    printf 'BUNSTATION_DATA_DIR=%s\n' "${DATA_DIR}"
    printf 'BUNSTATION_HOST=%s\n' "${HOST}"
    printf 'BUNSTATION_PORT=%s\n' "${PORT}"
    printf 'BUNSTATION_DEPLOY_PORT=%s\n' "${DEPLOY_PORT}"
    printf 'BUNSTATION_CLOUDFLARED=%s\n' "${CLOUDFLARED_BIN}"
    printf 'BUNSTATION_REPO=%s\n' "${REPO}"
    if [ -n "${BUNSTATION_WEBHOOK_SECRET:-}" ]; then
      printf 'BUNSTATION_WEBHOOK_SECRET=%s\n' "${BUNSTATION_WEBHOOK_SECRET}"
    fi
    if [ -n "${BUNSTATION_GITHUB_TOKEN:-}" ]; then
      printf 'BUNSTATION_GITHUB_TOKEN=%s\n' "${BUNSTATION_GITHUB_TOKEN}"
    fi
  } > "${CONFIG_DIR}/agent.env"
  chmod 0600 "${CONFIG_DIR}/agent.env"
  umask 022
else
  say "keeping existing ${CONFIG_DIR}/agent.env"
  if ! grep -q '^BUNSTATION_REPO=' "${CONFIG_DIR}/agent.env"; then
    printf 'BUNSTATION_REPO=%s\n' "${REPO}" >> "${CONFIG_DIR}/agent.env"
  fi
fi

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
chmod 0644 /etc/systemd/system/bunstation.service

say "starting bunstation.service"
systemctl daemon-reload
systemctl enable bunstation.service >/dev/null
systemctl restart bunstation.service
sleep 1
if ! systemctl is-active --quiet bunstation.service; then
  printf '[bunstation] bunstation.service did not stay running. Recent log:\n' >&2
  journalctl -u bunstation.service -n 20 --no-pager >&2 || true
  exit 1
fi

PORT_LINE="$(grep '^BUNSTATION_PORT=' "${CONFIG_DIR}/agent.env" | tail -n 1 | cut -d= -f2- || true)"
PORT_LINE="${PORT_LINE:-${PORT}}"
# SSH port this install was reached on, for the tunnel hint below.
SSH_PORT=""
if [ -n "${SSH_CONNECTION:-}" ]; then
  read -r _ _ _ SSH_PORT <<< "${SSH_CONNECTION}" || true
fi
case "${SSH_PORT}" in
  '' | *[!0-9]* | 22) SSH_PORT="" ;;
esac
say "Bunstation is running."
printf '\n'
printf '  service: %s\n' "systemctl status bunstation"
printf '  config:  %s\n' "${CONFIG_DIR}/agent.env"
printf '  data:    %s\n' "${DATA_DIR}"
printf '\n'
printf 'Open the dashboard from your machine:\n'
if [ -n "${SSH_PORT}" ]; then
  printf '  ssh -p %s -N -L %s:127.0.0.1:%s root@<vps>\n' "${SSH_PORT}" "${PORT_LINE}" "${PORT_LINE}"
else
  printf '  ssh -N -L %s:127.0.0.1:%s root@<vps>\n' "${PORT_LINE}" "${PORT_LINE}"
fi
printf '  open http://127.0.0.1:%s/\n' "${PORT_LINE}"
printf '\n'
printf 'Then connect your Cloudflare zone in the dashboard and add an app.\n'
printf 'Apps and the tunnel run as systemd units and survive an agent restart.\n'
if ! grep -q '^BUNSTATION_WEBHOOK_SECRET=' "${CONFIG_DIR}/agent.env"; then
  printf 'To enable GitHub push webhooks, add BUNSTATION_WEBHOOK_SECRET to %s and run systemctl restart bunstation.\n' "${CONFIG_DIR}/agent.env"
fi
