import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/apps.ts";
import { openDatabase } from "../src/db.ts";
import { expectHttpError } from "./helpers.ts";

const baseInput = {
  name: "api",
  repoUrl: "https://github.com/acme/api.git",
  rootDirectory: "./apps/api/",
  stagingBranch: "main",
  tagPattern: "v*",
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
    expect(app.tagPattern).toBe("v*");
    expect(app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect(app.environments.every((env) => env.releaseId === null)).toBe(true);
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
    expect(app.healthPath).toBe("/");
    expect(app.stagingBranch).toBe("main");
    expect(app.tagPattern).toBe("v*");
  });

  test("allocates unique ports and keeps entry and healthPath", () => {
    const first = apps.create({ ...baseInput, name: "one" });
    const second = apps.create({
      ...baseInput,
      name: "two",
      entry: "src/main.ts",
      healthPath: "/health",
    });

    const ports = [...first.environments, ...second.environments].map(
      (env) => env.port,
    );
    expect(new Set(ports).size).toBe(4);
    expect(ports.every((port) => port >= 20000 && port <= 29999)).toBe(true);
    expect(second.environments.map((env) => env.port)).toEqual([20002, 20003]);
    expect(second.entry).toBe("src/main.ts");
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
      () => apps.create({ ...baseInput, tagPattern: "v *" }),
      400,
      "INVALID_TAG_PATTERN",
    );
    expectHttpError(
      () => apps.create({ ...baseInput, entry: "../server.ts" }),
      400,
      "INVALID_ENTRY",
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
});
