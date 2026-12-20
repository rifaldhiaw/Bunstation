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
  const app = apps.create({
    name: "api",
    repoUrl: "https://github.com/acme/api",
  });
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
  return { dir, db, apps, app, backups, logs };
}

describe("BackupsService", () => {
  test("backs up the agent DB and env files with a manifest and lists it", async () => {
    const harness = createHarness();
    const backup = harness.backups.create();
    expect(backup.reason).toBe("manual");
    expect(backup.dbBytes).toBeGreaterThan(0);
    expect(backup.envFiles.map((file) => `${file.app}/${file.file}`)).toEqual([
      "api/production-blue.env",
      "api/production-green.env",
      "api/staging.env",
    ]);
    expect(backup.envFiles.every((file) => file.bytes > 0)).toBe(true);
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
    expect(harness.backups.get(backup.id)).toEqual(backup);
    expect(harness.logs.join("\n")).toContain(
      `agent backup ${backup.id} taken (3 env files`,
    );

    harness.backups.remove(backup.id);
    expect(existsSync(dir)).toBe(false);
    expect(harness.backups.list()).toEqual([]);
    try {
      harness.backups.get(backup.id);
      throw new Error("Expected get to throw");
    } catch (error) {
      expect(error).toMatchObject({
        code: "AGENT_BACKUP_NOT_FOUND",
        status: 404,
      });
    }
    expect(() => harness.backups.remove(backup.id)).toThrow(
      "Agent backup not found",
    );
    expect(harness.backups.list()).toEqual([]);
  });

  test("prunes old backups and keeps ones named by keep", () => {
    const harness = createHarness(2);
    const first = harness.backups.create();
    const second = harness.backups.create();
    const third = harness.backups.create({ keep: [first.id] });
    const ids = harness.backups.list().map((backup) => backup.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain(third.id);
    expect(ids).toContain(first.id);
    expect(ids).toContain(second.id);

    const fourth = harness.backups.create();
    const pruned = harness.backups.list().map((backup) => backup.id);
    expect(pruned).toHaveLength(2);
    expect(pruned).toContain(fourth.id);
    expect(pruned).not.toContain(first.id);
    expect(existsSync(join(harness.backups.backupsDir, first.id))).toBe(false);
  });

  test("scheduled agent backups run on the cron handler", () => {
    const harness = createHarness();
    const snapshots = new SnapshotsService(
      harness.db,
      harness.apps,
      harness.dir,
    );
    const scheduled = new Map<string, () => void>();
    const stopped: string[] = [];
    const logs: string[] = [];
    const schedules = new Schedules(
      { apps: harness.apps, snapshots, backups: harness.backups },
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
    schedules.start();
    expect(scheduled.has("0 4 * * *")).toBe(true);
    expect(logs.join("\n")).toContain("agent backup on '0 4 * * *'");
    expect(harness.backups.list()).toEqual([]);

    scheduled.get("0 4 * * *")!();
    const backups = harness.backups.list();
    expect(backups).toHaveLength(1);
    expect(backups[0]?.reason).toBe("scheduled");
    expect(logs.join("\n")).toContain(`agent backup ${backups[0]!.id} taken`);

    schedules.stop();
    expect(stopped).toContain("0 4 * * *");
  });
});
