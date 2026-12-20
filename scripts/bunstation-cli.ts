import type {
  AgentBackupInfo,
  AppWithEnvironments,
  Deployment,
  Environment,
  SnapshotDrillResult,
  SnapshotUploadResult,
} from "../packages/shared/src/index.ts";

type CliEnvironment = Pick<
  Environment,
  "name" | "port" | "releaseId" | "activeColor"
>;

type CliApp = Pick<AppWithEnvironments, "id" | "name" | "stagingBranch"> & {
  environments: CliEnvironment[];
};

type CliDeployment = Pick<Deployment, "id" | "status" | "error">;

export const MANAGEMENT_PORT = 7777;

export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 2,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export interface ArgvResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface TunnelHandle {
  exited: Promise<number>;
  stop(): void;
}

export interface CliIo {
  startTunnel(argv: string[]): TunnelHandle;
  checkTunnel(url: string): Promise<boolean>;
  openBrowser(url: string): void;
  run(argv: string[]): Promise<ArgvResult>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  error(line: string): void;
}

export interface ParsedArgs {
  command: string;
  positionals: string[];
  host: string | null;
  sshPort: number | null;
  localPort: number;
  noOpen: boolean;
  sha: string | null;
  ref: string | null;
  release: string | null;
  wait: boolean;
}

export const DEFAULT_REPO = "rifaldhiaw/Bunstation";

const USAGE = `Usage: bunstation <command> --host <user@vps> [options]

Commands:
  dashboard, open   Open the SSH tunnel and the dashboard in a browser
  tunnel            Open the SSH tunnel and print the dashboard URL
  status            Check the agent health over SSH
  apps              List apps and their environment ports over SSH
  deploy <app>      Queue a staging deploy from a commit (needs --sha)
  logs <id>         Print stored deploy log lines
  upgrade           Replace the agent on the VPS with a newer release
  backup            Back up the agent DB and app env files on the VPS
  backups           List the agent's own backups
  drill <app> <snapshot>   Check a snapshot with SQLite integrity_check
  upload <app> <snapshot>  Upload a snapshot to S3-compatible storage

Options:
  -H, --host <ssh>     SSH destination, e.g. root@203.0.113.10 (or BUNSTATION_HOST)
      --ssh-port <n>   SSH port (passed as ssh -p)
      --local-port <n> Local port for the dashboard tunnel (default 7777)
      --sha <40-hex>   Commit SHA to deploy
      --ref <ref>      Git ref for deploy (default refs/heads/<staging branch>)
      --release <tag>  Release tag for upgrade (default: latest release)
      --wait           Wait for a deploy to finish (live or failed)
      --no-open        Do not open a browser for dashboard
  -h, --help           Show this help

The CLI runs on your computer and talks to the agent over SSH (localhost:7777
on the VPS); nothing extra is exposed publicly.`;

export function parseCliArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: "",
    positionals: [],
    host: null,
    sshPort: null,
    localPort: MANAGEMENT_PORT,
    noOpen: false,
    sha: null,
    ref: null,
    release: null,
    wait: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") {
      parsed.command = "help";
      return parsed;
    }
    if (arg === "--no-open") {
      parsed.noOpen = true;
      continue;
    }
    if (arg === "--wait") {
      parsed.wait = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      let value: string | undefined;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else {
        value = argv[++index];
      }
      if (value === undefined) {
        throw new CliError(`${name} needs a value`);
      }
      if (name === "--host" || name === "-H") {
        parsed.host = value;
      } else if (name === "--ssh-port") {
        parsed.sshPort = parsePort(value, "--ssh-port");
      } else if (name === "--local-port") {
        parsed.localPort = parsePort(value, "--local-port");
      } else if (name === "--sha") {
        parsed.sha = value.trim().toLowerCase();
      } else if (name === "--ref") {
        parsed.ref = value;
      } else if (name === "--release") {
        parsed.release = value.trim();
      } else {
        throw new CliError(`Unknown option: ${name}`);
      }
      continue;
    }
    if (parsed.command === "") {
      if (arg === "open") parsed.command = "dashboard";
      else parsed.command = arg;
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

function parsePort(value: string, name: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new CliError(`${name} must be a port number`);
  }
  const port = Number(value.trim());
  if (port < 1 || port > 65535) {
    throw new CliError(`${name} must be between 1 and 65535`);
  }
  return port;
}

