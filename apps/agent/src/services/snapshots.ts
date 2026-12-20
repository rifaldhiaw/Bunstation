import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  ENVIRONMENT_NAMES,
  isEnvironmentName,
  type EnvironmentName,
  type SnapshotDrillFile,
  type SnapshotDrillResult,
  type SnapshotFile,
  type SnapshotInfo,
  type SnapshotReason,
  type SnapshotUploadResult,
} from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import { HttpError, notFound } from "../lib/errors.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { appPaths, envDataDir } from "../lib/paths.ts";
import { StorageService, uploadResult } from "./storage.ts";

const DEFAULT_RETENTION = 5;
const SNAPSHOT_REASONS: readonly SnapshotReason[] = [
  "manual",
  "pre-production",
  "pre-staging",
  "pre-restore",
  "scheduled",
];

export interface SnapshotsServiceOptions {
  retention?: number;
  storage?: StorageService;
}

export interface CreateSnapshotOptions {
  reason?: SnapshotReason;
  environment?: EnvironmentName;
  /** Snapshot ids that must survive this call's pruning. */
  keep?: readonly string[];
}

interface SnapshotRow {
  id: string;
  app_id: string;
  environment: string;
  reason: string;
  release_id: string | null;
  files_json: string;
  total_bytes: number;
  created_at: string;
}

const SELECT_COLUMNS = `id, app_id, environment, reason, release_id,
  files_json, total_bytes, created_at`;

