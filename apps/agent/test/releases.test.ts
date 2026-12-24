import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { ReleaseService } from "../src/services/releases.ts";

function shaFor(index: number): string {
  return String(index).padStart(40, "0");
}

describe("ReleaseService.prune", () => {
  let db: Database;
  let apps: AppService;
  let releases: ReleaseService;
  let appId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    apps = new AppService(db, { portStart: 26000, portEnd: 26099 });
    releases = new ReleaseService(db);
    appId = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    }).id;
  });

  afterEach(() => {
    db.close();
  });

  function createRelease(index: number) {
    return releases.create({
      appId,
      gitSha: shaFor(index),
      gitRef: "refs/heads/main",
      bunVersion: "1.5.0",
      artifactPath: `/tmp/release-${index}.aot`,
      artifactKind: "aot",
      startScript: false,
      artifactBytes: 10,
    });
  }

  test("keeps the newest N releases plus the ones still in use", () => {
    const all = Array.from({ length: 6 }, (_, index) =>
      createRelease(index + 1),
    );
    db.query(
      "UPDATE environments SET release_id = ? WHERE app_id = ? AND name = 'staging'",
    ).run(all[1]!.id, appId);
    db.query(
      `INSERT INTO deployments
        (id, app_id, environment, ref, sha, trigger, status, created_at, release_id)
       VALUES ('d-queued', ?, 'production', 'refs/heads/main', ?, 'promote', 'queued', '2025-01-01T00:00:00Z', ?)`,
    ).run(appId, all[0]!.gitSha, all[0]!.id);
    db.query(
      `INSERT INTO deployments
        (id, app_id, environment, ref, sha, trigger, status, created_at, finished_at, release_id)
       VALUES ('d-live', ?, 'production', 'refs/heads/main', ?, 'promote', 'live', '2025-01-01T00:00:00Z', '2025-01-01T00:01:00Z', ?)`,
    ).run(appId, all[2]!.gitSha, all[2]!.id);

    const pruned = releases.prune(appId, { retain: 2 });
    expect(pruned.map((release) => release.id)).toEqual([
      all[3]!.id,
      all[2]!.id,
    ]);
    expect(releases.listByApp(appId).map((release) => release.id)).toEqual([
      all[5]!.id,
      all[4]!.id,
      all[1]!.id,
      all[0]!.id,
    ]);
    expect(
      (
        db
          .query("SELECT release_id FROM deployments WHERE id = 'd-queued'")
          .get() as { release_id: string | null }
      ).release_id,
    ).toBe(all[0]!.id);
    expect(
      (
        db
          .query("SELECT release_id FROM deployments WHERE id = 'd-live'")
          .get() as { release_id: string | null }
      ).release_id,
    ).toBeNull();
  });

  test("is a no-op under the limit and rejects bad retention", () => {
    const first = createRelease(1);
    const second = createRelease(2);
    db.query(
      "UPDATE environments SET release_id = ? WHERE app_id = ? AND name = 'staging'",
    ).run(second.id, appId);

    expect(releases.prune(appId, { retain: 2 })).toEqual([]);
    expect(releases.listByApp(appId).map((release) => release.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(
      releases.prune(appId, { retain: 1 }).map((release) => release.id),
    ).toEqual([first.id]);
    expect(() => releases.prune(appId, { retain: 0 })).toThrow(/retention/);
    expect(createRelease(3).artifactKind).toBe("aot");
  });

  test("migrates legacy releases without an artifact kind", () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-release-kind-"));
    try {
      const dbPath = join(dir, "control.db");
      const bundleDir = join(dir, "releases", "bundle");
      mkdirSync(bundleDir, { recursive: true });
      writeFileSync(
        join(bundleDir, "manifest.json"),
        JSON.stringify({ artifact: "bundle" }),
      );
      const sourceDir = join(dir, "releases", "source");
      mkdirSync(join(sourceDir, "app"), { recursive: true });
      writeFileSync(
        join(sourceDir, "manifest.json"),
        JSON.stringify({ artifact: "entry" }),
      );
      const first = openDatabase(dbPath);
      const legacyApp = new AppService(first, {
        portStart: 27000,
        portEnd: 27099,
      }).create({ name: "api", repoUrl: "https://github.com/acme/api" });
      first.run("ALTER TABLE releases DROP COLUMN artifact_kind");
      const insert = first.query(
        `INSERT INTO releases
          (id, app_id, git_sha, git_ref, bun_version, artifact_path, artifact_bytes, created_at)
         VALUES (?, ?, ?, 'refs/heads/main', '1.5.0', ?, 1, '2026-01-01Z')`,
      );
      insert.run(
        "r-bundle",
        legacyApp.id,
        "a".repeat(40),
        join(bundleDir, "app.js"),
      );
      insert.run(
        "r-source",
        legacyApp.id,
        "b".repeat(40),
        join(sourceDir, "app", "server.ts"),
      );
      insert.run(
        "r-aot",
        legacyApp.id,
        "c".repeat(40),
        join(dir, "missing", "app.aot"),
      );
      first.close();

      const second = openDatabase(dbPath);
      try {
        const migrated = new ReleaseService(second);
        expect(migrated.get("r-bundle")?.artifactKind).toBe("bundle");
        expect(migrated.get("r-source")?.artifactKind).toBe("source");
        expect(migrated.get("r-aot")?.artifactKind).toBe("aot");
        const created = migrated.create({
          appId: legacyApp.id,
          gitSha: "d".repeat(40),
          gitRef: "refs/heads/main",
          bunVersion: "1.5.0",
          artifactPath: join(dir, "static", "public"),
          artifactKind: "static",
          startScript: false,
          artifactBytes: 1,
        });
        expect(migrated.get(created.id)?.artifactKind).toBe("static");
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
