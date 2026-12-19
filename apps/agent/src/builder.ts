import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runSystemCommand, type SystemCommand } from "./systemd.ts";

export interface Builder {
  prepareWorkspace(dir: string, log: (line: string) => void): void;
  prepareReleaseDir(dir: string, log: (line: string) => void): void;
  finishReleaseDir(dir: string, log: (line: string) => void): void;
  wrap(command: string[]): string[];
  env(): Record<string, string>;
  describe(): string;
}

export interface SystemdBuilderOptions {
  user?: string;
  homeDir: string;
  memoryMax?: string;
  cpuQuota?: string;
  systemdRunPath?: string;
  setprivPath?: string;
  run?: SystemCommand;
  log?: (line: string) => void;
}

export class SystemdBuilder implements Builder {
  private readonly user: string;
  private readonly homeDir: string;
  private readonly memoryMax: string;
  private readonly cpuQuota: string;
  private readonly systemdRunPath: string;
  private readonly setprivPath: string;
  private readonly run: SystemCommand;
  private readonly log: (line: string) => void;
  private prepared: { uid: string; gid: string } | null = null;

  constructor(options: SystemdBuilderOptions) {
    this.user = options.user ?? "builder";
    this.homeDir = options.homeDir;
    this.memoryMax = options.memoryMax ?? "512M";
    this.cpuQuota = options.cpuQuota ?? "50%";
    this.systemdRunPath = options.systemdRunPath ?? "systemd-run";
    this.setprivPath = options.setprivPath ?? "setpriv";
    this.run = options.run ?? runSystemCommand;
    this.log = options.log ?? ((line: string) => console.log(line));
  }

  describe(): string {
    return `user ${this.user}, scope MemoryMax=${this.memoryMax} CPUQuota=${this.cpuQuota}`;
  }

  prepareWorkspace(dir: string, log: (line: string) => void): void {
    this.ensure();
    this.chownRecursive(dir, `${this.user}:${this.user}`, "workspace");
    log(
      `BUILDER: ${dir} is owned by ${this.user}; commands run in a transient systemd scope (MemoryMax=${this.memoryMax}, CPUQuota=${this.cpuQuota})`,
    );
  }

  prepareReleaseDir(dir: string, log: (line: string) => void): void {
    this.ensure();
    this.chownRecursive(dir, `${this.user}:${this.user}`, "release dir");
    log(`BUILDER: ${dir} is writable by ${this.user} while compiling`);
  }

  finishReleaseDir(dir: string, log: (line: string) => void): void {
    this.ensure();
    this.chownRecursive(dir, "0:0", "release dir");
    log(`BUILDER: ${dir} is owned by root again, read-only to the app`);
  }

  wrap(command: string[]): string[] {
    const { uid, gid } = this.ensure();
    return [
      this.systemdRunPath,
      "--scope",
      "--quiet",
      "-p",
      `MemoryMax=${this.memoryMax}`,
      "-p",
      `CPUQuota=${this.cpuQuota}`,
      "--",
      this.setprivPath,
      `--reuid=${uid}`,
      `--regid=${gid}`,
      "--init-groups",
      "--no-new-privs",
      "--",
      ...command,
    ];
  }

  env(): Record<string, string> {
    this.ensure();
    return {
      HOME: this.homeDir,
      TMPDIR: join(this.homeDir, "tmp"),
      BUN_INSTALL_CACHE_DIR: join(this.homeDir, ".bun", "install", "cache"),
    };
  }

  private ensure(): { uid: string; gid: string } {
    if (this.prepared !== null) return this.prepared;
    let uid = this.readUid();
    if (uid === null) {
      mkdirSync(this.homeDir, { recursive: true });
      const created = this.run(
        [
          "useradd",
          "--system",
          "--user-group",
          "--no-create-home",
          "--home-dir",
          this.homeDir,
          "--shell",
          "/usr/sbin/nologin",
          this.user,
        ],
        { timeoutMs: 30000 },
      );
      if (created.code !== 0) {
        throw new Error(
          `create builder user ${this.user} failed: ${
            (created.stderr || created.stdout).trim() || `exit ${created.code}`
          }`,
        );
      }
      uid = this.readUid();
      if (uid === null) {
        throw new Error(`builder user ${this.user} was not created`);
      }
      this.log(`BUILDER: created system user ${this.user}`);
    }
    const gid =
      this.run(["id", "-g", this.user], { timeoutMs: 30000 }).stdout.trim() ||
      uid;
    mkdirSync(this.homeDir, { recursive: true });
    mkdirSync(join(this.homeDir, "tmp"), { recursive: true });
    mkdirSync(join(this.homeDir, ".bun", "install", "cache"), {
      recursive: true,
    });
    this.chownRecursive(this.homeDir, `${uid}:${gid}`, "builder home");
    this.prepared = { uid, gid };
    return this.prepared;
  }

  private readUid(): string | null {
    const result = this.run(["id", "-u", this.user], { timeoutMs: 30000 });
    if (result.code !== 0) return null;
    const uid = result.stdout.trim();
    return uid === "" ? null : uid;
  }

  private chownRecursive(dir: string, owner: string, label: string): void {
    const result = this.run(["chown", "-R", owner, dir], {
      timeoutMs: 30000,
    });
    if (result.code !== 0) {
      throw new Error(
        `chown -R ${owner} ${label} failed: ${
          (result.stderr || result.stdout).trim() || `exit ${result.code}`
        }`,
      );
    }
  }
}

export function builderHomeDefault(dataDir: string): string {
  return join(dataDir, "builder");
}
