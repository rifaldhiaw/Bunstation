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
  wait: boolean;
}

const USAGE = `Usage: bunstation <command> --host <user@vps> [options]

Commands:
  dashboard, open   Open the SSH tunnel and the dashboard in a browser
  tunnel            Open the SSH tunnel and print the dashboard URL
  status            Check the agent health over SSH
  apps              List apps and their environment ports over SSH
  deploy <app>      Queue a staging deploy from a commit (needs --sha)
  logs <id>         Print stored deploy log lines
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
