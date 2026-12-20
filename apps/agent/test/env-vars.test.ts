import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { EnvVarsService, RESERVED_ENV_KEYS } from "../src/services/env-vars.ts";
import { SecretBox } from "../src/lib/secrets.ts";
import { expectHttpError } from "./helpers.ts";

describe("EnvVarsService", () => {
  let db: Database;
  let apps: AppService;
  let envs: EnvVarsService;
  let box: SecretBox;
  let appId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    apps = new AppService(db);
    box = SecretBox.ephemeral();
    envs = new EnvVarsService(db, apps, box);
    appId = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    }).id;
  });

  afterEach(() => {
    db.close();
  });

  test("stores encrypted values per environment and replaces the set", () => {
    expect(envs.getAll(appId)).toEqual({ staging: [], production: [] });

    const saved = envs.replace(appId, "staging", {
      vars: [
        { key: "LOG_LEVEL", value: "info" },
        { key: "API_KEY", value: "s3cret value" },
      ],
    });
    expect(saved).toEqual([
      { key: "API_KEY", value: "s3cret value" },
      { key: "LOG_LEVEL", value: "info" },
    ]);
    expect(envs.listFor(appId, "staging")).toEqual(saved);
    expect(envs.valuesFor(appId, "staging")).toEqual({
      API_KEY: "s3cret value",
      LOG_LEVEL: "info",
    });
    expect(envs.getAll(appId)).toEqual({ staging: saved, production: [] });

    const row = db
      .query(
        "SELECT value_encrypted FROM env_vars WHERE app_id = ? AND environment = 'staging' AND key = 'API_KEY'",
      )
      .get(appId) as { value_encrypted: string };
    expect(row.value_encrypted).not.toContain("s3cret");
    expect(box.decrypt(row.value_encrypted)).toBe("s3cret value");

    const production = envs.replace(appId, "production", {
      vars: [{ key: "API_KEY", value: "prod" }],
    });
    expect(production).toEqual([{ key: "API_KEY", value: "prod" }]);
    expect(envs.listFor(appId, "staging")).toEqual(saved);

    envs.replace(appId, "staging", {
      vars: [{ key: "LOG_LEVEL", value: "debug" }],
    });
    expect(envs.listFor(appId, "staging")).toEqual([
      { key: "LOG_LEVEL", value: "debug" },
    ]);
    expect(envs.listFor(appId, "production")).toEqual(production);

    envs.replace(appId, "staging", { vars: [] });
    expect(envs.listFor(appId, "staging")).toEqual([]);

    apps.delete(appId);
    expect(
      (
        db.query("SELECT COUNT(*) AS count FROM env_vars").get() as {
          count: number;
        }
      ).count,
    ).toBe(0);
  });

  test("rejects invalid names, reserved keys and bad values", () => {
    expectHttpError(
      () => envs.replace(appId, "staging", { vars: "not-a-list" }),
      400,
      "INVALID_ENV_VARS",
    );
    for (const key of RESERVED_ENV_KEYS) {
      expectHttpError(
        () => envs.replace(appId, "staging", { vars: [{ key, value: "x" }] }),
        400,
        "RESERVED_ENV_KEY",
      );
    }
    for (const key of ["1BAD", "BAD-KEY", "", "A B"]) {
      expectHttpError(
        () => envs.replace(appId, "staging", { vars: [{ key, value: "x" }] }),
        400,
        "INVALID_ENV_KEY",
      );
    }
    expectHttpError(
      () =>
        envs.replace(appId, "staging", {
          vars: [
            { key: "A", value: "1" },
            { key: "A", value: "2" },
          ],
        }),
      400,
      "DUPLICATE_ENV_KEY",
    );
    expectHttpError(
      () =>
        envs.replace(appId, "staging", {
          vars: [{ key: "A", value: 1 }],
        }),
      400,
      "INVALID_ENV_VALUE",
    );
    expectHttpError(
      () =>
        envs.replace(appId, "staging", {
          vars: [{ key: "A", value: "line1\nline2" }],
        }),
      400,
      "INVALID_ENV_VALUE",
    );
    expectHttpError(
      () => envs.replace("missing", "staging", { vars: [] }),
      404,
      "APP_NOT_FOUND",
    );
  });
});
