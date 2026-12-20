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

  test("creates an app with staging and production environments", () => {
    const app = apps.create(baseInput);

    expect(app.name).toBe("api");
    expect(app.repoUrl).toBe("https://github.com/acme/api");
    expect(app.rootDirectory).toBe("apps/api");
    expect(app.entry).toBeNull();
    expect(app.healthPath).toBe("/");
    expect(app.stagingBranch).toBe("main");
    expect(app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect(app.environments.every((env) => env.releaseId === null)).toBe(true);
    expect(app.environments.every((env) => env.subdomain === null)).toBe(true);
    expect(app.environments.map((env) => env.port)).toEqual([20000, 20001]);
    expect(apps.findEnvironment(app.id, "staging")?.port).toBe(20000);
    expect(apps.findEnvironment(app.id, "production")?.port).toBe(20001);

    expect(apps.get(app.id).id).toBe(app.id);
    expect(apps.findById(app.id)?.name).toBe("api");
    expect(apps.findByName("api")?.id).toBe(app.id);
    expect(apps.findEnvironment(app.id, "staging")?.name).toBe("staging");
    expect(apps.findEnvironment(app.id, "production")?.name).toBe("production");
  });

  test("defaults optional fields", () => {
    const app = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });

    expect(app.repoUrl).toBe("https://github.com/acme/web");
    expect(app.rootDirectory).toBeNull();
    expect(app.entry).toBeNull();
    expect(app.outputDirectory).toBeNull();
    expect(app.healthPath).toBe("/");
    expect(app.stagingBranch).toBe("main");
  });

  test("allocates unique ports and keeps entry and healthPath", () => {
    const first = apps.create({ ...baseInput, name: "one" });
    const second = apps.create({
      ...baseInput,
      name: "two",
      entry: "src/main.ts",
      outputDirectory: "./dist/",
      healthPath: "/health",
    });

    const ports = [...first.environments, ...second.environments].map(
      (env) => env.port,
    );
    expect(new Set(ports).size).toBe(4);
    expect(ports.every((port) => port >= 20000 && port <= 29999)).toBe(true);
    expect(second.environments.map((env) => env.port)).toEqual([20002, 20003]);
    expect(second.entry).toBe("src/main.ts");
    expect(second.outputDirectory).toBe("dist");
    expect(second.healthPath).toBe("/health");

    const tight = new AppService(db, {
      portStart: 20000,
      portEnd: 20004,
    });
    expectHttpError(
      () => tight.create({ ...baseInput, name: "three" }),
      503,
      "NO_PORTS_AVAILABLE",
    );
  });

  test("updates build settings and clears optional paths", () => {
    const app = apps.create({ ...baseInput, entry: "server.ts" });

    const updated = apps.update(app.id, {
      outputDirectory: "./build/client/",
      entry: null,
      healthPath: "/health",
      stagingBranch: "develop",
    });
    expect(updated.outputDirectory).toBe("build/client");
    expect(updated.entry).toBeNull();
    expect(updated.rootDirectory).toBe("apps/api");
    expect(updated.healthPath).toBe("/health");
    expect(updated.stagingBranch).toBe("develop");
    expect(updated.environments).toHaveLength(2);
    expect(apps.findById(app.id)?.outputDirectory).toBe("build/client");

    const partial = apps.update(app.id, { rootDirectory: null });
    expect(partial.rootDirectory).toBeNull();
    expect(partial.outputDirectory).toBe("build/client");
    expect(partial.stagingBranch).toBe("develop");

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
      () => apps.update(app.id, { healthPath: "health" }),
      400,
      "INVALID_HEALTH_PATH",
    );
    expectHttpError(
      () => apps.update(app.id, { stagingBranch: "feat branch" }),
      400,
      "INVALID_STAGING_BRANCH",
    );
    expect(apps.findById(app.id)?.outputDirectory).toBe("build/client");
  });

  test("lists apps and environments", () => {
    apps.create({ ...baseInput, name: "zeta" });
    apps.create({ ...baseInput, name: "alpha" });

    const list = apps.list();
    expect(list.map((app) => app.name)).toEqual(["alpha", "zeta"]);
    expect(list.every((app) => app.environments.length === 2)).toBe(true);
  });

  test("deletes an app and cascades environments", () => {
    const app = apps.create(baseInput);

    apps.delete(app.id);

    expect(apps.list()).toEqual([]);
    const remaining = db
      .query("SELECT COUNT(*) AS count FROM environments WHERE app_id = ?")
      .get(app.id) as { count: number };
    expect(remaining.count).toBe(0);
    expectHttpError(() => apps.get(app.id), 404, "APP_NOT_FOUND");
    expectHttpError(() => apps.delete(app.id), 404, "APP_NOT_FOUND");
  });

  test("rejects invalid input", () => {
    expectHttpError(
      () => apps.create({ ...baseInput, name: "API" }),
      400,
      "INVALID_APP_NAME",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, name: "api-" }),
      400,
      "INVALID_APP_NAME",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, name: "hooks" }),
      400,
      "APP_NAME_RESERVED",
    );
    expectHttpError(
      () =>
        apps.create({
          ...baseInput,
          repoUrl: "https://gitlab.com/acme/api",
        }),
      400,
      "INVALID_REPO_URL",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, rootDirectory: "/apps/api" }),
      400,
      "INVALID_ROOT_DIRECTORY",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, rootDirectory: "apps/../api" }),
      400,
      "INVALID_ROOT_DIRECTORY",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, stagingBranch: "feat branch" }),
      400,
      "INVALID_STAGING_BRANCH",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, entry: "../server.ts" }),
      400,
      "INVALID_ENTRY",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, outputDirectory: "/dist" }),
      400,
      "INVALID_OUTPUT_DIRECTORY",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, outputDirectory: "dist/../api" }),
      400,
      "INVALID_OUTPUT_DIRECTORY",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, healthPath: "health" }),
      400,
      "INVALID_HEALTH_PATH",
    );
  });

  test("rejects duplicate names", () => {
    apps.create(baseInput);
    expectHttpError(() => apps.create(baseInput), 409, "APP_EXISTS");
  });

  test("drops the legacy tag_pattern column when opening an old DB", () => {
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
        .run(
          "old-app",
          "old",
          "https://github.com/acme/old",
          "2026-01-01T00:00:00Z",
        );
      legacy.close();

      const migrated = openDatabase(path);
      try {
        const columns = migrated
          .query("PRAGMA table_info(apps)")
          .all() as Array<{
          name: string;
        }>;
        expect(columns.some((column) => column.name === "tag_pattern")).toBe(
          false,
        );
        const migratedApps = new AppService(migrated);
        expect(migratedApps.list().map((app) => app.name)).toEqual(["old"]);
        expect(migratedApps.create(baseInput).name).toBe("api");
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("adds output_directory when opening an old DB and keeps existing apps", () => {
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
          created_at TEXT NOT NULL
        )`,
      );
      legacy
        .query(
          `INSERT INTO apps
            (id, name, repo_url, root_directory, entry, health_path, staging_branch, created_at)
           VALUES (?, ?, ?, NULL, NULL, '/', 'main', ?)`,
        )
        .run(
          "old-app",
          "old",
          "https://github.com/acme/old",
          "2026-01-01T00:00:00Z",
        );
      legacy.close();

      const migrated = openDatabase(path);
      try {
        const columns = migrated
          .query("PRAGMA table_info(apps)")
          .all() as Array<{
          name: string;
        }>;
        expect(
          columns.some((column) => column.name === "output_directory"),
        ).toBe(true);
        const migratedApps = new AppService(migrated);
        expect(migratedApps.findById("old-app")?.outputDirectory).toBeNull();
        expect(
          migratedApps.update("old-app", { outputDirectory: "dist" })
            .outputDirectory,
        ).toBe("dist");
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
