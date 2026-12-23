import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UpgradeStart, UpdateStatus } from "@bunstation/shared";
import { asRecord } from "../lib/validation.ts";
import {
  badRequest,
  conflict,
  errorMessage,
  HttpError,
} from "../lib/errors.ts";
import { AGENT_VERSION } from "../lib/version.ts";

export const DEFAULT_UPDATE_REPO = "rifaldhiaw/Bunstation";
export const DEFAULT_INSTALL_DIR = "/opt/bunstation";
export const DEFAULT_CONFIG_FILE = "/etc/bunstation/agent.env";

const DEFAULT_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_BUSY_MS = 5 * 60 * 1000;
const RELEASE_RE = /^v?\d+\.\d+\.\d+$/;
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export type UpdateFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface UpdatesServiceOptions {
  supported?: boolean;
  repo?: string;
  dataDir?: string;
  token?: () => string | null;
  fetch?: UpdateFetch;
  now?: () => number;
  cacheMs?: number;
  busyMs?: number;
  systemdRun?: string;
  aotPath?: string;
  configPath?: string;
  spawn?: (args: string[]) => void;
  log?: (line: string) => void;
}

export function parseVersion(value: string): [number, number, number] | null {
  const match = VERSION_RE.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return 0;
  for (let index = 0; index < 3; index++) {
    const diff = a[index]! - b[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeRelease(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!RELEASE_RE.test(trimmed)) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function buildUpgradeScript(options: {
  repo: string;
  release: string;
  current: string;
  aotPath: string;
  configPath: string;
}): string {
  const assetBase =
    options.release === ""
      ? `https://github.com/${options.repo}/releases/latest/download`
      : `https://github.com/${options.repo}/releases/download/${options.release}`;
  return `set -euo pipefail

say() { printf '[bunstation-upgrade] %s\\n' "$*"; }
fail() { printf '[bunstation-upgrade] %s\\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run the upgrade as root."
for tool in systemctl curl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required."
done

case "$(uname -m)" in
  x86_64 | amd64) ARCH="x64" ;;
  aarch64 | arm64) ARCH="arm64" ;;
  *) fail "Unsupported CPU architecture: $(uname -m). Use x86_64 or aarch64." ;;
esac

AOT=${shellQuote(options.aotPath)}
PREV="\${AOT}.prev"
CONFIG_FILE=${shellQuote(options.configPath)}
RELEASE=${shellQuote(options.release)}
REPO=${shellQuote(options.repo)}
CURRENT=${shellQuote(options.current)}
ASSET_BASE=${shellQuote(assetBase)}
ASSET="bunstation-linux-$ARCH.aot"

[ -f "$AOT" ] || fail "No Bunstation agent at $AOT."
systemctl cat bunstation.service >/dev/null 2>&1 || fail "bunstation.service was not found."

PORT=""
TOKEN=""
if [ -f "$CONFIG_FILE" ]; then
  PORT="$(grep '^BUNSTATION_PORT=' "$CONFIG_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  TOKEN="$(grep '^BUNSTATION_GITHUB_TOKEN=' "$CONFIG_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
fi
case "$PORT" in
  '' | *[!0-9]*) PORT=7777 ;;
esac

EXPECTED=""
if [ -n "$RELEASE" ]; then
  EXPECTED="\${RELEASE#v}"
fi

health_version() {
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/v1/health" 2>/dev/null | sed -n 's/.*"version":"\\([^"]*\\)".*/\\1/p' | head -n 1 || true
}

download() {
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "authorization: Bearer $TOKEN" -o "$2" "$1"
  else
    curl -fsSL -o "$2" "$1"
  fi
}

wait_ready() {
  local i=0
  while [ "$i" -lt 30 ]; do
    if systemctl is-active --quiet bunstation.service && [ -n "$(health_version)" ]; then
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
  done
  return 1
}

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [ -n "$RELEASE" ]; then
  say "downloading Bunstation $RELEASE for linux-$ARCH"
else
  say "downloading the latest Bunstation release for linux-$ARCH"
fi
if ! download "$ASSET_BASE/$ASSET" "$WORKDIR/$ASSET"; then
  fail "Could not download $ASSET_BASE/$ASSET."
fi
if ! download "$ASSET_BASE/SHA256SUMS" "$WORKDIR/SHA256SUMS" 2>/dev/null; then
  fail "Could not download $ASSET_BASE/SHA256SUMS."
fi
line="$(grep " $ASSET\\$" "$WORKDIR/SHA256SUMS" || true)"
if [ -z "$line" ]; then
  fail "$ASSET is not listed in SHA256SUMS."
fi
(cd "$WORKDIR" && printf '%s\\n' "$line" | sha256sum -c - >/dev/null) || fail "SHA256 checksum mismatch for $ASSET."
say "checksum verified"

if ! cp -f "$AOT" "$PREV"; then
  fail "Could not back up $AOT to $PREV."
fi
if ! install -m 0644 "$WORKDIR/$ASSET" "$AOT.new"; then
  fail "Could not install $AOT.new."
fi
if ! mv -f "$AOT.new" "$AOT"; then
  fail "Could not replace $AOT."
fi
say "restarting bunstation.service"
if ! systemctl restart bunstation.service; then
  say "restart command failed; waiting for health"
fi

if wait_ready; then
  AFTER="$(health_version)"
  if [ -z "$EXPECTED" ] || [ "$AFTER" = "$EXPECTED" ]; then
    say "upgraded Bunstation $CURRENT -> $AFTER"
    exit 0
  fi
  say "new agent reports $AFTER, expected $EXPECTED; rolling back to $CURRENT"
fi

say "new agent did not come back healthy; rolling back to $CURRENT"
if ! cp -f "$PREV" "$AOT.rollback"; then
  fail "Could not copy $PREV for rollback."
fi
if ! mv -f "$AOT.rollback" "$AOT"; then
  fail "Could not restore $AOT from $PREV."
fi
systemctl restart bunstation.service || say "restart command failed; waiting for health"
if wait_ready; then
  say "rolled back to Bunstation $(health_version)"
else
  say "agent did not come back after rollback; recent log:"
  journalctl -u bunstation.service -n 20 --no-pager >&2 || true
fi
exit 1
`;
}

export class UpdatesService {
  private readonly supported: boolean;
  private readonly repo: string;
  private readonly dataDir: string;
  private readonly token: () => string | null;
  private readonly fetchFn: UpdateFetch;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly busyMs: number;
  private readonly systemdRun: string;
  private readonly aotPath: string;
  private readonly configPath: string;
  private readonly spawn: (args: string[]) => void;
  private readonly log: (line: string) => void;
  private cached: { at: number; status: UpdateStatus } | null = null;
  private pending: Promise<UpdateStatus> | null = null;
  private startedAt: number | null = null;
  private upgradeRelease: string | null = null;

  constructor(options: UpdatesServiceOptions = {}) {
    this.supported = options.supported ?? false;
    this.repo = options.repo?.trim() || DEFAULT_UPDATE_REPO;
    this.dataDir = options.dataDir ?? ".data";
    this.token = options.token ?? (() => null);
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
    this.busyMs = options.busyMs ?? DEFAULT_BUSY_MS;
    this.systemdRun = options.systemdRun ?? "systemd-run";
    this.aotPath =
      options.aotPath ?? join(DEFAULT_INSTALL_DIR, "bunstation.aot");
    this.configPath = options.configPath ?? DEFAULT_CONFIG_FILE;
    this.spawn = options.spawn ?? defaultSpawn;
    this.log = options.log ?? ((line) => console.log(line));
  }

  supportsUpgrade(): boolean {
    return this.supported;
  }

  async status(force = false): Promise<UpdateStatus> {
    const current = AGENT_VERSION;
    const at = this.now();
    if (!force && this.cached !== null && at - this.cached.at < this.cacheMs) {
      return this.withUpgradeState(this.cached.status);
    }
    if (this.pending !== null) {
      return this.withUpgradeState(await this.pending);
    }

    this.pending = this.fetchLatest(current)
      .catch((error) =>
        failed(
          current,
          `Could not check GitHub releases: ${errorMessage(error)}`,
        ),
      )
      .then((status) => {
        this.cached = { at: this.now(), status };
        this.pending = null;
        return status;
      });
    return this.withUpgradeState(await this.pending);
  }

  private isUpgrading(): boolean {
    if (this.startedAt === null) return false;
    if (this.now() - this.startedAt >= this.busyMs) {
      this.startedAt = null;
      return false;
    }
    return true;
  }

  private withUpgradeState(status: UpdateStatus): UpdateStatus {
    const upgrading = this.isUpgrading();
    return {
      ...status,
      upgrading,
      upgradeRelease: upgrading ? this.upgradeRelease : null,
    };
  }

  start(input: unknown): UpgradeStart {
    if (!this.supported) {
      throw new HttpError(
        400,
        "UPGRADE_UNSUPPORTED",
        "This agent is not running as the installed systemd service, so it cannot upgrade itself. Run `bunstation upgrade --host root@<vps>` from your machine.",
      );
    }
    const record = input === undefined || input === null ? {} : asRecord(input);
    const releaseRaw = record.release;
    let release: string | null = null;
    if (releaseRaw !== undefined && releaseRaw !== null) {
      if (typeof releaseRaw !== "string") {
        throw badRequest("release must be a version like v0.2.4");
      }
      if (releaseRaw.trim() !== "") {
        release = normalizeRelease(releaseRaw);
        if (release === null) {
          throw badRequest("release must be a version like v0.2.4");
        }
      }
    }

    const now = this.now();
    if (this.startedAt !== null && now - this.startedAt < this.busyMs) {
      throw conflict("An upgrade is already running", "UPGRADE_IN_PROGRESS");
    }

    const script = buildUpgradeScript({
      repo: this.repo,
      release: release ?? "",
      current: AGENT_VERSION,
      aotPath: this.aotPath,
      configPath: this.configPath,
    });
    const scriptPath = join(this.dataDir, "upgrade.sh");
    try {
      mkdirSync(dirname(scriptPath), { recursive: true });
      writeFileSync(scriptPath, script);
      chmodSync(scriptPath, 0o600);
    } catch (error) {
      throw new HttpError(
        500,
        "UPGRADE_FAILED",
        `Could not write the upgrade script: ${errorMessage(error)}`,
      );
    }
    try {
      this.spawn([
        this.systemdRun,
        "--no-block",
        "--collect",
        "--unit",
        "bunstation-upgrade",
        "/bin/bash",
        scriptPath,
      ]);
    } catch (error) {
      throw new HttpError(
        500,
        "UPGRADE_FAILED",
        `Could not start the upgrade: ${errorMessage(error)}`,
      );
    }
    this.startedAt = now;
    this.upgradeRelease = release;
    this.cached = null;
    this.log(
      `[upgrade] started ${release ?? "the latest release"} from ${AGENT_VERSION}`,
    );
    return { from: AGENT_VERSION, release };
  }

  private async fetchLatest(current: string): Promise<UpdateStatus> {
    const token = this.token();
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": `bunstation/${current}`,
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    let response: Response;
    try {
      response = await this.fetchFn(
        `https://api.github.com/repos/${this.repo}/releases/latest`,
        { headers, signal: AbortSignal.timeout(8000) },
      );
    } catch (error) {
      return failed(
        current,
        `Could not check GitHub releases: ${errorMessage(error)}`,
      );
    }
    if (!response.ok) {
      return failed(
        current,
        `GitHub returned ${response.status} for ${this.repo}'s latest release.`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return failed(current, "GitHub returned an invalid release response.");
    }
    const record = typeof body === "object" && body !== null ? body : {};
    const tag = (record as { tag_name?: unknown }).tag_name;
    if (typeof tag !== "string") {
      return failed(current, "GitHub's latest release has no tag name.");
    }
    const latest = normalizeRelease(tag);
    if (latest === null) {
      return failed(
        current,
        `GitHub's latest release tag is not a version: ${tag}`,
      );
    }
    const version = latest.slice(1);
    const releaseUrl =
      typeof (record as { html_url?: unknown }).html_url === "string"
        ? (record as { html_url: string }).html_url
        : `https://github.com/${this.repo}/releases/tag/${latest}`;
    return {
      current,
      latest: version,
      updateAvailable: compareVersions(version, current) > 0,
      releaseUrl,
      error: null,
      upgrading: false,
      upgradeRelease: null,
    };
  }
}

function failed(current: string, error: string): UpdateStatus {
  return {
    current,
    latest: null,
    updateAvailable: false,
    releaseUrl: null,
    error,
    upgrading: false,
    upgradeRelease: null,
  };
}

function defaultSpawn(args: string[]): void {
  const result = Bun.spawnSync(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    throw new Error(
      stderr !== "" ? stderr : `systemd-run exited with ${result.exitCode}`,
    );
  }
}
