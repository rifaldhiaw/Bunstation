import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import type {
  App,
  AppWithEnvironments,
  ColorSlot,
  Environment,
  EnvironmentName,
  Release,
} from "@bunstation/shared";
import { terminateProcess } from "../lib/command-runner.ts";
import { streamLines } from "../lib/stream.ts";
import type { RuntimeLogTarget } from "../services/runtime-logs.ts";

export interface RunSpec {
  app: App;
  environment: Environment;
  release: Release;
  port: number;
  dataDir: string;
  envDir: string;
  bunPath: string;
  extraEnv?: Record<string, string>;
  slot?: ColorSlot;
  /** The app's bunfig.toml inside the release, when it has one. */
  bunfigPath: string | null;
  /** Build output the app may serve itself (outputDirectory or Nitro public). */
  publicDir: string | null;
  /** Process working directory: the app root (same layout as local dev). */
  workingDir: string;
  /** Release tree root that gets a writable data/ path to DATA_DIR. */
  appRoot: string;
}

/** Runs a release with the shared Bun runtime; `aot` releases use their program file. */
export function appCommand(spec: RunSpec): string[] {
  if (spec.release.artifactKind === "aot") {
    return [spec.bunPath, "--aot-program-file", spec.release.artifactPath];
  }
  // --smol trades some speed for a lower memory floor: prototypes on a small
  // VPS fit more processes than a normal JIT heap would allow.
  const command = [spec.bunPath, "--smol"];
  if (spec.bunfigPath !== null) {
    command.push(`--config=${spec.bunfigPath}`);
  }
  if (spec.release.startScript) {
    // --bun makes package scripts run with Bun even when a framework's start
    // command invokes node or a node-shebang bin.
    return [...command, "--bun", "run", "start"];
  }
  command.push(spec.release.artifactPath);
  return command;
}

/**
 * Copies files a release ships in its `data/` folder into DATA_DIR without
 * overwriting existing files; first-run seeds stay, user data wins.
 */
export function copyMissingData(seedDir: string, dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  cpSync(seedDir, dataDir, {
    recursive: true,
    force: false,
    errorOnExist: false,
  });
}

/**
 * Maps the release's `data/` path to the environment's DATA_DIR so an app
 * that writes `data/` beside its code keeps databases in the one writable
 * path (and inside snapshots); the release tree itself stays read-only.
 * Files a release ships in `data/` are seed-copied into DATA_DIR first.
 */
