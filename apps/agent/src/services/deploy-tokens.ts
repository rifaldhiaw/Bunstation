import type { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import type { DeployTokenMeta } from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import { badRequest, HttpError, notFound } from "../lib/errors.ts";
import { newTokenParts, nowIso } from "../lib/ids.ts";
import { asRecord, getString } from "../lib/validation.ts";

interface DeployTokenRow {
  id: string;
  app_id: string;
  label: string;
  secret_hash: string;
  ref_prefix: string | null;
  created_at: string;
  revoked_at: string | null;
}

const SELECT_COLUMNS = `id, app_id, label, secret_hash, ref_prefix, created_at, revoked_at`;

export class DeployTokenService {
  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
  ) {}

  create(
    appId: string,
    input: unknown = {},
  ): { token: string; deployToken: DeployTokenMeta } {
    const app = this.apps.findById(appId);
    if (!app) throw notFound("App not found", "APP_NOT_FOUND");
    if (!this.apps.findEnvironment(appId, "staging")) {
      throw notFound("Environment not found", "ENVIRONMENT_NOT_FOUND");
    }

    const record = asRecord(input ?? {});
    const labelRaw = getString(record, "label");
    const label = labelRaw === null ? "" : labelRaw.trim();
    if (label.length > 80) {
      throw badRequest("label must be 80 characters or fewer", "INVALID_LABEL");
    }

    const refPrefix = resolveRefPrefix(
      getString(record, "refPrefix"),
      app.stagingBranch,
    );

    const { id, secret, token } = newTokenParts();
    const createdAt = nowIso();

    this.db
      .query(
        `INSERT INTO deploy_tokens
          (id, app_id, environment, label, secret_hash, ref_prefix, created_at, revoked_at)
         VALUES (?, ?, 'staging', ?, ?, ?, ?, NULL)`,
      )
      .run(id, appId, label, hashSecret(secret), refPrefix, createdAt);

    const row = this.findRow(id);
    if (!row) throw new Error("Failed to read back the created deploy token");
    return { token, deployToken: mapMeta(row) };
  }

  list(appId: string): DeployTokenMeta[] {
    if (!this.apps.findById(appId)) {
      throw notFound("App not found", "APP_NOT_FOUND");
    }
    const rows = this.db
      .query(
        `SELECT ${SELECT_COLUMNS} FROM deploy_tokens
         WHERE app_id = ? ORDER BY rowid DESC`,
      )
      .all(appId) as DeployTokenRow[];
    return rows.map(mapMeta);
  }

  revoke(tokenId: string): DeployTokenMeta {
    const row = this.findRow(tokenId);
    if (!row) throw notFound("Deploy token not found", "TOKEN_NOT_FOUND");

    if (row.revoked_at === null) {
      this.db
        .query("UPDATE deploy_tokens SET revoked_at = ? WHERE id = ?")
        .run(nowIso(), tokenId);
    }

    const updated = this.findRow(tokenId);
    if (!updated) throw notFound("Deploy token not found", "TOKEN_NOT_FOUND");
    return mapMeta(updated);
  }

  verify(rawToken: string): DeployTokenMeta {
    const separator = rawToken.indexOf(".");
    if (separator <= 0 || separator === rawToken.length - 1) {
      throw invalidToken();
    }

    const id = rawToken.slice(0, separator);
    const secret = rawToken.slice(separator + 1);
    const row = this.findRow(id);
    if (!row || row.revoked_at !== null) throw invalidToken();

    const expected = Buffer.from(row.secret_hash, "hex");
    const actual = Buffer.from(hashSecret(secret), "hex");
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    ) {
      throw invalidToken();
    }

    return mapMeta(row);
  }

  authorize(token: DeployTokenMeta, appId: string, ref: string): void {
    if (token.appId !== appId) {
      throw new HttpError(
        403,
        "TOKEN_SCOPE_MISMATCH",
        "Deploy token cannot deploy to this app.",
      );
    }

    if (token.refPrefix !== null && !ref.startsWith(token.refPrefix)) {
      throw new HttpError(
        403,
        "TOKEN_REF_FORBIDDEN",
        `Deploy token is restricted to refs starting with ${token.refPrefix}`,
      );
    }
  }

  private findRow(tokenId: string): DeployTokenRow | null {
    return this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM deploy_tokens WHERE id = ?`)
      .get(tokenId) as DeployTokenRow | null;
  }
}

function resolveRefPrefix(value: string | null, stagingBranch: string): string {
  if (value === null || value.trim() === "") {
    return `refs/heads/${stagingBranch}`;
  }

  const prefix = value.trim();
  if (
    prefix !== "refs/" &&
    !prefix.startsWith("refs/heads/") &&
    !prefix.startsWith("refs/tags/")
  ) {
    throw badRequest(
      "refPrefix must start with refs/heads/ or refs/tags/ (or be refs/)",
      "INVALID_REF_PREFIX",
    );
  }
  return prefix;
}

function hashSecret(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex");
}

function invalidToken(): HttpError {
  return new HttpError(401, "INVALID_TOKEN", "Invalid deploy token");
}

function mapMeta(row: DeployTokenRow): DeployTokenMeta {
  return {
    id: row.id,
    appId: row.app_id,
    label: row.label,
    refPrefix: row.ref_prefix,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}
