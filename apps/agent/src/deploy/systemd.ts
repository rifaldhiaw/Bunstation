import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  App,
  AppWithEnvironments,
  ColorSlot,
  EnvironmentName,
} from "@bunstation/shared";
import type { Cloudflared } from "../integrations/cloudflared.ts";
import {
  runSystemCommand,
  type SystemCommand,
  type SystemCommandResult,
} from "../lib/command-runner.ts";
import { errorMessage } from "../lib/errors.ts";
import { streamLines } from "../lib/stream.ts";
import type { RuntimeLogTarget } from "../services/runtime-logs.ts";
import {
  appCommand,
  buildAppEnv,
  copyMissingData,
  type RunSpec,
  type Supervisor,
  type SupervisorContext,
} from "./supervisor.ts";

export type JournalFollower = (
  unitName: string,
  onLine: (line: string) => void,
) => () => void;

export interface SystemdSupervisorOptions {
  unitDir?: string;
  dataDir?: string;
  cgroupRoot?: string;
  run?: SystemCommand;
  followJournal?: JournalFollower;
}

export class SystemdSupervisor implements Supervisor {
  private readonly unitDir: string;
  private readonly dataDir: string;
  private readonly cgroupRoot: string;
  private readonly run: SystemCommand;
  private readonly followJournal: JournalFollower;

  constructor(options: SystemdSupervisorOptions = {}) {
    this.unitDir = options.unitDir ?? "/etc/systemd/system";
    this.dataDir = options.dataDir ?? "/var/lib/bunstation";
    this.cgroupRoot = options.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
    this.run = options.run ?? runSystemCommand;
    this.followJournal = options.followJournal ?? followJournalctl;
  }

  async start(spec: RunSpec, context: SupervisorContext): Promise<void> {
    const log = context.log;
    const user = appUserName(spec.app.name);
    const unitName = appUnitName(
      spec.app.name,
      spec.environment.name,
      spec.slot,
    );
    const unitPath = join(this.unitDir, unitName);
    const envFile = join(
      spec.envDir,
      appEnvFileName(spec.environment.name, spec.slot),
    );

    mkdirSync(spec.dataDir, { recursive: true });
    mkdirSync(spec.envDir, { recursive: true });
    mkdirSync(this.unitDir, { recursive: true });
    const dataMount = prepareDataMount(spec);

    ensureSystemUser(this.run, user, spec.dataDir, { label: `user ${user}` });
    runOrThrow(
      this.run,
      ["chown", "-R", `${user}:${user}`, spec.dataDir],
      `chown ${spec.dataDir}`,
    );

    writeFileAtomic(envFile, formatEnvFile(buildAppEnv(spec)), 0o600);
    writeFileAtomic(
      unitPath,
      buildAppUnit(spec, user, envFile, dataMount),
      0o644,
    );

    runOrThrow(
      this.run,
      ["systemctl", "daemon-reload"],
      "systemctl daemon-reload",
    );
    runOrThrow(
      this.run,
      ["systemctl", "enable", unitName],
      `systemctl enable ${unitName}`,
    );
    runOrThrow(
      this.run,
      ["systemctl", "restart", unitName],
      `systemctl restart ${unitName}`,
    );
    const slotLabel = spec.slot === undefined ? "" : ` (${spec.slot})`;
    log(
      `SYSTEMD SUPERVISOR: started ${spec.app.name}/${spec.environment.name}${slotLabel} release ${spec.release.id} on 127.0.0.1:${spec.port} as ${unitName}`,
    );
  }

  async stop(
    app: Pick<App, "id" | "name">,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): Promise<void> {
    const unitName = appUnitName(app.name, environment, slot);
    this.run(["systemctl", "disable", "--now", unitName], { timeoutMs: 30000 });
  }

  async stopAll(): Promise<void> {
    // systemd owns the app units; leave them running when the agent restarts.
  }

  measureMemory(app: Pick<App, "id" | "name">): number {
    return cgroupAppMemory(this.cgroupRoot, app.name);
  }

  async cleanupApp(app: AppWithEnvironments): Promise<void> {
    let changed = false;
    const slots: Array<ColorSlot | undefined> = [undefined, "blue", "green"];
    for (const environment of app.environments) {
      for (const slot of slots) {
        const unitName = appUnitName(app.name, environment.name, slot);
        this.run(["systemctl", "disable", "--now", unitName], {
          timeoutMs: 30000,
        });
        const unitPath = join(this.unitDir, unitName);
        const envFile = join(
          this.dataDir,
          "apps",
          app.name,
          "env",
          appEnvFileName(environment.name, slot),
        );
        if (existsSync(unitPath)) {
          rmSync(unitPath, { force: true });
          changed = true;
        }
        if (existsSync(envFile)) {
          rmSync(envFile, { force: true });
          changed = true;
        }
      }
    }
    if (changed) {
      this.run(["systemctl", "daemon-reload"], { timeoutMs: 30000 });
    }
  }

