import type { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentBackupEnvFile,
  AgentBackupInfo,
  AgentBackupReason,
} from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import { notFound } from "./errors.ts";
import { newId, nowIso } from "./ids.ts";

const BACKUP_REASONS: readonly AgentBackupReason[] = [
  "manual",
  "pre-restore",
  "scheduled",
];
const BACKUP_ID_RE = /^[A-Za-z0-9-]+$/;
const DEFAULT_RETENTION = 5;

export interface BackupsServiceOptions {
  retention?: number;
  log?: (line: string) => void;
}

export interface CreateAgentBackupOptions {
  reason?: AgentBackupReason;
  keep?: readonly string[];
}

export class BackupsService {
  private readonly retention: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    private readonly dataDir: string,
    options: BackupsServiceOptions = {},
  ) {
    this.retention = options.retention ?? DEFAULT_RETENTION;
    if (!Number.isInteger(this.retention) || this.retention < 1) {
      throw new Error(
        `Agent backup retention must be a positive integer: ${this.retention}`,
      );
    }
    this.log = options.log ?? ((line: string) => console.log(line));
  }

  get backupsDir(): string {
    return join(this.dataDir, "backups");
  }

  create(options: CreateAgentBackupOptions = {}): AgentBackupInfo {
    const reason = options.reason ?? "manual";
    if (!BACKUP_REASONS.includes(reason)) {
      throw new Error(`Unknown backup reason: ${String(reason)}`);
    }
    const id = newId();
    const createdAt = nowIso();
    const dir = join(this.backupsDir, id);
    mkdirSync(dir, { recursive: true });

    try {
      const dbPath = join(dir, "bunstation.db");
      this.db.query("VACUUM INTO ?").run(dbPath);
      const dbBytes = statSync(dbPath).size;
      const envFiles: AgentBackupEnvFile[] = [];
      for (const app of this.apps.list()) {
        const envDir = join(this.dataDir, "apps", app.name, "env");
        if (!existsSync(envDir) || !statSync(envDir).isDirectory()) continue;
        for (const entry of readdirSync(envDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".env")) continue;
          const source = join(envDir, entry.name);
          const target = join(dir, "env", "apps", app.name, "env", entry.name);
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(source, target);
          envFiles.push({
            app: app.name,
            file: entry.name,
            bytes: statSync(target).size,
          });
        }
      }
      envFiles.sort((left, right) =>
        `${left.app}/${left.file}`.localeCompare(`${right.app}/${right.file}`),
      );
      const totalBytes =
        dbBytes + envFiles.reduce((sum, file) => sum + file.bytes, 0);
      const info: AgentBackupInfo = {
        id,
        reason,
        createdAt,
        dbBytes,
        envFiles,
        totalBytes,
      };
      writeFileSync(
        join(dir, "manifest.json"),
        `${JSON.stringify(info, null, 2)}\n`,
      );
      this.prune(options.keep ?? []);
      this.log(
        `BACKUPS: agent backup ${id} taken (${envFiles.length} env file${
          envFiles.length === 1 ? "" : "s"
        }, ${totalBytes} bytes)`,
      );
      return info;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  list(): AgentBackupInfo[] {
    if (
      !existsSync(this.backupsDir) ||
      !statSync(this.backupsDir).isDirectory()
    ) {
      return [];
    }
    const backups: AgentBackupInfo[] = [];
    for (const entry of readdirSync(this.backupsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!BACKUP_ID_RE.test(entry.name)) continue;
      const manifestPath = join(this.backupsDir, entry.name, "manifest.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const parsed = JSON.parse(
          readFileSync(manifestPath, "utf8"),
        ) as unknown;
        if (!isBackupInfo(parsed)) continue;
        backups.push(parsed);
      } catch {
        // ignore unreadable manifests
      }
    }
    return backups.sort((left, right) => {
      const byTime = right.createdAt.localeCompare(left.createdAt);
      return byTime !== 0 ? byTime : right.id.localeCompare(left.id);
    });
  }

  get(backupId: string): AgentBackupInfo {
    if (!BACKUP_ID_RE.test(backupId)) {
      throw notFound("Agent backup not found", "AGENT_BACKUP_NOT_FOUND");
    }
    const manifestPath = join(this.backupsDir, backupId, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw notFound("Agent backup not found", "AGENT_BACKUP_NOT_FOUND");
    }
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (isBackupInfo(parsed)) return parsed;
    } catch {
      // fall through to not found
    }
    throw notFound("Agent backup not found", "AGENT_BACKUP_NOT_FOUND");
  }

  remove(backupId: string): void {
    const backup = this.get(backupId);
    rmSync(join(this.backupsDir, backup.id), { recursive: true, force: true });
  }

  private prune(keep: readonly string[]): void {
    const protectedIds = new Set(keep);
    const backups = this.list();
    for (const backup of backups) {
      if (protectedIds.has(backup.id)) continue;
      if (backups.indexOf(backup) < this.retention) continue;
      rmSync(join(this.backupsDir, backup.id), {
        recursive: true,
        force: true,
      });
    }
  }
}

function isBackupInfo(value: unknown): value is AgentBackupInfo {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.reason === "string" &&
    BACKUP_REASONS.includes(record.reason as AgentBackupReason) &&
    typeof record.createdAt === "string" &&
    typeof record.dbBytes === "number" &&
    Array.isArray(record.envFiles) &&
    typeof record.totalBytes === "number"
  );
}
