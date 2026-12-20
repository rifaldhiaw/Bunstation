import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { EnvironmentName } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { appPaths, envDataDir } from "../src/lib/paths.ts";
import { SnapshotsService } from "../src/services/snapshots.ts";
import { StorageService, type StorageClient } from "../src/services/storage.ts";
import { expectHttpError } from "./helpers.ts";

function createDatabase(path: string, rows: string[]): Database {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE notes (text TEXT NOT NULL)");
  const insert = db.query("INSERT INTO notes (text) VALUES (?)");
  for (const row of rows) insert.run(row);
  return db;
}

function readNotes(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db.query("SELECT text FROM notes ORDER BY rowid ASC").all() as Array<{
        text: string;
      }>
    ).map((row) => row.text);
  } finally {
    db.close();
  }
}

describe("SnapshotsService", () => {
  let db: Database;
  let apps: AppService;
  let snapshots: SnapshotsService;
  let dataDir: string;
  let appId: string;

  function envDir(environment: EnvironmentName): string {
    return envDataDir(appPaths(dataDir, "api"), environment);
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(process.cwd(), ".data-test-"));
    db = openDatabase(":memory:");
    apps = new AppService(db, { portStart: 25000, portEnd: 25099 });
    snapshots = new SnapshotsService(db, apps, dataDir);
    appId = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    }).id;
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("snapshots every SQLite database in the environment", () => {
    const paths = appPaths(dataDir, "api");
    const productionDir = envDir("production");
    mkdirSync(join(productionDir, "nested"), { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["first"]).close();
    createDatabase(join(productionDir, "nested", "extra.db"), [
      "nested",
    ]).close();
    writeFileSync(join(productionDir, "upload.txt"), "not a database");

    const snapshot = snapshots.create(appId, { reason: "manual" });
    expect(snapshot).toMatchObject({
      appId,
      environment: "production",
      reason: "manual",
      releaseId: null,
    });
    expect(snapshot.files.map((file) => file.path)).toEqual([
      "app.db",
      "nested/extra.db",
    ]);
    expect(snapshot.totalBytes).toBe(
      snapshot.files.reduce((sum, file) => sum + file.bytes, 0),
    );
    const snapshotDir = join(paths.snapshotsDir, snapshot.id);
    expect(readNotes(join(snapshotDir, "app.db"))).toEqual(["first"]);
    expect(readNotes(join(snapshotDir, "nested", "extra.db"))).toEqual([
      "nested",
    ]);
    expect(
      JSON.parse(readFileSync(join(snapshotDir, "manifest.json"), "utf8"))
        .environment,
    ).toBe("production");
    expect(snapshots.list(appId)).toEqual([snapshot]);
  });

  test("restores only the snapshot's environment and removes newer databases", () => {
    const productionDir = envDir("production");
    const stagingDir = envDir("staging");
    mkdirSync(productionDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    const productionDb = createDatabase(join(productionDir, "app.db"), [
      "production kept",
    ]);
    const stagingDb = createDatabase(join(stagingDir, "app.db"), [
      "staging kept",
    ]);
    const snapshot = snapshots.create(appId, {
      environment: "staging",
      reason: "manual",
    });
    expect(snapshot.environment).toBe("staging");
    productionDb.run("INSERT INTO notes (text) VALUES ('production dropped')");
    stagingDb.run("INSERT INTO notes (text) VALUES ('staging dropped')");
    productionDb.close();
    stagingDb.close();
    createDatabase(join(stagingDir, "extra.db"), ["extra"]).close();

    snapshots.restoreData(snapshot);
    expect(readNotes(join(productionDir, "app.db"))).toEqual([
      "production kept",
      "production dropped",
    ]);
    expect(readNotes(join(stagingDir, "app.db"))).toEqual(["staging kept"]);
    expect(existsSync(join(stagingDir, "extra.db"))).toBe(false);
    expect(existsSync(join(stagingDir, "extra.db-wal"))).toBe(false);
  });

  test("migrates old snapshots tables and keeps their rows", () => {
    const dbPath = join(dataDir, "control.db");
    const first = openDatabase(dbPath);
    const legacyApp = new AppService(first, {
      portStart: 25000,
      portEnd: 25099,
    }).create({ name: "api", repoUrl: "https://github.com/acme/api" });
    first.transaction(() => {
      first.run("DROP TABLE snapshots");
      first.run(`CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        reason TEXT NOT NULL CHECK (reason IN ('manual', 'pre-production', 'pre-restore', 'scheduled')),
        release_id TEXT REFERENCES releases(id) ON DELETE SET NULL,
        files_json TEXT NOT NULL,
        total_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`);
      first
        .query(
          `INSERT INTO snapshots
            (id, app_id, reason, release_id, files_json, total_bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("legacy", legacyApp.id, "manual", null, "[]", 0, "2026-01-01Z");
    })();
    first.close();

    const second = openDatabase(dbPath);
    try {
      const migratedApps = new AppService(second, {
        portStart: 25000,
        portEnd: 25099,
      });
      const migrated = new SnapshotsService(second, migratedApps, dataDir);
      const legacy = migrated.get(legacyApp.id, "legacy");
      expect(legacy).toMatchObject({ id: "legacy", environment: "production" });
      const table = second
        .query(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'snapshots'",
        )
        .get() as { sql: string };
      expect(table.sql).toContain("'pre-staging'");
    } finally {
      second.close();
    }
  });

  test("rejects files that are not SQLite databases and leaves no snapshot behind", () => {
    const paths = appPaths(dataDir, "api");
    const productionDir = envDir("production");
    mkdirSync(productionDir, { recursive: true });
    writeFileSync(join(productionDir, "broken.db"), "this is not a database");
    createDatabase(join(productionDir, "ok.db"), ["ok"]).close();
    expect(() => snapshots.create(appId)).toThrow(
      /Could not snapshot broken\.db/,
    );
    expect(snapshots.list(appId)).toEqual([]);
    expect(existsSync(paths.snapshotsDir)).toBe(true);
    expect(readdirSync(paths.snapshotsDir)).toEqual([]);
    rmSync(join(productionDir, "broken.db"));
    expect(snapshots.create(appId).files.map((file) => file.path)).toEqual([
      "ok.db",
    ]);
  });

  test("keeps the newest snapshots per environment and prunes older ones", () => {
    const limited = new SnapshotsService(db, apps, dataDir, { retention: 2 });
    const productionDir = envDir("production");
    const stagingDir = envDir("staging");
    mkdirSync(productionDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["one"]).close();
    createDatabase(join(stagingDir, "app.db"), ["staging"]).close();
    const first = limited.create(appId);
    const second = limited.create(appId);
    const third = limited.create(appId);
    const stagingSnapshot = limited.create(appId, { environment: "staging" });
    expect(
      limited
        .list(appId)
        .filter((snapshot) => snapshot.environment === "production")
        .map((snapshot) => snapshot.id),
    ).toEqual([third.id, second.id]);
    expect(limited.list(appId)).toContainEqual(stagingSnapshot);
    const paths = appPaths(dataDir, "api");
    expect(existsSync(join(paths.snapshotsDir, first.id))).toBe(false);
    const protectedSnapshot = limited.create(appId, { keep: [second.id] });
    expect(limited.list(appId).map((snapshot) => snapshot.id)).toContain(
      second.id,
    );
    expect(limited.list(appId).map((snapshot) => snapshot.id)).toContain(
      protectedSnapshot.id,
    );
  });

  test("keeps the newest pre-production snapshot when pruning", () => {
    const limited = new SnapshotsService(db, apps, dataDir, { retention: 1 });
    const productionDir = envDir("production");
    const stagingDir = envDir("staging");
    mkdirSync(productionDir, { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["one"]).close();
    createDatabase(join(stagingDir, "app.db"), ["staging"]).close();
    const preProduction = limited.create(appId, { reason: "pre-production" });
    const second = limited.create(appId, { reason: "manual" });
    const third = limited.create(appId, { reason: "manual" });
    const stagingSnapshot = limited.create(appId, { environment: "staging" });
    const listed = limited.list(appId).map((snapshot) => snapshot.id);
    expect(listed).toEqual(
      expect.arrayContaining([preProduction.id, third.id, stagingSnapshot.id]),
    );
    expect(listed).not.toContain(second.id);
  });

  test("drills snapshots with integrity_check and reports corrupt files", () => {
    const paths = appPaths(dataDir, "api");
    const productionDir = envDir("production");
    mkdirSync(productionDir, { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["one", "two"]).close();
    const snapshot = snapshots.create(appId, { reason: "manual" });
    const drill = snapshots.drill(appId, snapshot.id);
    expect(drill.files).toEqual([
      { path: "app.db", bytes: snapshot.files[0]!.bytes, tables: 1 },
    ]);
    expectHttpError(
      () => snapshots.drill(appId, "missing"),
      404,
      "SNAPSHOT_NOT_FOUND",
    );
    writeFileSync(
      join(paths.snapshotsDir, snapshot.id, "app.db"),
      "not sqlite",
    );
    expectHttpError(
      () => snapshots.drill(appId, snapshot.id),
      422,
      "SNAPSHOT_DRILL_FAILED",
    );
  });

  test("uploads snapshot files to object storage when configured", async () => {
    const productionDir = envDir("production");
    mkdirSync(productionDir, { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["one"]).close();
    const snapshot = snapshots.create(appId, { reason: "manual" });
    const uploaded: Array<{ key: string; bytes: Uint8Array }> = [];
    const client: StorageClient = {
      write: async (key, bytes) => {
        uploaded.push({ key, bytes });
      },
    };
    const service = new SnapshotsService(db, apps, dataDir, {
      storage: new StorageService({
        bucket: "bucket-1",
        prefix: "bunstation",
        client,
      }),
    });
    const result = await service.upload(appId, snapshot.id);
    const prefix = `bunstation/apps/api/snapshots/${snapshot.id}`;
    expect(result).toEqual({
      snapshotId: snapshot.id,
      bucket: "bucket-1",
      keys: [`${prefix}/manifest.json`, `${prefix}/app.db`],
    });
    expect(uploaded.map((item) => item.key)).toEqual(result.keys);
    expect(uploaded[1]!.bytes.byteLength).toBe(snapshot.files[0]!.bytes);

    const unconfigured = new SnapshotsService(db, apps, dataDir, {
      storage: new StorageService({
        bucket: "",
        accessKeyId: "",
        secretAccessKey: "",
      }),
    });
    await expect(unconfigured.upload(appId, snapshot.id)).rejects.toMatchObject(
      { code: "STORAGE_NOT_CONFIGURED", status: 409 },
    );
    await expect(service.upload(appId, "missing")).rejects.toMatchObject({
      code: "SNAPSHOT_NOT_FOUND",
      status: 404,
    });
  });

  test("fails clearly for missing snapshots, other apps and bad retention", () => {
    expectHttpError(() => snapshots.create("missing"), 404, "APP_NOT_FOUND");
    expectHttpError(() => snapshots.list("missing"), 404, "APP_NOT_FOUND");
    const other = apps.create({
      name: "other",
      repoUrl: "https://github.com/acme/other",
    });
    const productionDir = envDir("production");
    mkdirSync(productionDir, { recursive: true });
    createDatabase(join(productionDir, "app.db"), ["rows"]).close();
    const snapshot = snapshots.create(appId, { reason: "pre-restore" });
    expectHttpError(
      () => snapshots.get(other.id, snapshot.id),
      404,
      "SNAPSHOT_NOT_FOUND",
    );
    expectHttpError(
      () => snapshots.get(appId, "missing"),
      404,
      "SNAPSHOT_NOT_FOUND",
    );
    expect(() =>
      snapshots.create(appId, { environment: "qa" as EnvironmentName }),
    ).toThrow(/Unknown snapshot environment/);
    const paths = appPaths(dataDir, "api");
    rmSync(join(paths.snapshotsDir, snapshot.id), { recursive: true });
    expect(() => snapshots.restoreData(snapshot)).toThrow(
      /Snapshot .* is missing app\.db/,
    );
    expect(
      () => new SnapshotsService(db, apps, dataDir, { retention: 0 }),
    ).toThrow(/retention/);
  });
});