  followLogs(
    target: RuntimeLogTarget,
    onLine: (line: string) => void,
  ): () => void {
    const unitName = appUnitName(
      target.appName,
      target.environment,
      target.slot,
    );
    return this.followJournal(unitName, onLine);
  }

  failureLogs(
    app: Pick<App, "id" | "name">,
    environment: EnvironmentName,
    slot?: ColorSlot,
    lines = 60,
  ): string[] {
    const unitName = appUnitName(app.name, environment, slot);
    const result = this.run(
      [
        "journalctl",
        "-q",
        "-u",
        unitName,
        "-n",
        String(lines),
        "-o",
        "cat",
        "--no-pager",
      ],
      { timeoutMs: 5000 },
    );
    if (result.code !== 0) return [];
    return result.stdout
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== "" && line !== "-- No entries --");
  }
}

export interface SystemdCloudflaredOptions {
  path?: string;
  unitDir?: string;
  envFile?: string;
  unitName?: string;
  log?: (line: string) => void;
  run?: SystemCommand;
}

export class SystemdCloudflared implements Cloudflared {
  private readonly path: string;
  private readonly unitDir: string;
  private readonly envFile: string;
  private readonly unitName: string;
  private readonly log: (line: string) => void;
  private readonly run: SystemCommand;
  private lastError: string | null = null;

  constructor(options: SystemdCloudflaredOptions = {}) {
    this.path = options.path ?? "/usr/local/bin/cloudflared";
    this.unitDir = options.unitDir ?? "/etc/systemd/system";
    this.envFile = options.envFile ?? "/etc/bunstation/cloudflared.env";
    this.unitName = options.unitName ?? "bunstation-cloudflared.service";
    this.log = options.log ?? (() => {});
    this.run = options.run ?? runSystemCommand;
  }

  get running(): boolean {
    return this.isActive();
  }

  get error(): string | null {
    return this.lastError;
  }

  start(token: string): void {
    try {
      const envContent = `TUNNEL_TOKEN=${quoteEnvValue(token)}\n`;
      const unitPath = join(this.unitDir, this.unitName);
      const unitContent = buildTunnelUnit(this.path, this.envFile);
      mkdirSync(dirname(this.envFile), { recursive: true });
      mkdirSync(this.unitDir, { recursive: true });

      const envChanged =
        !existsSync(this.envFile) ||
        readFileSync(this.envFile, "utf8") !== envContent;
      const unitChanged =
        !existsSync(unitPath) || readFileSync(unitPath, "utf8") !== unitContent;

      if (envChanged) writeFileAtomic(this.envFile, envContent, 0o600);
      if (unitChanged) writeFileAtomic(unitPath, unitContent, 0o644);
      if (unitChanged) {
        runOrThrow(
          this.run,
          ["systemctl", "daemon-reload"],
          "systemctl daemon-reload",
        );
      }
      if (envChanged || unitChanged || !this.isActive()) {
        runOrThrow(
          this.run,
          ["systemctl", "enable", this.unitName],
          `systemctl enable ${this.unitName}`,
        );
        runOrThrow(
          this.run,
          ["systemctl", "restart", this.unitName],
          `systemctl restart ${this.unitName}`,
        );
      }
      this.lastError = null;
    } catch (error) {
      this.lastError = errorMessage(error);
      this.log(`[cloudflared] failed to start: ${this.lastError}`);
    }
  }

  async stop(): Promise<void> {
    const unitPath = join(this.unitDir, this.unitName);
    this.run(["systemctl", "disable", "--now", this.unitName], {
      timeoutMs: 30000,
    });
    rmSync(this.envFile, { force: true });
    rmSync(unitPath, { force: true });
    this.run(["systemctl", "daemon-reload"], { timeoutMs: 30000 });
    this.lastError = null;
  }

  async shutdown(): Promise<void> {
    // Keep the tunnel unit running while the agent restarts.
  }

  private isActive(): boolean {
    return (
      this.run(["systemctl", "is-active", "--quiet", this.unitName], {
        timeoutMs: 15000,
      }).code === 0
    );
  }
}

export function appUserName(appName: string): string {
  const name = `app-${appName}`;
  if (name.length <= 32) return name;
  const hash = createHash("sha256").update(appName).digest("hex").slice(0, 8);
  return `app-${appName.slice(0, 19)}-${hash}`;
}

export const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup/system.slice";

export function appUnitName(
  appName: string,
  environment: EnvironmentName,
  slot?: ColorSlot,
): string {
  const suffix = slot === undefined ? "" : `-${slot}`;
  return `bunstation-app-${appName}-${environment}${suffix}.service`;
}