export function tunnelArgs(
  host: string,
  sshPort: number | null,
  localPort: number,
): string[] {
  return [
    "ssh",
    "-N",
    ...(sshPort === null ? [] : ["-p", String(sshPort)]),
    "-L",
    `${localPort}:127.0.0.1:${MANAGEMENT_PORT}`,
    host,
  ];
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function apiCommand(
  host: string,
  sshPort: number | null,
  method: string,
  path: string,
  body?: unknown,
): string[] {
  const remote: string[] = [
    "curl",
    "-fsS",
    "-X",
    method,
    "-H",
    "content-type: application/json",
  ];
  if (body !== undefined) {
    remote.push("-d", JSON.stringify(body));
  }
  remote.push(`http://127.0.0.1:${MANAGEMENT_PORT}/api/v1${path}`);
  return [
    "ssh",
    ...(sshPort === null ? [] : ["-p", String(sshPort)]),
    host,
    remote.map(shellQuote).join(" "),
  ];
}

export interface UpgradeOptions {
  repo?: string;
  release?: string | null;
}

export function upgradeScript(options: UpgradeOptions = {}): string {
  const repo = options.repo?.trim() || DEFAULT_REPO;
  const release = options.release?.trim() ?? "";
  const assetBase =
    release === ""
      ? `https://github.com/${repo}/releases/latest/download`
      : `https://github.com/${repo}/releases/download/${encodeURIComponent(release)}`;
  return `set -euo pipefail

say() { printf '[bunstation] %s\\n' "$*"; }
fail() { printf '[bunstation] %s\\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run the upgrade as root (use --host root@<vps>)."
[ "$(uname -s)" = "Linux" ] || fail "Bunstation runs on Linux with systemd."
[ -d /run/systemd/system ] || fail "systemd is required (/run/systemd/system was not found)."
for tool in systemctl curl sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required."
done

case "$(uname -m)" in
  x86_64 | amd64) ARCH="x64" ;;
  aarch64 | arm64) ARCH="arm64" ;;
  *) fail "Unsupported CPU architecture: $(uname -m). Use x86_64 or aarch64." ;;
esac

INSTALL_DIR="/opt/bunstation"
CONFIG_DIR="/etc/bunstation"
AOT="$INSTALL_DIR/bunstation.aot"
RELEASE=${shellQuote(release)}
ASSET_BASE=${shellQuote(assetBase)}
ASSET="bunstation-linux-$ARCH.aot"

[ -f "$AOT" ] || fail "No Bunstation agent at $AOT. Install it first with scripts/install.sh."
systemctl cat bunstation.service >/dev/null 2>&1 || fail "bunstation.service was not found. Install it first with scripts/install.sh."

PORT=""
TOKEN=""
if [ -f "$CONFIG_DIR/agent.env" ]; then
  PORT="$(grep '^BUNSTATION_PORT=' "$CONFIG_DIR/agent.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  TOKEN="$(grep '^BUNSTATION_GITHUB_TOKEN=' "$CONFIG_DIR/agent.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
fi
case "$PORT" in
  '' | *[!0-9]*) PORT=7777 ;;
esac

health_version() {
  curl -fsS "http://127.0.0.1:$PORT/api/v1/health" 2>/dev/null | sed -n 's/.*"version":"\\([^"]*\\)".*/\\1/p' | head -n 1 || true
}

download() {
  if [ -n "$TOKEN" ]; then
    curl -fsSL -H "authorization: Bearer $TOKEN" -o "$2" "$1"
  else
    curl -fsSL -o "$2" "$1"
  fi
}

BEFORE="$(health_version)"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [ -n "$RELEASE" ]; then
  say "downloading Bunstation $RELEASE for linux-$ARCH"
else
  say "downloading the latest Bunstation release for linux-$ARCH"
fi
if ! download "$ASSET_BASE/$ASSET" "$WORKDIR/$ASSET"; then
  fail "Could not download $ASSET_BASE/$ASSET. Publish a release tag first or pass --release <tag>."
fi
if download "$ASSET_BASE/SHA256SUMS" "$WORKDIR/SHA256SUMS" 2>/dev/null; then
  line="$(grep " $ASSET\\$" "$WORKDIR/SHA256SUMS" || true)"
  if [ -n "$line" ]; then
    (cd "$WORKDIR" && printf '%s\\n' "$line" | sha256sum -c - >/dev/null) || fail "SHA256 checksum mismatch for $ASSET."
    say "checksum verified"
  else
    say "warning: $ASSET is not listed in SHA256SUMS; skipping checksum"
  fi
else
  say "warning: no SHA256SUMS in the release; skipping checksum"
fi

install -m 0644 "$WORKDIR/$ASSET" "$AOT.new"
mv -f "$AOT.new" "$AOT"
say "restarting bunstation.service"
systemctl restart bunstation.service

ready=""
i=0
while [ "$i" -lt 30 ]; do
  if systemctl is-active --quiet bunstation.service && curl -fsS "http://127.0.0.1:$PORT/api/v1/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
  i=$((i + 1))
done
if [ "$ready" != "1" ]; then
  printf '[bunstation] bunstation.service did not come back. Recent log:\\n' >&2
  journalctl -u bunstation.service -n 20 --no-pager >&2 || true
  exit 1
fi

AFTER="$(health_version)"
if [ -n "$BEFORE" ] && [ -n "$AFTER" ] && [ "$BEFORE" != "$AFTER" ]; then
  say "upgraded Bunstation $BEFORE -> $AFTER"
elif [ -n "$AFTER" ]; then
  say "Bunstation $AFTER is running"
else
  say "Bunstation is running again"
fi
`;
}

export function upgradeCommand(
  host: string,
  sshPort: number | null,
  script: string,
): string[] {
  return [
    "ssh",
    ...(sshPort === null ? [] : ["-p", String(sshPort)]),
    host,
    script,
  ];
}

interface HealthPayload {
  ok?: boolean;
  name?: string;
  version?: string;
  error?: { code?: string; message?: string };
}

export async function main(
  argv: string[],
  io: CliIo = createIo(),
): Promise<number> {
  try {
    const args = parseCliArgs(argv);
    if (args.command === "help" || args.command === "") {
      io.log(USAGE);
      return 0;
    }
    const host = args.host ?? process.env.BUNSTATION_HOST ?? null;
    if (host === null || host.trim() === "") {
      throw new CliError("Pass --host <user@vps> or set BUNSTATION_HOST");
    }
    switch (args.command) {
      case "dashboard":
      case "tunnel":
        return await runTunnelCommand(args, host, io);
      case "status":
        return await runStatusCommand(args, host, io);
      case "apps":
        return await runAppsCommand(args, host, io);
      case "deploy":
        return await runDeployCommand(args, host, io);
      case "logs":
        return await runLogsCommand(args, host, io);
      case "upgrade":
        return await runUpgradeCommand(args, host, io);
      case "backup":
        return await runBackupCommand(args, host, io);
      case "backups":
        return await runBackupsCommand(args, host, io);
      case "drill":
        return await runSnapshotCommand(args, host, io, "drill");
      case "upload":
        return await runSnapshotCommand(args, host, io, "upload");
      default:
        throw new CliError(`Unknown command: ${args.command}\n\n${USAGE}`);
    }
  } catch (error) {
    if (error instanceof CliError) {
      io.error(error.message);
      return error.exitCode;
    }
    io.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function runTunnelCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const handle = io.startTunnel(tunnelArgs(host, args.sshPort, args.localPort));
  const url = `http://127.0.0.1:${args.localPort}/`;
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await io.checkTunnel(`${url}api/v1/health`)) {
      ready = true;
      break;
    }
    await io.sleep(250);
  }
  if (ready) {
    io.log(`Dashboard tunnel is open: ${url}`);
    if (!args.noOpen && args.command === "dashboard") {
      io.openBrowser(url);
    }
  } else {
    io.log(
      `SSH tunnel started; ${url} is not answering yet (it may need a moment).`,
    );
    if (!args.noOpen && args.command === "dashboard") {
      io.openBrowser(url);
    }
  }
  const code = await handle.exited;
  if (code !== 0) {
    io.error(`ssh exited with code ${code}`);
    if (code === 255 && args.sshPort === null) {
      io.error("If SSH on the server is not on port 22, pass --ssh-port <n>.");
    }
    return code;
  }
  return 0;
}