export class SnapshotsService {
  private readonly retention: number;
  private readonly storage: StorageService | null;

  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    private readonly dataDir: string,
    options: SnapshotsServiceOptions = {},
  ) {
    this.retention = options.retention ?? DEFAULT_RETENTION;
    this.storage = options.storage ?? null;
    if (!Number.isInteger(this.retention) || this.retention < 1) {
      throw new Error(
        `Snapshot retention must be a positive integer: ${this.retention}`,
      );
    }
  }

  create(appId: string, options: CreateSnapshotOptions = {}): SnapshotInfo {
    const app = this.apps.get(appId);
    const reason = options.reason ?? "manual";
    if (!SNAPSHOT_REASONS.includes(reason)) {
      throw new Error(`Unknown snapshot reason: ${String(reason)}`);
    }
    const environment = options.environment ?? "production";
    if (!isEnvironmentName(environment)) {
      throw new Error(`Unknown snapshot environment: ${String(environment)}`);
    }
    const releaseId =
      this.apps.findEnvironment(appId, environment)?.releaseId ?? null;
    const paths = appPaths(this.dataDir, app.name);
    const envDir = envDataDir(paths, environment);
    const id = newId();
    const createdAt = nowIso();
    const snapshotDir = join(paths.snapshotsDir, id);
    mkdirSync(snapshotDir, { recursive: true });

    const files: SnapshotFile[] = [];
    let totalBytes: number;
    try {
      for (const path of findDatabases(envDir)) {
        const source = join(envDir, ...path.split("/"));
        const target = join(snapshotDir, ...path.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        vacuumInto(source, target, path);
        files.push({ path, bytes: statSync(target).size });
      }
      totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
      writeFileSync(
        join(snapshotDir, "manifest.json"),
        `${JSON.stringify(
          {
            id,
            app: app.name,
            appId,
            environment,
            reason,
            releaseId,
            files,
            totalBytes,
            createdAt,
          },
          null,
          2,
        )}\n`,
      );
      this.db
        .query(
          `INSERT INTO snapshots
            (id, app_id, environment, reason, release_id, files_json, total_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          appId,
          environment,
          reason,
          releaseId,
          JSON.stringify(files),
          totalBytes,
          createdAt,
        );
    } catch (error) {
      rmSync(snapshotDir, { recursive: true, force: true });
      throw error;
    }

    this.prune(appId, environment, paths.snapshotsDir, options.keep ?? []);
    return {
      id,
      appId,
      environment,
      reason,
      releaseId,
      files,
      totalBytes,
      createdAt,
    };
  }

  list(appId: string): SnapshotInfo[] {
    this.apps.get(appId);
    const rows = this.db
      .query(
        `SELECT ${SELECT_COLUMNS} FROM snapshots
         WHERE app_id = ? ORDER BY rowid DESC`,
      )
      .all(appId) as SnapshotRow[];
    return rows.map(mapSnapshot);
  }

  get(appId: string, snapshotId: string): SnapshotInfo {
    const row = this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM snapshots WHERE id = ?`)
      .get(snapshotId) as SnapshotRow | null;
    if (!row || row.app_id !== appId) {
      throw notFound("Snapshot not found", "SNAPSHOT_NOT_FOUND");
    }
    return mapSnapshot(row);
  }

  drill(appId: string, snapshotId: string): SnapshotDrillResult {
    const app = this.apps.get(appId);
    const snapshot = this.get(app.id, snapshotId);
    const paths = appPaths(this.dataDir, app.name);
    const snapshotDir = join(paths.snapshotsDir, snapshot.id);
    const files: SnapshotDrillFile[] = [];
    for (const file of snapshot.files) {
      const path = safeRelativePath(file.path);
      const source = join(snapshotDir, ...path.split("/"));
      if (!existsSync(source) || !statSync(source).isFile()) {
        throw new HttpError(
          422,
          "SNAPSHOT_DRILL_FAILED",
          `Snapshot ${snapshot.id} is missing ${file.path}.`,
        );
      }
      let db: Database | null = null;
      try {
        db = new Database(source, { readonly: true });
        const integrity = db.query("PRAGMA integrity_check").get() as {
          integrity_check?: string;
        } | null;
        const result = integrity?.integrity_check ?? "";
        if (result !== "ok") {
          throw new Error(`integrity_check returned '${result}'`);
        }
        const tableRow = db
          .query(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .get() as { count: number };
        files.push({
          path,
          bytes: statSync(source).size,
          tables: tableRow.count,
        });
      } catch (error) {
        throw new HttpError(
          422,
          "SNAPSHOT_DRILL_FAILED",
          `Snapshot ${snapshot.id} file ${path} failed the drill: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        db?.close();
      }
    }
    return { snapshot, files };
  }

  async upload(
    appId: string,
    snapshotId: string,
  ): Promise<SnapshotUploadResult> {
    const app = this.apps.get(appId);
    const snapshot = this.get(app.id, snapshotId);
    const storage = this.storage;
    if (storage === null || !storage.configured()) {
      throw new HttpError(
        409,
        "STORAGE_NOT_CONFIGURED",
        "Set BUNSTATION_S3_BUCKET, BUNSTATION_S3_ACCESS_KEY_ID and BUNSTATION_S3_SECRET_ACCESS_KEY to upload snapshots.",
      );
    }
    const bucket = storage.bucket()!;
    const paths = appPaths(this.dataDir, app.name);
    const snapshotDir = join(paths.snapshotsDir, snapshot.id);
    const prefix = `apps/${app.name}/snapshots/${snapshot.id}`;
    const keys: string[] = [];
    try {
      const manifestPath = join(snapshotDir, "manifest.json");
      if (!existsSync(manifestPath)) {
        throw new Error(`Snapshot ${snapshot.id} has no manifest.json`);
      }
      const manifestKey = storage.keyFor(`${prefix}/manifest.json`);
      await storage.put(
        manifestKey,
        new Uint8Array(readFileSync(manifestPath)),
      );
      keys.push(manifestKey);
      for (const file of snapshot.files) {
        const path = safeRelativePath(file.path);
        const source = join(snapshotDir, ...path.split("/"));
        if (!existsSync(source) || !statSync(source).isFile()) {
          throw new Error(`Snapshot ${snapshot.id} is missing ${path}`);
        }
        const key = storage.keyFor(`${prefix}/${path}`);
        await storage.put(key, new Uint8Array(readFileSync(source)));
        keys.push(key);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        502,
        "SNAPSHOT_UPLOAD_FAILED",
        `Uploading snapshot ${snapshot.id} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return uploadResult(snapshot.id, bucket, keys);
  }

  restoreData(snapshot: SnapshotInfo): void {
    const app = this.apps.findById(snapshot.appId);
    if (!app) throw new Error(`App not found: ${snapshot.appId}`);
    const paths = appPaths(this.dataDir, app.name);
    const envDir = envDataDir(paths, snapshot.environment);
    const snapshotDir = join(paths.snapshotsDir, snapshot.id);

    const entries = snapshot.files.map((file) => {
      const path = safeRelativePath(file.path);
      const source = join(snapshotDir, ...path.split("/"));
      if (!existsSync(source) || !statSync(source).isFile()) {
        throw new Error(`Snapshot ${snapshot.id} is missing ${file.path}`);
      }
      const target = join(envDir, ...path.split("/"));
      return { path, source, target, temp: `${target}.restore.tmp` };
    });

    mkdirSync(envDir, { recursive: true });
    try {
      for (const entry of entries) {
        mkdirSync(dirname(entry.target), { recursive: true });
        copyFileSync(entry.source, entry.temp);
      }

      const keep = new Set(entries.map((entry) => entry.path));
      for (const path of findDatabases(envDir)) {
        if (keep.has(path)) continue;
        removeDatabase(join(envDir, ...path.split("/")));
      }

      for (const entry of entries) {
        renameSync(entry.temp, entry.target);
        removeSidecars(entry.target);
      }
    } finally {
      for (const entry of entries) {
        rmSync(entry.temp, { force: true });
      }
    }
  }

  cleanup(): { pruned: number; orphans: number } {
    let pruned = 0;
    let orphans = 0;
    for (const app of this.apps.list()) {
      const paths = appPaths(this.dataDir, app.name);
      const before = this.db
        .query("SELECT COUNT(*) AS count FROM snapshots WHERE app_id = ?")
        .get(app.id) as { count: number };
      for (const environment of ENVIRONMENT_NAMES) {
        this.prune(app.id, environment, paths.snapshotsDir, []);
      }
      const after = this.db
        .query("SELECT COUNT(*) AS count FROM snapshots WHERE app_id = ?")
        .get(app.id) as { count: number };
      pruned += before.count - after.count;

      if (
        existsSync(paths.snapshotsDir) &&
        statSync(paths.snapshotsDir).isDirectory()
      ) {
        const known = new Set(
          (
            this.db
              .query("SELECT id FROM snapshots WHERE app_id = ?")
              .all(app.id) as Array<{ id: string }>
          ).map((row) => row.id),
        );
        for (const entry of readdirSync(paths.snapshotsDir, {
          withFileTypes: true,
        })) {
          if (!entry.isDirectory()) continue;
          if (known.has(entry.name)) continue;
          rmSync(join(paths.snapshotsDir, entry.name), {
            recursive: true,
            force: true,
          });
          orphans += 1;
        }
      }
    }
    return { pruned, orphans };
  }

  private prune(
    appId: string,
    environment: EnvironmentName,
    snapshotsDir: string,
    keep: readonly string[],
  ): void {
    const protectedIds = new Set(keep);
    const rows = this.db
      .query(
        `SELECT id, reason FROM snapshots
         WHERE app_id = ? AND environment = ? ORDER BY rowid DESC`,
      )
      .all(appId, environment) as Array<{ id: string; reason: string }>;
    const latestPre = rows.find(
      (row) => row.reason === "pre-production" || row.reason === "pre-staging",
    );
    if (latestPre) protectedIds.add(latestPre.id);
    for (const [index, row] of rows.entries()) {
      if (index < this.retention || protectedIds.has(row.id)) continue;
      this.db.query("DELETE FROM snapshots WHERE id = ?").run(row.id);
      rmSync(join(snapshotsDir, row.id), { recursive: true, force: true });
    }
  }
}

function vacuumInto(source: string, target: string, label: string): void {
  let db: Database | null = null;
  try {
    db = new Database(source);
    db.run("PRAGMA busy_timeout = 5000");
    db.query("VACUUM INTO ?").run(target);
  } catch (error) {
    throw new Error(
      `Could not snapshot ${label}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  } finally {
    db?.close();
  }
}

function findDatabases(dataDir: string): string[] {
  if (!existsSync(dataDir) || !statSync(dataDir).isDirectory()) return [];
  const found: string[] = [];
  walk(dataDir, "", found);
  return found.sort();
}

function walk(dir: string, prefix: string, found: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walk(join(dir, entry.name), path, found);
    } else if (entry.isFile() && entry.name.endsWith(".db")) {
      found.push(path);
    }
  }
}

function removeDatabase(target: string): void {
  rmSync(target, { force: true });
  removeSidecars(target);
}

function removeSidecars(target: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    rmSync(`${target}${suffix}`, { force: true });
  }
}

function safeRelativePath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Invalid snapshot file path: ${path}`);
  }
  return normalized;
}

function mapSnapshot(row: SnapshotRow): SnapshotInfo {
  return {
    id: row.id,
    appId: row.app_id,
    environment: row.environment === "staging" ? "staging" : "production",
    reason: row.reason as SnapshotReason,
    releaseId: row.release_id,
    files: JSON.parse(row.files_json) as SnapshotFile[],
    totalBytes: row.total_bytes,
    createdAt: row.created_at,
  };
}
