import type { Database } from "bun:sqlite";
import type { AppEnv, EnvVar, EnvironmentName } from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import { badRequest, notFound } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { SecretBox } from "../lib/secrets.ts";
import { asRecord, isRecord } from "../lib/validation.ts";

export const RESERVED_ENV_KEYS: readonly string[] = [
  "PORT",
  "HOST",
  "DATA_DIR",
  "APP_NAME",
  "APP_ENV",
  "GIT_SHA",
  "RELEASE_ID",
  "NODE_ENV",
  "HOME",
  "PATH",
];

const RESERVED_SET = new Set(RESERVED_ENV_KEYS);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_VARS = 100;
const MAX_KEY_LENGTH = 100;
const MAX_VALUE_LENGTH = 16384;

interface EnvVarRow {
  key: string;
  value_encrypted: string;
}

export class EnvVarsService {
  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    private readonly secrets: SecretBox,
  ) {}

  getAll(appId: string): AppEnv {
    this.apps.get(appId);
    return {
      staging: this.listFor(appId, "staging"),
      production: this.listFor(appId, "production"),
    };
  }

  listFor(appId: string, environment: EnvironmentName): EnvVar[] {
    const rows = this.db
      .query(
        `SELECT key, value_encrypted FROM env_vars
         WHERE app_id = ? AND environment = ?
         ORDER BY key ASC`,
      )
      .all(appId, environment) as EnvVarRow[];
    return rows.map((row) => ({
      key: row.key,
      value: this.decrypt(row),
    }));
  }

  valuesFor(
    appId: string,
    environment: EnvironmentName,
  ): Record<string, string> {
    const values: Record<string, string> = {};
    for (const row of this.listFor(appId, environment)) {
      values[row.key] = row.value;
    }
    return values;
  }

  replace(
    appId: string,
    environment: EnvironmentName,
    input: unknown,
  ): EnvVar[] {
    this.apps.get(appId);
    if (!this.apps.findEnvironment(appId, environment)) {
      throw notFound("Environment not found", "ENVIRONMENT_NOT_FOUND");
    }

    const record = asRecord(input);
    const vars = parseEnvVars(record.vars);
    const now = nowIso();
    this.db.transaction(() => {
      this.db
        .query("DELETE FROM env_vars WHERE app_id = ? AND environment = ?")
        .run(appId, environment);
      const insert = this.db.query(
        `INSERT INTO env_vars
          (app_id, environment, key, value_encrypted, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const item of vars) {
        insert.run(
          appId,
          environment,
          item.key,
          this.secrets.encrypt(item.value),
          now,
          now,
        );
      }
    })();
    return vars;
  }

  private decrypt(row: EnvVarRow): string {
    try {
      return this.secrets.decrypt(row.value_encrypted);
    } catch {
      throw new Error(
        `Could not decrypt env var ${row.key}. Check the agent secrets.key.`,
      );
    }
  }
}

function parseEnvVars(value: unknown): EnvVar[] {
  if (!Array.isArray(value)) {
    throw badRequest(
      "vars must be a list of { key, value }",
      "INVALID_ENV_VARS",
    );
  }
  if (value.length > MAX_ENV_VARS) {
    throw badRequest(
      `At most ${MAX_ENV_VARS} env vars are allowed per environment.`,
      "TOO_MANY_ENV_VARS",
    );
  }

  const vars: EnvVar[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) {
      throw badRequest(
        "Each env var must be an object with key and value.",
        "INVALID_ENV_VAR",
      );
    }
    if (typeof item.key !== "string") {
      throw badRequest("Each env var needs a string key.", "INVALID_ENV_VAR");
    }
    const key = item.key.trim();
    if (
      key.length === 0 ||
      key.length > MAX_KEY_LENGTH ||
      !ENV_KEY_RE.test(key)
    ) {
      throw badRequest(
        `Invalid env var name '${key}'. Use letters, digits and underscores, starting with a letter or underscore.`,
        "INVALID_ENV_KEY",
      );
    }
    if (RESERVED_SET.has(key)) {
      throw badRequest(
        `'${key}' is set by Bunstation and cannot be edited here.`,
        "RESERVED_ENV_KEY",
      );
    }
    if (seen.has(key)) {
      throw badRequest(`Duplicate env var '${key}'.`, "DUPLICATE_ENV_KEY");
    }
    if (typeof item.value !== "string") {
      throw badRequest(
        `Env var '${key}' needs a string value.`,
        "INVALID_ENV_VALUE",
      );
    }
    if (/[\r\n\0]/.test(item.value)) {
      throw badRequest(
        `Env var '${key}' cannot contain newlines or NUL bytes.`,
        "INVALID_ENV_VALUE",
      );
    }
    if (item.value.length > MAX_VALUE_LENGTH) {
      throw badRequest(
        `Env var '${key}' is too long (max ${MAX_VALUE_LENGTH} characters).`,
        "ENV_VALUE_TOO_LONG",
      );
    }
    seen.add(key);
    vars.push({ key, value: item.value });
  }
  return vars.sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
}