async function runStatusCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const body = await apiJson<HealthPayload>(io, args, host, "GET", "/health");
  if (body.ok !== true) {
    throw new CliError(`Agent on ${host} did not answer ok`, 1);
  }
  io.log(
    `${body.name ?? "bunstation"} ${body.version ?? "unknown"} is up on ${host} (management API 127.0.0.1:${MANAGEMENT_PORT})`,
  );
  return 0;
}

interface AppsPayload {
  apps?: CliApp[];
}

async function runAppsCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const body = await apiJson<AppsPayload>(io, args, host, "GET", "/apps");
  const apps = body.apps ?? [];
  if (apps.length === 0) {
    io.log("No apps yet.");
    return 0;
  }
  for (const app of apps) {
    const parts = app.environments.map((env) => {
      const release =
        env.releaseId === null ? "none" : env.releaseId.slice(0, 8);
      const color = env.name === "production" ? ` ${env.activeColor}` : "";
      return `${env.name}:${env.port}${color} release ${release}`;
    });
    io.log(`${app.name}  ${parts.join("  ")}`);
  }
  return 0;
}

async function runDeployCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const appName = args.positionals[0];
  if (appName === undefined) {
    throw new CliError(
      "deploy needs an app name: bunstation deploy <app> --sha <40-hex>",
    );
  }
  const sha = args.sha;
  if (sha === null || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new CliError("deploy needs --sha <40-hex commit SHA>");
  }
  const app = await findApp(io, args, host, appName);
  const ref = args.ref ?? `refs/heads/${app.stagingBranch}`;
  const { deployment } = await apiJson<{ deployment: CliDeployment }>(
    io,
    args,
    host,
    "POST",
    `/apps/${encodeURIComponent(app.id)}/environments/staging/deployments`,
    { appId: app.id, env: "staging", ref, sha },
  );
  io.log(
    `Queued deployment ${deployment.id} for ${app.name} (staging, ${ref} @ ${sha.slice(0, 7)})`,
  );
  if (!args.wait) return 0;

  let lastStatus: string | null = null;
  for (let attempt = 0; attempt < 600; attempt++) {
    const current = await apiJson<{ deployment: CliDeployment }>(
      io,
      args,
      host,
      "GET",
      `/deployments/${encodeURIComponent(deployment.id)}`,
    );
    const status = current.deployment.status;
    if (status !== lastStatus) {
      io.log(`Deployment ${deployment.id}: ${status}`);
      lastStatus = status;
    }
    if (status === "live") return 0;
    if (status === "failed" || status === "superseded") {
      if (current.deployment.error) {
        io.error(current.deployment.error);
      }
      return 1;
    }
    await io.sleep(1000);
  }
  throw new CliError(`Deployment ${deployment.id} did not finish in time`, 1);
}

