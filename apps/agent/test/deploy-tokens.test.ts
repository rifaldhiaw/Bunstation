import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { DeployTokenService } from "../src/services/deploy-tokens.ts";
import { expectHttpError } from "./helpers.ts";

describe("DeployTokenService", () => {
  let db: Database;
  let apps: AppService;
  let tokens: DeployTokenService;
  let appId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    apps = new AppService(db);
    tokens = new DeployTokenService(db, apps);
    appId = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    }).id;
  });

  afterEach(() => {
    db.close();
  });

  test("creates, verifies and lists a staging token", () => {
    const created = tokens.create(appId, { label: "  CI  " });

    expect(created.token.startsWith(`${created.deployToken.id}.`)).toBe(true);
    expect(created.deployToken.appId).toBe(appId);
    expect(created.deployToken.label).toBe("CI");
    expect(created.deployToken.refPrefix).toBe("refs/heads/main");
    expect(created.deployToken.revokedAt).toBeNull();

    const verified = tokens.verify(created.token);
    expect(verified.id).toBe(created.deployToken.id);
    expect(verified.refPrefix).toBe("refs/heads/main");

    const list = tokens.list(appId);
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(created.deployToken.id);
    expect(Object.keys(list[0] ?? {})).not.toContain("secretHash");
    expect(Object.keys(list[0] ?? {})).not.toContain("secret");
  });

  test("accepts explicit ref prefixes and rejects bad input", () => {
    const anyRefs = tokens.create(appId, { refPrefix: "refs/" });
    expect(anyRefs.deployToken.refPrefix).toBe("refs/");

    const feature = tokens.create(appId, {
      refPrefix: "refs/heads/feature/",
    });
    expect(feature.deployToken.refPrefix).toBe("refs/heads/feature/");

    expectHttpError(
      () => tokens.create(appId, { refPrefix: "main" }),
      400,
      "INVALID_REF_PREFIX",
    );
    expectHttpError(
      () => tokens.create(appId, { label: "x".repeat(81) }),
      400,
      "INVALID_LABEL",
    );
    expectHttpError(() => tokens.create("missing", {}), 404, "APP_NOT_FOUND");
  });

  test("verify rejects malformed, unknown and revoked tokens", () => {
    const created = tokens.create(appId, {});
    const id = created.token.slice(0, created.token.indexOf("."));

    expectHttpError(() => tokens.verify("nope"), 401, "INVALID_TOKEN");
    expectHttpError(
      () => tokens.verify(`${id}.wrong-secret`),
      401,
      "INVALID_TOKEN",
    );
    expectHttpError(
      () => tokens.verify("unknown-id.secret"),
      401,
      "INVALID_TOKEN",
    );

    const revoked = tokens.revoke(created.deployToken.id);
    expect(revoked.revokedAt).not.toBeNull();
    expectHttpError(() => tokens.verify(created.token), 401, "INVALID_TOKEN");

    const revokedAgain = tokens.revoke(created.deployToken.id);
    expect(revokedAgain.revokedAt).toBe(revoked.revokedAt);
    expectHttpError(() => tokens.revoke("missing"), 404, "TOKEN_NOT_FOUND");
  });

  test("authorize checks the app and ref prefix", () => {
    const staging = tokens.create(appId, {}).deployToken;
    const anyRefs = tokens.create(appId, {
      refPrefix: "refs/",
    }).deployToken;

    expect(() =>
      tokens.authorize(staging, appId, "refs/heads/main"),
    ).not.toThrow();
    expectHttpError(
      () => tokens.authorize(staging, appId, "refs/heads/feature"),
      403,
      "TOKEN_REF_FORBIDDEN",
    );
    expectHttpError(
      () => tokens.authorize(staging, "other-app", "refs/heads/main"),
      403,
      "TOKEN_SCOPE_MISMATCH",
    );

    expect(() =>
      tokens.authorize(anyRefs, appId, "refs/heads/feature"),
    ).not.toThrow();
    expect(() =>
      tokens.authorize(anyRefs, appId, "refs/tags/v1.0.0"),
    ).not.toThrow();
  });
});
