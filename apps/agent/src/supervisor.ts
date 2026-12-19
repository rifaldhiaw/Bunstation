import { mkdirSync } from "node:fs";
import type {
  App,
  AppWithEnvironments,
  ColorSlot,
  Environment,
  EnvironmentName,
  Release,
} from "@bunstation/shared";
import { streamLines } from "./stream.ts";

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
}

export interface SupervisorContext {
  log: (line: string) => void;
  signal: AbortSignal;
}

export interface Supervisor {
  start(spec: RunSpec, context: SupervisorContext): Promise<void>;
  stop(
    appId: string,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): Promise<void>;
  stopAll(): Promise<void>;
  cleanupApp(app: AppWithEnvironments): Promise<void>;
}

type ChildProcess = ReturnType<typeof Bun.spawn>;

export class LocalSupervisor implements Supervisor {
  private readonly processes = new Map<
    string,
    { proc: ChildProcess; releaseId: string }
  >();

  async start(spec: RunSpec, context: SupervisorContext): Promise<void> {
    await this.stop(spec.app.id, spec.environment.name, spec.slot);
    mkdirSync(spec.dataDir, { recursive: true });

    const proc = Bun.spawn({
      cmd: [spec.bunPath, "--aot-program-file", spec.release.artifactPath],
      cwd: spec.dataDir,
      env: buildAppEnv(spec),
      stdout: "pipe",
      stderr: "pipe",
    });

    const key = keyOf(spec.app.id, spec.environment.name, spec.slot);
    this.processes.set(key, { proc, releaseId: spec.release.id });
    const slotLabel = spec.slot === undefined ? "" : ` ${spec.slot}`;
    context.log(
      `LOCAL SUPERVISOR: started ${spec.app.name}/${spec.environment.name}${slotLabel} release ${spec.release.id} on 127.0.0.1:${spec.port} (pid ${proc.pid})`,
    );

    void streamLines(proc.stdout, context.log).catch(() => {});
    void streamLines(proc.stderr, context.log).catch(() => {});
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
    appId: string,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): Promise<void> {
    const key = keyOf(appId, environment, slot);
    const entry = this.processes.get(key);
    if (!entry) return;
    this.processes.delete(key);
    await terminate(entry.proc);
  }

  async stopAll(): Promise<void> {
    const entries = [...this.processes.values()];
    this.processes.clear();
    await Promise.all(entries.map((entry) => terminate(entry.proc)));
  }

  async cleanupApp(app: AppWithEnvironments): Promise<void> {
    for (const environment of app.environments) {
      await this.stop(app.id, environment.name);
      await this.stop(app.id, environment.name, "blue");
      await this.stop(app.id, environment.name, "green");
    }
  }
}

function keyOf(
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
  return env;
}

async function terminate(proc: ChildProcess): Promise<void> {
  try {
    proc.kill("SIGTERM");
  } catch {
    // already exited
  }
  const stopped = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(2000).then(() => false),
  ]);
  if (!stopped) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
    await proc.exited;
  }
}