async function findApp(
  io: CliIo,
  args: ParsedArgs,
  host: string,
  appName: string,
): Promise<CliApp> {
  const appsBody = await apiJson<AppsPayload>(io, args, host, "GET", "/apps");
  const app = (appsBody.apps ?? []).find((item) => item.name === appName);
  if (!app) {
    throw new CliError(`App '${appName}' was not found on ${host}`, 1);
  }
  return app;
}

async function runSnapshotCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
  action: "drill" | "upload",
): Promise<number> {
  const [appName, snapshotId] = args.positionals;
  if (appName === undefined || snapshotId === undefined) {
    throw new CliError(
      `${action} needs an app and snapshot id: bunstation ${action} <app> <snapshot-id>`,
    );
  }
  const app = await findApp(io, args, host, appName);
  const path = `/apps/${encodeURIComponent(app.id)}/snapshots/${encodeURIComponent(snapshotId)}/${action}`;
  if (action === "drill") {
    const { drill } = await apiJson<{ drill: SnapshotDrillResult }>(
      io,
      args,
      host,
      "POST",
      path,
    );
    io.log(
      `Drill passed for snapshot ${snapshotId.slice(0, 8)}: ${
        drill.files.length
      } SQLite file${drill.files.length === 1 ? "" : "s"} passed integrity_check.`,
    );
    return 0;
  }
  const { upload } = await apiJson<{ upload: SnapshotUploadResult }>(
    io,
    args,
    host,
    "POST",
    path,
  );
  io.log(
    `Uploaded snapshot ${snapshotId.slice(0, 8)} to ${upload.bucket} (${upload.keys.length} object${
      upload.keys.length === 1 ? "" : "s"
    }).`,
  );
  return 0;
}

async function runLogsCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const id = args.positionals[0];
  if (id === undefined) {
    throw new CliError("logs needs a deployment id: bunstation logs <id>");
  }
  const body = await apiJson<{ lines: string[] }>(
    io,
    args,
    host,
    "GET",
    `/deployments/${encodeURIComponent(id)}/logs`,
  );
  if (body.lines.length === 0) {
    io.log("(no stored log lines)");
    return 0;
  }
  for (const line of body.lines) io.log(line);
  return 0;
}

