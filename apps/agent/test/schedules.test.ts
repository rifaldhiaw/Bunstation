import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import {
  DEFAULT_CLEANUP_CRON,
  DEFAULT_SNAPSHOT_CRON,
  parseCronSetting,
  Schedules,
  type CronJob,
} from "../src/services/schedules.ts";
import { SnapshotsService } from "../src/services/snapshots.ts";
import { appPaths } from "../src/lib/paths.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  dir: string;
  db: Database;
  apps: AppService;
  snapshots: SnapshotsService;
  scheduled: Map<string, () => void>;
  stopped: string[];
  logs: string[];
  schedules: Schedules;
}

function createHarness(retention = 1): Harness {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-schedules-"));
  dirs.push(dir);
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 23000, portEnd: 23099 });
  const snapshots = new SnapshotsService(db, apps, dir, { retention });
  const scheduled = new Map<string, () => void>();
  const stopped: string[] = [];
  const logs: string[] = [];
  const schedules = new Schedules(
    { apps, snapshots },
    {
      schedule: (expression, handler): CronJob => {
        scheduled.set(expression, handler);
        return {
          stop: () => {
            stopped.push(expression);
          },
        };
      },
      log: (line) => logs.push(line),
    },
  );
  return { dir, db, apps, snapshots, scheduled, stopped, logs, schedules };
}

function seedDatabase(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(join(path), { create: true });
  db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
  db.run("INSERT INTO notes (text) VALUES ('hello')");
  db.close();
}

describe("Schedules", () => {
  test("snapshots every app on schedule and logs failures without stopping", () => {
    const harness = createHarness();
    const bad = harness.apps.create({
      name: "bad",
      repoUrl: "https://github.com/acme/bad",
    });
    const good = harness.apps.create({
      name: "good",
      repoUrl: "https://github.com/acme/good",
    });
    const badData = join(appPaths(harness.dir, "bad").dataDir, "production");
    mkdirSync(badData, { recursive: true });
    writeFileSync(join(badData, "bad.db"), "not a sqlite database");
    seedDatabase(
      join(
        appPaths(harness.dir, "good").dataDir,
        "production",
        "nested",
        "app.db",
      ),
    );

    harness.schedules.start();
    expect(harness.scheduled.has(DEFAULT_SNAPSHOT_CRON)).toBe(true);
    expect(harness.scheduled.has(DEFAULT_CLEANUP_CRON)).toBe(true);
    expect(
      harness.logs.some((line) => line.includes(DEFAULT_SNAPSHOT_CRON)),
    ).toBe(true);

    harness.scheduled.get(DEFAULT_SNAPSHOT_CRON)!();

    const badSnapshots = harness.snapshots.list(bad.id);
    expect(badSnapshots).toHaveLength(1);
    expect(badSnapshots[0]?.environment).toBe("staging");
    expect(badSnapshots[0]?.files).toEqual([]);
    expect(
      harness.logs.some((line) =>
        line.includes("snapshot for bad/production failed"),
      ),
    ).toBe(true);
    const goodSnapshots = harness.snapshots.list(good.id);
    expect(goodSnapshots).toHaveLength(2);
    const productionSnapshot = goodSnapshots.find(
      (snapshot) => snapshot.environment === "production",
    );
    expect(productionSnapshot?.reason).toBe("scheduled");
    expect(productionSnapshot?.files.map((file) => file.path)).toEqual([
      "nested/app.db",
    ]);
    expect(
      harness.logs.some((line) =>
        line.includes(`snapshot ${productionSnapshot!.id} for good/production`),
      ),
    ).toBe(true);

    harness.schedules.stop();
    expect(harness.stopped.sort()).toEqual(
      [DEFAULT_CLEANUP_CRON, DEFAULT_SNAPSHOT_CRON].sort(),
    );
  });

  test("cleanup prunes old snapshots and removes orphaned snapshot dirs", () => {
    const harness = createHarness(1);
    const app = harness.apps.create({
      name: "good",
      repoUrl: "https://github.com/acme/good",
    });
    seedDatabase(
      join(appPaths(harness.dir, "good").dataDir, "production", "app.db"),
    );
    const paths = appPaths(harness.dir, "good");
    mkdirSync(paths.snapshotsDir, { recursive: true });

    const oldDir = join(paths.snapshotsDir, "old-snapshot");
    mkdirSync(oldDir, { recursive: true });
    harness.db
      .query(
        `INSERT INTO snapshots
          (id, app_id, reason, release_id, files_json, total_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "old-snapshot",
        app.id,
        "manual",
        null,
        JSON.stringify([{ path: "app.db", bytes: 1 }]),
        1,
        "2026-01-01T00:00:00.000Z",
      );
    const first = harness.snapshots.create(app.id, {
      reason: "scheduled",
      keep: ["old-snapshot"],
    });
    expect(harness.snapshots.list(app.id)).toHaveLength(2);
    const orphanDir = join(paths.snapshotsDir, "orphan-snapshot");
    mkdirSync(orphanDir, { recursive: true });

    harness.schedules.start();
    harness.scheduled.get(DEFAULT_CLEANUP_CRON)!();

    const remaining = harness.snapshots
      .list(app.id)
      .filter((item) => item.environment === "production")
      .map((item) => item.id);
    expect(remaining).toEqual([first.id]);
    expect(
      harness.snapshots
        .list(app.id)
        .filter((item) => item.environment === "staging"),
    ).toEqual([]);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(orphanDir)).toBe(false);
    expect(
      harness.logs.some((line) =>
        line.includes("cleanup removed 1 old snapshot and 1 orphan"),
      ),
    ).toBe(true);
  });

  test("parses cron settings and accepts the default expressions", () => {
    expect(parseCronSetting(undefined, DEFAULT_SNAPSHOT_CRON)).toBe(
      DEFAULT_SNAPSHOT_CRON,
    );
    expect(parseCronSetting("  ", DEFAULT_SNAPSHOT_CRON)).toBeNull();
    expect(parseCronSetting("off", DEFAULT_SNAPSHOT_CRON)).toBeNull();
    expect(parseCronSetting("15 4 * * *", DEFAULT_SNAPSHOT_CRON)).toBe(
      "15 4 * * *",
    );

    const snapshotJob = Bun.cron(DEFAULT_SNAPSHOT_CRON, () => {});
    const cleanupJob = Bun.cron(DEFAULT_CLEANUP_CRON, () => {});
    snapshotJob.stop();
    cleanupJob.stop();

    const harness = createHarness();
    const disabled = new Schedules(
      { apps: harness.apps, snapshots: harness.snapshots },
      {
        snapshotCron: null,
        cleanupCron: null,
        schedule: () => {
          throw new Error("should not schedule");
        },
      },
    );
    disabled.start();
    disabled.stop();
  });
});
