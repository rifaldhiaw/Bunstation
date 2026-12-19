import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { AppService } from "../src/apps.ts";
import { openDatabase } from "../src/db.ts";
import { appPaths } from "../src/paths.ts";
import { SnapshotsService } from "../src/snapshots.ts";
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
    const rows = db
      .query("SELECT text FROM notes ORDER BY rowid ASC")
      .all() as Array<{
      text: string;
    }>;
    return rows.map((row) => row.text);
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

  test("snapshots every SQLite database while the app keeps writing", () => {
    const paths = appPaths(dataDir, "api");
    mkdirSync(join(paths.dataDir, "nested"), { recursive: true });
    const appDb = createDatabase(join(paths.dataDir, "app.db"), ["first"]);
    const extraDb = createDatabase(join(paths.dataDir, "nested", "extra.db"), [
      "nested",
    ]);
    writeFileSync(join(paths.dataDir, "upload.txt"), "not a database");

    try {
      const snapshot = snapshots.create(appId, { reason: "manual" });

      expect(snapshot.appId).toBe(appId);
      expect(snapshot.reason).toBe("manual");
      expect(snapshot.releaseId).toBeNull();
      expect(snapshot.files.map((file) => file.path)).toEqual([
        "app.db",
        "nested/extra.db",
      ]);
      expect(snapshot.files.every((file) => file.bytes > 0)).toBe(true);
      expect(snapshot.totalBytes).toBe(
        snapshot.files.reduce((sum, file) => sum + file.bytes, 0),
      );

      const snapshotDir = join(paths.snapshotsDir, snapshot.id);
      expect(existsSync(join(snapshotDir, "manifest.json"))).toBe(true);
      expect(readNotes(join(snapshotDir, "app.db"))).toEqual(["first"]);
      expect(readNotes(join(snapshotDir, "nested", "extra.db"))).toEqual([
        "nested",
      ]);

      expect(snapshots.list(appId)).toEqual([snapshot]);

      const insert = appDb.query("INSERT INTO notes (text) VALUES (?)");
      insert.run("after");
      expect(readNotes(join(paths.dataDir, "app.db"))).toEqual([
        "first",
        "after",
      ]);
      extraDb.close();
    } finally {
      appDb.close();
    }
  });

  test("rejects files that are not SQLite databases and leaves no snapshot behind", () => {
    const paths = appPaths(dataDir, "api");
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(join(paths.dataDir, "broken.db"), "this is not a database");
    createDatabase(join(paths.dataDir, "ok.db"), ["ok"]).close();

    expect(() => snapshots.create(appId)).toThrow(
      /Could not snapshot broken\.db/,
    );
    expect(snapshots.list(appId)).toEqual([]);
    expect(existsSync(paths.snapshotsDir)).toBe(true);
    expect(readdirSync(paths.snapshotsDir)).toEqual([]);

    rmSync(join(paths.dataDir, "broken.db"));
    const snapshot = snapshots.create(appId);
    expect(snapshot.files.map((file) => file.path)).toEqual(["ok.db"]);
  });

  test("keeps the newest snapshots and prunes older rows and files", () => {
    const limited = new SnapshotsService(db, apps, dataDir, { retention: 2 });
    const paths = appPaths(dataDir, "api");
    mkdirSync(paths.dataDir, { recursive: true });
    createDatabase(join(paths.dataDir, "app.db"), ["one"]).close();

    const first = limited.create(appId);
    const second = limited.create(appId);
    const third = limited.create(appId);

    const listed = limited.list(appId);
    expect(listed.map((snapshot) => snapshot.id)).toEqual([
      third.id,
      second.id,
    ]);
    expect(existsSync(join(paths.snapshotsDir, third.id))).toBe(true);
    expect(existsSync(join(paths.snapshotsDir, second.id))).toBe(true);
    expect(existsSync(join(paths.snapshotsDir, first.id))).toBe(false);
    expect(
      (
        db.query("SELECT COUNT(*) AS count FROM snapshots").get() as {
          count: number;
        }
      ).count,
    ).toBe(2);

    const protectedSnapshot = limited.create(appId, { keep: [second.id] });
    expect(limited.list(appId).map((snapshot) => snapshot.id)).toContain(
      second.id,
    );
    expect(limited.list(appId).map((snapshot) => snapshot.id)).toContain(
      protectedSnapshot.id,
    );
  });

  test("restores SQLite files, removes newer databases and keeps other files", () => {
    const paths = appPaths(dataDir, "api");
    mkdirSync(paths.dataDir, { recursive: true });
    const appDb = createDatabase(join(paths.dataDir, "app.db"), ["kept"]);
    writeFileSync(join(paths.dataDir, "upload.txt"), "old upload");
    const snapshot = snapshots.create(appId);

    appDb.run("INSERT INTO notes (text) VALUES ('dropped')");
    appDb.close();
    writeFileSync(join(paths.dataDir, "upload.txt"), "new upload");
    createDatabase(join(paths.dataDir, "extra.db"), ["extra"]).close();
    expect(readNotes(join(paths.dataDir, "app.db"))).toEqual([
      "kept",
      "dropped",
    ]);

    snapshots.restoreData(snapshot);

    expect(existsSync(join(paths.dataDir, "app.db-wal"))).toBe(false);
    expect(existsSync(join(paths.dataDir, "app.db-shm"))).toBe(false);
    expect(existsSync(join(paths.dataDir, "extra.db"))).toBe(false);
    expect(existsSync(join(paths.dataDir, "extra.db-wal"))).toBe(false);
    expect(
      readdirSync(paths.dataDir).filter((name) => name.includes(".tmp")),
    ).toEqual([]);
    expect(readNotes(join(paths.dataDir, "app.db"))).toEqual(["kept"]);
    const upload = Bun.file(join(paths.dataDir, "upload.txt"));
    expect(upload.size).toBe("new upload".length);
  });

  test("fails clearly for missing snapshots, other apps and bad retention", () => {
    expectHttpError(() => snapshots.create("missing"), 404, "APP_NOT_FOUND");
    expectHttpError(() => snapshots.list("missing"), 404, "APP_NOT_FOUND");

    const other = apps.create({
      name: "other",
      repoUrl: "https://github.com/acme/other",
    });
    const paths = appPaths(dataDir, "api");
    mkdirSync(paths.dataDir, { recursive: true });
    createDatabase(join(paths.dataDir, "app.db"), ["rows"]).close();
    const snapshot = snapshots.create(appId, { reason: "pre-restore" });
    expect(snapshot.reason).toBe("pre-restore");
    expect(snapshots.get(appId, snapshot.id).id).toBe(snapshot.id);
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

    rmSync(join(paths.snapshotsDir, snapshot.id), { recursive: true });
    expect(() => snapshots.restoreData(snapshot)).toThrow(
      /Snapshot .* is missing app\.db/,
    );

    expect(
      () => new SnapshotsService(db, apps, dataDir, { retention: 0 }),
    ).toThrow(/retention/);
  });
});
