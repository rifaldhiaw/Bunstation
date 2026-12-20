import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { BackupsService } from "../src/services/backups.ts";
import { openDatabase } from "../src/lib/db.ts";
import { Schedules, type CronJob } from "../src/services/schedules.ts";
import { SnapshotsService } from "../src/services/snapshots.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(retention = 5) {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-backups-"));
  dirs.push(dir);
  const db = openDatabase(":memory:");
  const apps = new AppService(db, { portStart: 20500, portEnd: 20599 });
  apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
  const envDir = join(dir, "apps", "api", "env");
  mkdirSync(envDir, { recursive: true });
  writeFileSync(join(envDir, "staging.env"), "PORT=20000\n");
  writeFileSync(join(envDir, "production-blue.env"), "PORT=34001\n");
  writeFileSync(join(envDir, "production-green.env"), "PORT=44001\n");
  writeFileSync(join(envDir, "notes.txt"), "not an env file\n");
  const logs: string[] = [];
  const backups = new BackupsService(db, apps, dir, {
    retention,
    log: (line) => logs.push(line),
  });
  return { dir, db, apps, backups, logs };
}

describe("BackupsService", () => {
  test("backs up the agent DB and env files with a manifest and lists it", () => {
    const harness = createHarness();
    const backup = harness.backups.create();
    expect(backup.reason).toBe("manual");
    expect(backup.dbBytes).toBeGreaterThan(0);
    expect(backup.envFiles.map((file) => `${file.app}/${file.file}`)).toEqual([
      "api/production-blue.env",
      "api/production-green.env",
      "api/staging.env",
    ]);
    expect(backup.totalBytes).toBe(
      backup.dbBytes +
        backup.envFiles.reduce((sum, file) => sum + file.bytes, 0),
    );
    const dir = join(harness.backups.backupsDir, backup.id);
    expect(existsSync(join(dir, "manifest.json"))).toBe(true);
    expect(
      readFileSync(
        join(dir, "env", "apps", "api", "env", "production-blue.env"),
        "utf8",
      ),
    ).toBe("PORT=34001\n");
    expect(
      existsSync(join(dir, "env", "apps", "api", "env", "notes.txt")),
    ).toBe(false);
    const copy = new Database(join(dir, "bunstation.db"));
    const apps = copy.query("SELECT COUNT(*) AS count FROM apps").get() as {
      count: number;
    };
    copy.close();
    expect(apps.count).toBe(1);
    expect(harness.backups.list()).toEqual([backup]);
    harness.backups.remove(backup.id);
    expect(existsSync(dir)).toBe(false);
    expect(() => harness.backups.get(backup.id)).toThrow(
      "Agent backup not found",
    );
  });

  test("prunes old backups and keeps ones named by keep", () => {
    const harness = createHarness(2);
    const first = harness.backups.create();
    const second = harness.backups.create();
    const third = harness.backups.create({ keep: [first.id] });
    expect(harness.backups.list().map((backup) => backup.id)).toEqual(
      expect.arrayContaining([first.id, second.id, third.id]),
    );
    const fourth = harness.backups.create();
    const pruned = harness.backups.list().map((backup) => backup.id);
    expect(pruned).toHaveLength(2);
    expect(pruned).toContain(fourth.id);
    expect(pruned).not.toContain(first.id);
  });

  test("scheduled agent backups run on the cron handler", () => {
    const harness = createHarness();
    const snapshots = new SnapshotsService(
      harness.db,
      harness.apps,
      harness.dir,
    );
    const scheduled = new Map<string, () => void>();
    const schedules = new Schedules(
      { apps: harness.apps, snapshots, backups: harness.backups },
      {
        schedule: (expression, handler): CronJob => {
          scheduled.set(expression, handler);
          return { stop: () => {} };
        },
        log: () => {},
      },
    );
    schedules.start();
    expect(harness.backups.list()).toEqual([]);
    scheduled.get("0 4 * * *")!();
    expect(harness.backups.list()[0]?.reason).toBe("scheduled");
    schedules.stop();
  });
});
