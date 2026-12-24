import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { expectHttpError } from "./helpers.ts";

const baseInput = {
  name: "api",
  repoUrl: "https://github.com/acme/api.git",
  rootDirectory: "./apps/api/",
  stagingBranch: "main",
};

describe("AppService", () => {
  let db: Database;
  let apps: AppService;

  beforeEach(() => {
    db = openDatabase(":memory:");
    apps = new AppService(db);
  });

  afterEach(() => {
    db.close();
  });

  test("creates apps with defaults, environments and unique ports", () => {
    const app = apps.create(baseInput);
    expect(app).toMatchObject({
      name: "api",
      repoUrl: "https://github.com/acme/api",
      rootDirectory: "apps/api",
      artifactMode: "source",
      deployMode: "push",
      entry: null,
      outputDirectory: null,
      healthPath: "/",
      stagingBranch: "main",
    });
    expect(app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect(
      app.environments.every(
        (env) => env.releaseId === null && env.subdomain === null,
      ),
    ).toBe(true);
    expect(app.environments.map((env) => env.port)).toEqual([20000, 20001]);
    expect(apps.findById(app.id)?.name).toBe("api");
    expect(apps.findByName("api")?.id).toBe(app.id);

    const second = apps.create({
      ...baseInput,
      name: "two",
      entry: "src/main.ts",
      outputDirectory: "./dist/",
      healthPath: "/health",
    });
    expect(second.environments.map((env) => env.port)).toEqual([20002, 20003]);
    expect(second).toMatchObject({
      entry: "src/main.ts",
      outputDirectory: "dist",
      healthPath: "/health",
    });
    const fromCi = apps.create({
      ...baseInput,
      name: "worker",
      deployMode: "ci",
    });
    expect(fromCi.deployMode).toBe("ci");
    const tight = new AppService(db, { portStart: 20000, portEnd: 20005 });
    expectHttpError(
      () => tight.create({ ...baseInput, name: "three" }),
      503,
      "NO_PORTS_AVAILABLE",
    );
  });

  test("updates build settings and rejects invalid input", () => {
    const app = apps.create({ ...baseInput, entry: "server.ts" });
    const updated = apps.update(app.id, {
      outputDirectory: "./build/client/",
      entry: null,
      healthPath: "/health",
      stagingBranch: "develop",
      artifactMode: "bundle",
      deployMode: "ci",
    });
    expect(updated).toMatchObject({
      outputDirectory: "build/client",
      entry: null,
      rootDirectory: "apps/api",
      healthPath: "/health",
      stagingBranch: "develop",
      artifactMode: "bundle",
      deployMode: "ci",
      startScript: false,
    });
    const partial = apps.update(app.id, { rootDirectory: null });
    expect(partial.rootDirectory).toBeNull();
    expect(partial.outputDirectory).toBe("build/client");
    expect(partial.artifactMode).toBe("bundle");
    expect(partial.deployMode).toBe("ci");
    expect(apps.update(app.id, { deployMode: "push" }).deployMode).toBe("push");
    expect(apps.update(app.id, { startScript: true }).startScript).toBe(true);
    expectHttpError(() => apps.update("missing", {}), 404, "APP_NOT_FOUND");
    expectHttpError(
      () => apps.update(app.id, { outputDirectory: "/dist" }),
      400,
      "INVALID_OUTPUT_DIRECTORY",
    );
    expectHttpError(
      () => apps.update(app.id, { entry: "../server.ts" }),
      400,
      "INVALID_ENTRY",
    );
    expectHttpError(
      () => apps.update(app.id, { artifactMode: "native" }),
      400,
      "INVALID_ARTIFACT_MODE",
    );
    expectHttpError(
      () => apps.update(app.id, { deployMode: "manual" }),
      400,
      "INVALID_DEPLOY_MODE",
    );

    const invalid: Array<[Record<string, string>, number, string]> = [
      [{ name: "API" }, 400, "INVALID_APP_NAME"],
      [{ name: "api-" }, 400, "INVALID_APP_NAME"],
      [{ name: "hooks" }, 400, "APP_NAME_RESERVED"],
      [{ name: "bunstation" }, 400, "APP_NAME_RESERVED"],
      [{ repoUrl: "https://gitlab.com/acme/api" }, 400, "INVALID_REPO_URL"],
      [{ rootDirectory: "/apps/api" }, 400, "INVALID_ROOT_DIRECTORY"],
      [{ stagingBranch: "feat branch" }, 400, "INVALID_STAGING_BRANCH"],
      [{ outputDirectory: "dist/../api" }, 400, "INVALID_OUTPUT_DIRECTORY"],
      [{ healthPath: "health" }, 400, "INVALID_HEALTH_PATH"],
      [{ artifactMode: "native" }, 400, "INVALID_ARTIFACT_MODE"],
      [{ deployMode: "manual" }, 400, "INVALID_DEPLOY_MODE"],
    ];
    for (const [input, status, code] of invalid) {
      expectHttpError(
        () => apps.create({ ...baseInput, ...input }),
        status,
        code,
      );
    }
    expectHttpError(
      () => apps.create({ ...baseInput, name: app.name }),
      409,
      "APP_EXISTS",
    );
  });

  test("lists apps and deletes an app with its environments", () => {
    apps.create({ ...baseInput, name: "zeta" });
    const app = apps.create({ ...baseInput, name: "alpha" });
    expect(apps.list().map((item) => item.name)).toEqual(["alpha", "zeta"]);
    expect(apps.list().every((item) => item.environments.length === 2)).toBe(
      true,
    );
    apps.delete(app.id);
    expect(apps.list().map((item) => item.name)).toEqual(["zeta"]);
    const remaining = db
      .query("SELECT COUNT(*) AS count FROM environments WHERE app_id = ?")
      .get(app.id) as { count: number };
    expect(remaining.count).toBe(0);
    expectHttpError(() => apps.get(app.id), 404, "APP_NOT_FOUND");
    expectHttpError(() => apps.delete(app.id), 404, "APP_NOT_FOUND");
  });

  test("migrates legacy apps tables and keeps existing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "bunstation-db-"));
    try {
      const path = join(dir, "control.db");
      const legacy = new Database(path, { create: true });
      legacy.run(
        `CREATE TABLE apps (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          repo_url TEXT NOT NULL,
          root_directory TEXT,
          entry TEXT,
          health_path TEXT NOT NULL,
          staging_branch TEXT NOT NULL,
          tag_pattern TEXT NOT NULL,
          created_at TEXT NOT NULL
        )`,
      );
      legacy
        .query(
          `INSERT INTO apps
            (id, name, repo_url, root_directory, entry, health_path, staging_branch, tag_pattern, created_at)
           VALUES (?, ?, ?, NULL, NULL, '/', 'main', 'v*', ?)`,
        )
        .run("old-app", "old", "https://github.com/acme/old", "2026-01-01Z");
      legacy.close();

      const migrated = openDatabase(path);
      try {
        const columns = (
          migrated.query("PRAGMA table_info(apps)").all() as Array<{
            name: string;
          }>
        ).map((column) => column.name);
        expect(columns).not.toContain("tag_pattern");
        expect(columns).toContain("output_directory");
        expect(columns).toContain("artifact_mode");
        expect(columns).toContain("deploy_mode");
        const migratedApps = new AppService(migrated);
        expect(migratedApps.list().map((app) => app.name)).toEqual(["old"]);
        expect(migratedApps.findById("old-app")?.outputDirectory).toBeNull();
        expect(migratedApps.findById("old-app")?.artifactMode).toBe("source");
        expect(migratedApps.findById("old-app")?.deployMode).toBe("push");
        expect(migratedApps.findById("old-app")?.startScript).toBe(false);
        expect(migratedApps.create(baseInput).name).toBe("api");
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
