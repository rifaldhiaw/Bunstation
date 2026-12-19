import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { Deployment, RuntimeInfo } from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import type { DeployQueue } from "./deploy-queue.ts";
import { badRequest, HttpError, notFound } from "./errors.ts";
import type { ReleaseService } from "./releases.ts";
import { asRecord, getString } from "./validation.ts";

export interface RunCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  argv: string[],
  options?: { timeoutMs?: number },
) => RunCommandResult;

export interface RuntimesServiceOptions {
  versionsDir?: string;
  baseBunPath?: string;
  baseBunVersion?: string;
  platform?: string;
  arch?: string;
  unitDir?: string;
  fetch?: (input: string | URL) => Promise<Response>;
  run?: RunCommand;
  log?: (line: string) => void;
}

const DEFAULT_VERSIONS_DIR = "/opt/bun/versions";
const DEFAULT_UNIT_DIR = "/etc/systemd/system";
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const DEFAULT_VERSION_KEY = "default_bun_version";

export class RuntimesService {
  private readonly versionsDir: string;
  private readonly baseBunPath: string;
  private readonly baseBunVersion: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly unitDir: string;
  private readonly fetchFn: (input: string | URL) => Promise<Response>;
  private readonly run: RunCommand;
  private readonly log: (line: string) => void;

  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    private readonly releases: ReleaseService,
    options: RuntimesServiceOptions = {},
  ) {
    this.versionsDir = options.versionsDir ?? DEFAULT_VERSIONS_DIR;
    this.baseBunPath = options.baseBunPath ?? process.execPath;
    this.baseBunVersion = options.baseBunVersion ?? process.versions.bun;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.unitDir = options.unitDir ?? DEFAULT_UNIT_DIR;
    this.fetchFn = options.fetch ?? ((input) => fetch(input));
    this.run = options.run ?? defaultRun;
    this.log = options.log ?? ((line) => console.log(line));
  }

  list(): RuntimeInfo[] {
    const defaultVersion = this.defaultRuntime().version;
    const versions = new Set(this.installedVersions());
    versions.add(this.baseBunVersion);
    versions.add(defaultVersion);
    return [...versions]
      .sort(compareVersionsDesc)
      .map((version) => this.info(version, defaultVersion));
  }

  defaultRuntime(): { version: string; bunPath: string } {
    const stored = this.getSetting(DEFAULT_VERSION_KEY);
    if (stored !== null) {
      const bunPath = this.bunPathForVersion(stored);
      if (bunPath !== null) return { version: stored, bunPath };
    }
    return {
      version: this.baseBunVersion,
      bunPath: this.baseBunPath,
    };
  }

  bunPathForVersion(version: string): string | null {
    const installed = join(this.versionsDir, version, "bun");
    if (existsSync(installed)) return installed;
    if (version === this.baseBunVersion) return this.baseBunPath;
    return null;
  }

  requireInstalled(versionRaw: string): string {
    const version = this.normalizeVersion(versionRaw);
    if (this.bunPathForVersion(version) === null) {
      throw notFound(`Bun ${version} is not installed`, "RUNTIME_NOT_FOUND");
    }
    return version;
  }

  async install(input: unknown): Promise<RuntimeInfo> {
    const raw = getString(asRecord(input), "version", { required: true })!;
    const version = this.normalizeVersion(raw);
    if (existsSync(join(this.versionsDir, version, "bun"))) {
      this.setDefault(version);
      return this.info(version, this.defaultRuntime().version);
    }

    const asset = this.assetName();
    const baseUrl = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
    let zip: Uint8Array;
    try {
      const [zipResponse, sumsResponse] = await Promise.all([
        this.fetchFn(`${baseUrl}/${asset}`),
        this.fetchFn(`${baseUrl}/SHASUMS256.txt`),
      ]);
      if (!zipResponse.ok) {
        throw new Error(
          `download ${asset} returned HTTP ${zipResponse.status}`,
        );
      }
      if (!sumsResponse.ok) {
        throw new Error(
          `download SHASUMS256.txt returned HTTP ${sumsResponse.status}`,
        );
      }
      zip = new Uint8Array(await zipResponse.arrayBuffer());
      const sums = await sumsResponse.text();
      const expected = parseChecksum(sums, asset);
      if (expected === null) {
        throw new Error(`SHASUMS256.txt has no entry for ${asset}`);
      }
      const actual = createHash("sha256").update(zip).digest("hex");
      if (actual !== expected) {
        throw new Error(
          `checksum mismatch for ${asset}: expected ${expected}, got ${actual}`,
        );
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "RUNTIME_DOWNLOAD_FAILED",
        `Could not download Bun ${version}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    mkdirSync(this.versionsDir, { recursive: true });
    const tempDir = mkdtempSync(join(this.versionsDir, ".install-"));
    const targetDir = join(this.versionsDir, version);
    const targetBinary = join(targetDir, "bun");
    try {
      try {
        await new Bun.Archive(zip).extract(tempDir);
      } catch (error) {
        throw new HttpError(
          502,
          "RUNTIME_INSTALL_FAILED",
          `Could not unpack ${asset}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const assetDir = asset.replace(/\.zip$/, "");
      const binary = join(tempDir, assetDir, "bun");
      if (!existsSync(binary)) {
        throw new HttpError(
          502,
          "RUNTIME_INSTALL_FAILED",
          `${asset} did not contain ${assetDir}/bun`,
        );
      }
      chmodSync(binary, 0o755);
      const check = this.run([binary, "--version"]);
      const reported = check.stdout.trim();
      if (check.code !== 0 || reported !== version) {
        throw new HttpError(
          502,
          "RUNTIME_INSTALL_FAILED",
          `Downloaded Bun reported '${reported || check.stderr.trim()}', expected ${version}`,
        );
      }
      rmSync(targetDir, { recursive: true, force: true });
      mkdirSync(targetDir, { recursive: true });
      renameSync(binary, targetBinary);
      chmodSync(targetBinary, 0o755);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    this.setDefault(version);
    this.log(`RUNTIMES: installed Bun ${version} at ${targetBinary}`);
    return this.info(version, this.defaultRuntime().version);
  }

  remove(versionRaw: string): void {
    const version = this.normalizeVersion(versionRaw);
    if (version === this.baseBunVersion) {
      throw new HttpError(
        409,
        "RUNTIME_IN_USE",
        `Bun ${version} is the agent's own runtime.`,
      );
    }
    const dir = join(this.versionsDir, version);
    if (!existsSync(join(dir, "bun"))) {
      throw notFound(`Bun ${version} is not installed`, "RUNTIME_NOT_FOUND");
    }
    if (version === this.defaultRuntime().version) {
      throw new HttpError(
        409,
        "RUNTIME_IN_USE",
        `Bun ${version} is the build runtime. Install another version first.`,
      );
    }
    const count = this.releaseCount(version);
    if (count > 0) {
      throw new HttpError(
        409,
        "RUNTIME_IN_USE",
        `Bun ${version} is still used by ${count} release${
          count === 1 ? "" : "s"
        }.`,
      );
    }
    if (this.unitReferences(version)) {
      throw new HttpError(
        409,
        "RUNTIME_IN_USE",
        `A systemd unit still points at Bun ${version}.`,
      );
    }
    rmSync(dir, { recursive: true, force: true });
    this.log(`RUNTIMES: removed Bun ${version}`);
  }

  private info(version: string, defaultVersion: string): RuntimeInfo {
    const path = this.bunPathForVersion(version);
    const releaseCount = this.releaseCount(version);
    const base = version === this.baseBunVersion;
    const isDefault = version === defaultVersion;
    return {
      version,
      path: path ?? join(this.versionsDir, version, "bun"),
      base,
      default: isDefault,
      releaseCount,
      inUse:
        base || isDefault || releaseCount > 0 || this.unitReferences(version),
    };
  }

  private normalizeVersion(raw: string): string {
    const version = raw.trim();
    if (!VERSION_RE.test(version)) {
      throw badRequest("version must look like 1.6.0", "INVALID_BUN_VERSION");
    }
    return version;
  }

  private installedVersions(): string[] {
    if (
      !existsSync(this.versionsDir) ||
      !statSync(this.versionsDir).isDirectory()
    ) {
      return [];
    }
    const versions: string[] = [];
    for (const entry of readdirSync(this.versionsDir, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      if (!VERSION_RE.test(entry.name)) continue;
      if (!existsSync(join(this.versionsDir, entry.name, "bun"))) continue;
      versions.push(entry.name);
    }
    return versions;
  }

  private releaseCount(version: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS count FROM releases WHERE bun_version = ?")
      .get(version) as { count: number };
    return row.count;
  }

  private unitReferences(version: string): boolean {
    if (!existsSync(this.unitDir) || !statSync(this.unitDir).isDirectory()) {
      return false;
    }
    const needle = join(this.versionsDir, version, "bun");
    try {
      for (const entry of readdirSync(this.unitDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".service")) continue;
        if (!entry.name.startsWith("bunstation-")) continue;
        try {
          const content = readFileSync(join(this.unitDir, entry.name), "utf8");
          if (content.includes(needle)) return true;
        } catch {
          // ignore unreadable unit files
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  private assetName(): string {
    const os =
      this.platform === "darwin"
        ? "darwin"
        : this.platform === "linux"
          ? "linux"
          : null;
    const arch =
      this.arch === "x64"
        ? "x64"
        : this.arch === "arm64"
          ? os === "darwin"
            ? "aarch64"
            : "arm64"
          : null;
    if (os === null || arch === null) {
      throw new HttpError(
        400,
        "UNSUPPORTED_PLATFORM",
        `No Bun release asset for ${this.platform}/${this.arch}.`,
      );
    }
    return `bun-${os}-${arch}.zip`;
  }

  private getSetting(key: string): string | null {
    const row = this.db
      .query("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  private setDefault(version: string): void {
    this.db
      .query(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(DEFAULT_VERSION_KEY, version);
  }
}

export function rebuildAppsOnRuntime(
  runtimes: RuntimesService,
  apps: AppService,
  releases: ReleaseService,
  queue: DeployQueue,
  versionRaw: string,
): Deployment[] {
  const version = runtimes.requireInstalled(versionRaw);
  const defaultVersion = runtimes.defaultRuntime().version;
  if (version !== defaultVersion) {
    throw new HttpError(
      409,
      "RUNTIME_NOT_DEFAULT",
      `Bun ${version} is not the build runtime (Bun ${defaultVersion} is).`,
    );
  }
  const deployments: Deployment[] = [];
  for (const app of apps.list()) {
    const staging = app.environments.find((item) => item.name === "staging");
    if (!staging || staging.releaseId === null) continue;
    const release = releases.get(staging.releaseId);
    if (!release) continue;
    if (release.bunVersion === version) continue;
    deployments.push(
      queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: release.gitRef,
        sha: release.gitSha,
        trigger: "rebuild",
      }),
    );
  }
  return deployments;
}

function parseChecksum(sums: string, asset: string): string | null {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (!match) continue;
    if (match[2]!.trim() === asset) return match[1]!.toLowerCase();
  }
  return null;
}

function compareVersionsDesc(left: string, right: string): number {
  const a = left.split("-")[0]!.split(".").map(Number);
  const b = right.split("-")[0]!.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return right.localeCompare(left);
}

function defaultRun(
  argv: string[],
  options: { timeoutMs?: number } = {},
): RunCommandResult {
  try {
    const result = Bun.spawnSync({
      cmd: argv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: options.timeoutMs ?? 60000,
    });
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  } catch (error) {
    return {
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}