function linkReleaseData(spec: RunSpec): void {
  mkdirSync(spec.appRoot, { recursive: true });
  mkdirSync(spec.dataDir, { recursive: true });
  const link = join(spec.appRoot, "data");
  try {
    const stats = lstatSync(link);
    if (stats.isSymbolicLink()) {
      if (readlinkSync(link) === spec.dataDir) return;
      rmSync(link, { force: true });
    } else if (stats.isDirectory()) {
      copyMissingData(link, spec.dataDir);
      rmSync(link, { recursive: true, force: true });
    } else {
      return;
    }
  } catch {
    // data/ is missing from the release tree
  }
  try {
    symlinkSync(spec.dataDir, link, "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export interface SupervisorContext {
  log: (line: string) => void;
  output?: (line: string) => void;
  signal: AbortSignal;
}

export interface Supervisor {
  start(spec: RunSpec, context: SupervisorContext): Promise<void>;
  stop(
    app: Pick<App, "id" | "name">,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): Promise<void>;
  stopAll(): Promise<void>;
  cleanupApp(app: AppWithEnvironments): Promise<void>;
  followLogs?(
    target: RuntimeLogTarget,
    onLine: (line: string) => void,
  ): () => void;
  /** Runtime output from a failed start, when the supervisor can read it. */
  failureLogs?(
    app: Pick<App, "id" | "name">,
    environment: EnvironmentName,
    slot?: ColorSlot,
    lines?: number,
  ): string[];
  measureMemory?(app: Pick<App, "id" | "name">): number;
}

type ChildProcess = ReturnType<typeof Bun.spawn>;

export interface LocalSupervisorOptions {
  processMemory?: (pids: number[]) => number;
}

export class LocalSupervisor implements Supervisor {
  private readonly processes = new Map<
    string,
    { proc: ChildProcess; releaseId: string }
  >();
  private readonly processMemory: (pids: number[]) => number;

  constructor(options: LocalSupervisorOptions = {}) {
    this.processMemory = options.processMemory ?? readPidsMemory;
  }

  async start(spec: RunSpec, context: SupervisorContext): Promise<void> {
    await this.stop(spec.app, spec.environment.name, spec.slot);
    mkdirSync(spec.dataDir, { recursive: true });
    linkReleaseData(spec);

    const proc = Bun.spawn({
      cmd: appCommand(spec),
      cwd: spec.workingDir,
      env: buildAppEnv(spec),
      stdout: "pipe",
      stderr: "pipe",
    });

    const key = instanceKey(spec.app.id, spec.environment.name, spec.slot);
    this.processes.set(key, { proc, releaseId: spec.release.id });
    const slotLabel = spec.slot === undefined ? "" : ` ${spec.slot}`;
    context.log(
      `LOCAL SUPERVISOR: started ${spec.app.name}/${spec.environment.name}${slotLabel} release ${spec.release.id} on 127.0.0.1:${spec.port} (pid ${proc.pid})`,
    );

    const onOutput = (line: string): void => {
      context.log(line);
      context.output?.(line);
    };
    void streamLines(proc.stdout, onOutput).catch(() => {});
    void streamLines(proc.stderr, onOutput).catch(() => {});
    void proc.exited.then(
      (code) => {
        const current = this.processes.get(key);
        if (current?.proc === proc) {
          this.processes.delete(key);
          context.log(
            `LOCAL SUPERVISOR: ${spec.app.name}/${spec.environment.name}${slotLabel} exited with code ${code}`,
          );
        }
      },
      () => {
        const current = this.processes.get(key);
        if (current?.proc === proc) {
          this.processes.delete(key);
        }
      },
    );
  }

  async stop(
    app: Pick<App, "id" | "name">,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): Promise<void> {
    const key = instanceKey(app.id, environment, slot);
    const entry = this.processes.get(key);
    if (!entry) return;
    this.processes.delete(key);
    await terminateProcess(entry.proc);
  }

  async stopAll(): Promise<void> {
    const entries = [...this.processes.values()];
    this.processes.clear();
    await Promise.all(entries.map((entry) => terminateProcess(entry.proc)));
  }

  async cleanupApp(app: AppWithEnvironments): Promise<void> {
    for (const environment of app.environments) {
      await this.stop(app, environment.name);
      await this.stop(app, environment.name, "blue");
      await this.stop(app, environment.name, "green");
    }
  }

  measureMemory(app: Pick<App, "id" | "name">): number {
    const pids: number[] = [];
    for (const [key, entry] of this.processes) {
      if (key.startsWith(`${app.id}:`)) pids.push(entry.proc.pid);
    }
    if (pids.length === 0) return 0;
    return this.processMemory(pids);
  }
}

function readPidsMemory(pids: number[]): number {
  if (pids.length === 0) return 0;
  if (process.platform === "linux") {
    let total = 0;
    for (const pid of pids) {
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
        if (match?.[1] !== undefined) total += Number(match[1]) * 1024;
      } catch {
        // process exited while sampling
      }
    }
    return total;
  }
  try {
    const result = Bun.spawnSync(["ps", "-o", "rss=", "-p", pids.join(",")], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) return 0;
    let total = 0;
    for (const line of result.stdout.toString().split("\n")) {
      const kb = Number(line.trim());
      if (Number.isFinite(kb) && kb > 0) total += kb * 1024;
    }
    return total;
  } catch {
    return 0;
  }
}

export function instanceKey(
  appId: string,
  environment: EnvironmentName,
  slot?: ColorSlot,
): string {
  return slot === undefined
    ? `${appId}:${environment}`
    : `${appId}:${environment}:${slot}`;
}

export function buildAppEnv(spec: RunSpec): Record<string, string> {
  const env: Record<string, string> = {
    ...(spec.extraEnv ?? {}),
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: spec.dataDir,
    NODE_ENV: "production",
    APP_NAME: spec.app.name,
    APP_ENV: spec.environment.name,
    PORT: String(spec.port),
    HOST: "127.0.0.1",
    DATA_DIR: spec.dataDir,
    GIT_SHA: spec.release.gitSha,
    RELEASE_ID: spec.release.id,
  };
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  if (process.env.BUN_INSTALL_CACHE_DIR !== undefined) {
    env.BUN_INSTALL_CACHE_DIR = process.env.BUN_INSTALL_CACHE_DIR;
  }
  if (spec.publicDir !== null) {
    env.PUBLIC_DIR = spec.publicDir;
  }
  return env;
}