async function runUpgradeCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const release = args.release;
  if (release !== null && release.trim() === "") {
    throw new CliError("--release needs a release tag, for example v0.2.0");
  }
  const repo = process.env.BUNSTATION_REPO?.trim() || DEFAULT_REPO;
  const script = upgradeScript({ repo, release });
  const result = await io.run(upgradeCommand(host, args.sshPort, script));
  for (const line of result.stdout.split("\n")) {
    if (line.trim() !== "") io.log(line);
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    const hint =
      result.code === 255 && args.sshPort === null
        ? "\nIf SSH on the server is not on port 22, pass --ssh-port <n>."
        : "";
    throw new CliError(
      `Upgrade failed on ${host} over SSH: ${
        detail === "" ? `exit ${result.code}` : detail
      }${hint}`,
      1,
    );
  }
  return 0;
}

interface AgentBackupsPayload {
  backups?: AgentBackupInfo[];
}

async function runBackupCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const { backup } = await apiJson<{ backup: AgentBackupInfo }>(
    io,
    args,
    host,
    "POST",
    "/agent-backups",
  );
  io.log(
    `Agent backup ${backup.id} taken (${backup.envFiles.length} env file${
      backup.envFiles.length === 1 ? "" : "s"
    }, ${backup.totalBytes} bytes)`,
  );
  return 0;
}

async function runBackupsCommand(
  args: ParsedArgs,
  host: string,
  io: CliIo,
): Promise<number> {
  const body = await apiJson<AgentBackupsPayload>(
    io,
    args,
    host,
    "GET",
    "/agent-backups",
  );
  const backups = body.backups ?? [];
  if (backups.length === 0) {
    io.log("No agent backups yet.");
    return 0;
  }
  for (const backup of backups) {
    io.log(
      `${backup.id.slice(0, 8)}  ${backup.reason}  ${backup.createdAt}  ${backup.envFiles.length} env file${
        backup.envFiles.length === 1 ? "" : "s"
      }  ${backup.totalBytes} bytes`,
    );
  }
  return 0;
}

async function apiJson<T>(
  io: CliIo,
  args: ParsedArgs,
  host: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const result = await io.run(
    apiCommand(host, args.sshPort, method, path, body),
  );
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    const hint =
      result.code === 255 && args.sshPort === null
        ? "\nIf SSH on the server is not on port 22, pass --ssh-port <n>."
        : "";
    throw new CliError(
      `Agent request failed over SSH (${method} ${path}): ${
        detail === "" ? `exit ${result.code}` : detail
      }${hint}`,
      1,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new CliError(
      `Agent returned non-JSON for ${method} ${path}: ${result.stdout.slice(0, 200)}`,
      1,
    );
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "error" in parsed &&
    typeof (parsed as { error?: unknown }).error === "object" &&
    (parsed as { error?: unknown }).error !== null
  ) {
    const error = (parsed as { error: { code?: string; message?: string } })
      .error;
    throw new CliError(
      `${error.code ?? "ERROR"}: ${error.message ?? "request failed"}`,
      1,
    );
  }
  return parsed as T;
}

export function createIo(): CliIo {
  return {
    startTunnel(argv) {
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn({
          cmd: argv,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
      } catch {
        return {
          exited: Promise.resolve(127),
          stop: () => {},
        };
      }
      return {
        exited: proc.exited.then((code) => code ?? 1),
        stop: () => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // already gone
          }
        },
      };
    },
    async checkTunnel(url) {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(1000),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    openBrowser(url) {
      const cmd =
        process.platform === "darwin"
          ? ["open", url]
          : process.platform === "linux"
            ? ["xdg-open", url]
            : null;
      if (cmd === null) return;
      try {
        Bun.spawn({ cmd, stdout: "ignore", stderr: "ignore" });
      } catch {
        // no browser opener on this machine
      }
    },
    async run(argv) {
      try {
        const proc = Bun.spawn({
          cmd: argv,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { code: code ?? 1, stdout, stderr };
      } catch (error) {
        return {
          code: 127,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
    sleep(ms) {
      return Bun.sleep(ms);
    },
    log(line) {
      console.log(line);
    },
    error(line) {
      console.error(line);
    },
  };
}