/** Sums the cgroup v2 memory.current of an app's running units. */
export function cgroupAppMemory(cgroupRoot: string, appName: string): number {
  let total = 0;
  for (const unit of [
    appUnitName(appName, "staging"),
    appUnitName(appName, "production", "blue"),
    appUnitName(appName, "production", "green"),
  ]) {
    try {
      const value = Number(
        readFileSync(join(cgroupRoot, unit, "memory.current"), "utf8").trim(),
      );
      if (Number.isFinite(value) && value > 0) total += value;
    } catch {
      // unit not running, or cgroup v1
    }
  }
  return total;
}

export function journalCommand(unitName: string): string[] {
  return [
    "journalctl",
    "-q",
    "-u",
    unitName,
    "-n",
    "200",
    "-f",
    "-o",
    "cat",
    "--no-pager",
  ];
}

export function followJournalctl(
  unitName: string,
  onLine: (line: string) => void,
): () => void {
  const proc = Bun.spawn({
    cmd: journalCommand(unitName),
    stdout: "pipe",
    stderr: "ignore",
  });
  let exited = false;
  void proc.exited.then(
    () => {
      exited = true;
    },
    () => {
      exited = true;
    },
  );
  void streamLines(proc.stdout, onLine).catch(() => {});
  return () => {
    if (exited) return;
    try {
      proc.kill();
    } catch {
      // already gone
    }
  };
}

export function appEnvFileName(
  environment: EnvironmentName,
  slot?: ColorSlot,
): string {
  const suffix = slot === undefined ? "" : `-${slot}`;
  return `${environment}${suffix}.env`;
}

function prepareDataMount(spec: RunSpec): string | null {
  const target = join(spec.appRoot, "data");
  mkdirSync(spec.appRoot, { recursive: true });
  try {
    const stats = lstatSync(target);
    if (stats.isSymbolicLink()) {
      rmSync(target, { force: true });
    } else if (stats.isDirectory()) {
      copyMissingData(target, spec.dataDir);
    } else {
      return null;
    }
  } catch {
    // data/ is missing from the release tree
  }
  mkdirSync(target, { recursive: true });
  return target;
}

function buildAppUnit(
  spec: RunSpec,
  user: string,
  envFile: string,
  dataMount: string | null,
): string {
  const bindPaths =
    dataMount === null
      ? ""
      : `BindPaths=${quoteExecArg(spec.dataDir)}:${quoteExecArg(dataMount)}\n`;
  return `[Unit]
Description=Bunstation ${spec.app.name} (${spec.environment.name})
After=network.target

[Service]
User=${user}
Group=${user}
WorkingDirectory=${quoteExecArg(spec.workingDir)}
EnvironmentFile=${quoteExecArg(envFile)}
ExecStart=${appCommand(spec).map(quoteExecArg).join(" ")}
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ReadWritePaths=${quoteExecArg(spec.dataDir)}
${bindPaths}MemoryMax=256M
CPUQuota=50%
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
`;
}

function buildTunnelUnit(path: string, envFile: string): string {
  return `[Unit]
Description=Bunstation Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${quoteExecArg(envFile)}
ExecStart=${quoteExecArg(path)} tunnel --no-autoupdate run --token \${TUNNEL_TOKEN}
Restart=always
RestartSec=1
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}

function formatEnvFile(env: Record<string, string>): string {
  return `${Object.entries(env)
    .map(([key, value]) => `${key}=${quoteEnvValue(value)}`)
    .join("\n")}\n`;
}

function quoteEnvValue(value: string): string {
  if (/[\s"'\\]/.test(value)) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

function quoteExecArg(value: string): string {
  if (/[\s"']/.test(value)) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return value;
}

export function ensureSystemUser(
  run: SystemCommand,
  user: string,
  homeDir: string,
  options: { label: string; requireUid?: boolean },
): { created: boolean; uid: string | null } {
  const existing = run(["id", "-u", user]);
  if (existing.code === 0) {
    const uid = existing.stdout.trim();
    return { created: false, uid: uid === "" ? null : uid };
  }
  const created = run([
    "useradd",
    "--system",
    "--user-group",
    "--no-create-home",
    "--home-dir",
    homeDir,
    "--shell",
    "/usr/sbin/nologin",
    user,
  ]);
  if (created.code !== 0) {
    const detail = (created.stderr || created.stdout).trim();
    throw new Error(
      `create ${options.label} failed${
        detail === "" ? ` with exit code ${created.code}` : `: ${detail}`
      }`,
    );
  }
  let uid: string | null = null;
  if (options.requireUid) {
    const read = run(["id", "-u", user]);
    const trimmed = read.stdout.trim();
    uid = read.code === 0 && trimmed !== "" ? trimmed : null;
  }
  return { created: true, uid };
}

function writeFileAtomic(path: string, content: string, mode: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, { mode });
    chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function runOrThrow(
  run: SystemCommand,
  argv: string[],
  label: string,
): SystemCommandResult {
  const result = run(argv, { timeoutMs: 30000 });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(
      `${label} failed${detail === "" ? ` with exit code ${result.code}` : `: ${detail}`}`,
    );
  }
  return result;
}
