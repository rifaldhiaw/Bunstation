import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AppWithEnvironments, Deployment } from "@bunstation/shared";
import { startTestStation, type TestStation } from "./helpers.ts";
import type { RuntimeLogTarget } from "../src/services/runtime-logs.ts";
import { sseResponse } from "../src/lib/http.ts";

interface AppResponse {
  app: AppWithEnvironments;
}
interface DeploymentResponse {
  deployment: Deployment;
}
interface ErrorResponse {
  error: { code: string; message: string };
}
interface TokenResponse {
  token: string;
  deployToken: {
    id: string;
    label: string;
    refPrefix: string;
    revokedAt: string | null;
  };
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

let station: TestStation;
let core: TestStation["core"];
let managementBase: string;
let deployBase: string;
let appCounter = 0;
let dataDir: string;

beforeAll(async () => {
  station = await startTestStation({
    core: {
      snapshotRetention: 3,
      updates: {
        supported: true,
        repo: "acme/station",
        fetch: async () =>
          Response.json({
            tag_name: "v9.9.9",
            html_url: "https://github.com/acme/station/releases/tag/v9.9.9",
          }),
        spawn: () => {},
      },
      envTemplates: {
        fetch: async (input) => {
          const href =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const url = new URL(href);
          if (url.pathname === "/repos/acme/api") {
            return Response.json({ default_branch: "main" });
          }
          if (url.pathname === "/repos/acme/api/contents") {
            return Response.json([
              { name: ".env.example", type: "file" },
              { name: "README.md", type: "file" },
            ]);
          }
          if (url.pathname.endsWith("/contents/.env.example")) {
            const content = "EXAMPLE_KEY=1\n";
            return Response.json({
              encoding: "base64",
              size: content.length,
              content: Buffer.from(content).toString("base64"),
            });
          }
          return Response.json({ message: "Not Found" }, { status: 404 });
        },
      },
    },
  });
  core = station.core;
  managementBase = station.managementBase;
  deployBase = station.deployBase;
  dataDir = station.dataDir;
});

afterAll(async () => {
  await station.close();
});

async function request<T>(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

function send<T>(
  base: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; body: T }> {
  return request<T>(base, path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function expectError(
  result: { status: number; body: unknown },
  status: number,
  code: string,
): void {
  expect(result.status).toBe(status);
  expect((result.body as ErrorResponse).error.code).toBe(code);
}

async function createApp(): Promise<AppWithEnvironments> {
  appCounter += 1;
  const created = await send<AppResponse>(
    managementBase,
    "/api/v1/apps",
    "POST",
    { name: `app-${appCounter}`, repoUrl: "https://github.com/acme/api" },
  );
  expect(created.status).toBe(201);
  return created.body.app;
}

async function createToken(app: AppWithEnvironments): Promise<TokenResponse> {
  const created = await send<TokenResponse>(
    managementBase,
    `/api/v1/apps/${app.id}/deploy-tokens`,
    "POST",
    { label: "CI" },
  );
  expect(created.status).toBe(201);
  return created.body;
}

function bearer(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

async function runQueueUntilLive(deploymentId: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (core.queue.getDeployment(deploymentId)?.status === "live") return;
    if (!(await core.queue.processNext())) break;
  }
  expect(core.queue.getDeployment(deploymentId)?.status).toBe("live");
}

async function enqueueViaApi(
  app: AppWithEnvironments,
  token: string,
  overrides: Record<string, unknown> = {},
) {
  return request<DeploymentResponse>(deployBase, "/api/v1/deploy", {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({
      app: app.name,
      ref: "refs/heads/main",
      sha: SHA_A,
      ...overrides,
    }),
  });
}

interface SseAccumulator {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  text: string;
}

async function readSseUntil(
  sse: SseAccumulator,
  marker: string,
): Promise<void> {
  const decoder = new TextDecoder();
  while (!sse.text.includes(marker)) {
    const { done, value } = await sse.reader.read();
    if (done) break;
    sse.text += decoder.decode(value, { stream: true });
  }
  expect(sse.text).toContain(marker);
}

async function readSseToEnd(sse: SseAccumulator): Promise<void> {
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await sse.reader.read();
    if (done) break;
    sse.text += decoder.decode(value, { stream: true });
  }
}

describe("management API", () => {
  test("health, meta and request errors", async () => {
    const health = await send<{ ok: boolean; name: string }>(
      managementBase,
      "/api/v1/health",
    );
    expect(health.body).toMatchObject({ ok: true, name: "bunstation" });
    const meta = await send<{
      bunVersion: string;
      dataDir: string;
      upgradeSupported: boolean;
    }>(managementBase, "/api/v1/meta");
    expect(meta.body).toMatchObject({
      bunVersion: process.versions.bun,
      dataDir: ":memory:",
      upgradeSupported: true,
    });
    const update = await send<{
      update: {
        current: string;
        latest: string | null;
        updateAvailable: boolean;
        releaseUrl: string | null;
        error: string | null;
      };
    }>(managementBase, "/api/v1/system/update");
    expect(update.status).toBe(200);
    expect(update.body.update).toMatchObject({
      latest: "9.9.9",
      updateAvailable: true,
      releaseUrl: "https://github.com/acme/station/releases/tag/v9.9.9",
      error: null,
      upgrading: false,
      upgradeRelease: null,
    });
    const recheck = await send<{ update: { latest: string | null } }>(
      managementBase,
      "/api/v1/system/update/check",
      "POST",
    );
    expect(recheck.status).toBe(200);
    expect(recheck.body.update.latest).toBe("9.9.9");
    expectError(
      await send(managementBase, "/api/v1/system/update", "DELETE"),
      405,
      "METHOD_NOT_ALLOWED",
    );
    expectError(
      await send(managementBase, "/api/v1/system/upgrade", "POST", {
        release: "nightly",
      }),
      400,
      "INVALID_INPUT",
    );
    const upgrade = await send<{
      upgrade: { from: string; release: string | null };
    }>(managementBase, "/api/v1/system/upgrade", "POST", {
      release: "v1.2.3",
    });
    expect(upgrade.status).toBe(202);
    expect(upgrade.body.upgrade).toEqual({
      from: update.body.update.current,
      release: "v1.2.3",
    });
    expectError(
      await send(managementBase, "/api/v1/system/upgrade", "POST", {}),
      409,
      "UPGRADE_IN_PROGRESS",
    );
    const running = await send<{
      update: { upgrading: boolean; upgradeRelease: string | null };
    }>(managementBase, "/api/v1/system/update");
    expect(running.body.update).toMatchObject({
      upgrading: true,
      upgradeRelease: "v1.2.3",
    });
    expectError(
      await request(managementBase, "/api/v1/system/update/check", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
      403,
      "CROSS_ORIGIN",
    );
    expectError(
      await request(managementBase, "/api/v1/system/update/check", {
        method: "POST",
        headers: { origin: "null" },
      }),
      403,
      "CROSS_ORIGIN",
    );
    const sameOrigin = await request<{ update: { latest: string | null } }>(
      managementBase,
      "/api/v1/system/update/check",
      {
        method: "POST",
        headers: { origin: managementBase },
      },
    );
    expect(sameOrigin.status).toBe(200);
    // Cloudflare Access terminates TLS and proxies to the loopback http hop
    // with the Host header kept, so an https origin for the same host passes.
    const forwardedOrigin = await request<{
      update: { latest: string | null };
    }>(managementBase, "/api/v1/system/update/check", {
      method: "POST",
      headers: { origin: `https://${new URL(managementBase).host}` },
    });
    expect(forwardedOrigin.status).toBe(200);
    expectError(
      await request(managementBase, "/api/v1/system/update/check", {
        method: "POST",
        headers: { origin: `https://${new URL(managementBase).hostname}:1` },
      }),
      403,
      "CROSS_ORIGIN",
    );
    expectError(
      await request(managementBase, "/api/v1/system/update/check", {
        method: "POST",
        headers: { origin: "http://evil.example" },
      }),
      403,
      "CROSS_ORIGIN",
    );
    const system = await send<{
      health: { sample: { disk: { path: string } }; history: unknown[] };
    }>(managementBase, "/api/v1/system/health");
    expect(system.body.health.sample.disk.path).toBe(dataDir);
    expect(system.body.health.history.length).toBeGreaterThan(0);
    expectError(
      await send(managementBase, "/api/v1/system/health", "POST"),
      405,
      "METHOD_NOT_ALLOWED",
    );
    expectError(
      await send(managementBase, "/api/v1/apps", "POST"),
      400,
      "EMPTY_BODY",
    );
    expectError(
      await request(managementBase, "/api/v1/apps", {
        method: "POST",
        body: "{",
      }),
      400,
      "INVALID_JSON",
    );
    expectError(await send(managementBase, "/api/v1/nope"), 404, "NOT_FOUND");
  });

  test("inspects a repository for app creation", async () => {
    const inspected = await send<{
      repo: { owner: string; repo: string; defaultBranch: string } | null;
      template: { file: string } | null;
      signals: { vite: boolean; nitro: boolean } | null;
      reason: string | null;
    }>(managementBase, "/api/v1/apps/inspect-repo", "POST", {
      repoUrl: "https://github.com/acme/api",
    });
    expect(inspected.status).toBe(200);
    expect(inspected.body).toMatchObject({
      repo: { owner: "acme", repo: "api", defaultBranch: "main" },
      template: { file: ".env.example" },
      signals: { vite: false, nitro: false },
      reason: null,
    });
  });

  test("creates, updates, lists and deletes apps", async () => {
    appCounter += 1;
    const name = `app-${appCounter}`;
    const created = await send<AppResponse>(
      managementBase,
      "/api/v1/apps",
      "POST",
      {
        name,
        repoUrl: "https://github.com/acme/api.git",
        rootDirectory: "./apps/api/",
      },
    );
    expect(created.status).toBe(201);
    const app = created.body.app;
    expect(app).toMatchObject({
      name,
      repoUrl: "https://github.com/acme/api",
      rootDirectory: "apps/api",
      artifactMode: "source",
      deployMode: "push",
    });
    expect(app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect(
      (await send<AppResponse>(managementBase, `/api/v1/apps/${app.id}`)).body
        .app.id,
    ).toBe(app.id);
    const updated = await send<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      "PUT",
      {
        outputDirectory: "build/client",
        entry: "server.ts",
        artifactMode: "bundle",
        deployMode: "ci",
      },
    );
    expect(updated.body.app).toMatchObject({
      outputDirectory: "build/client",
      entry: "server.ts",
      artifactMode: "bundle",
      deployMode: "ci",
    });
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}`, "PUT", {
        deployMode: "manual",
      }),
      400,
      "INVALID_DEPLOY_MODE",
    );
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}`, "PUT", {
        outputDirectory: "/dist",
      }),
      400,
      "INVALID_OUTPUT_DIRECTORY",
    );
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}`, "PUT", {
        artifactMode: "native",
      }),
      400,
      "INVALID_ARTIFACT_MODE",
    );
    appCounter += 1;
    const ciName = `app-${appCounter}`;
    expectError(
      await send(managementBase, "/api/v1/apps", "POST", {
        name: ciName,
        repoUrl: "https://github.com/acme/ci",
        deployMode: "manual",
      }),
      400,
      "INVALID_DEPLOY_MODE",
    );
    const fromCi = await send<AppResponse>(
      managementBase,
      "/api/v1/apps",
      "POST",
      {
        name: ciName,
        repoUrl: "https://github.com/acme/ci",
        deployMode: "ci",
      },
    );
    expect(fromCi.status).toBe(201);
    expect(fromCi.body.app.deployMode).toBe("ci");
    const list = await send<{ apps: AppWithEnvironments[] }>(
      managementBase,
      "/api/v1/apps",
    );
    expect(list.body.apps.some((item) => item.id === app.id)).toBe(true);

    const template = await send<{ template: unknown }>(
      managementBase,
      `/api/v1/apps/${app.id}/env-template`,
    );
    expect(template.status).toBe(200);
    expect(template.body.template).toBeNull();
    core.envTemplates.record(app.id, {
      file: ".env.example",
      keys: [{ key: "EXAMPLE_KEY", defaultValue: "1", optional: false }],
      detectedAt: "2026-01-01T00:00:00.000Z",
      gitSha: null,
    });
    const savedTemplate = await send<{
      template: { file: string; keys: Array<{ key: string }> };
    }>(managementBase, `/api/v1/apps/${app.id}/env-template`);
    expect(savedTemplate.body.template).toMatchObject({
      file: ".env.example",
      keys: [{ key: "EXAMPLE_KEY" }],
    });
    const scanned = await send<{
      template: {
        file: string;
        keys: Array<{
          key: string;
          defaultValue: string | null;
          optional: boolean;
        }>;
      } | null;
      reason: string | null;
    }>(managementBase, "/api/v1/apps/env-template/scan", "POST", {
      repoUrl: "https://github.com/acme/api",
    });
    expect(scanned.status).toBe(200);
    expect(scanned.body.reason).toBeNull();
    expect(scanned.body.template?.keys).toEqual([
      { key: "EXAMPLE_KEY", defaultValue: "1", optional: false },
    ]);
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}/env-template`, "POST"),
      405,
      "METHOD_NOT_ALLOWED",
    );

    const dir = join(dataDir, "apps", name);
    mkdirSync(dir, { recursive: true });
    expect(
      (await send(managementBase, `/api/v1/apps/${app.id}`, "DELETE")).status,
    ).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}`),
      404,
      "APP_NOT_FOUND",
    );
  });

  test("creates an app with env vars and rolls back on invalid env", async () => {
    appCounter += 1;
    const name = `app-env-${appCounter}`;
    const created = await send<AppResponse>(
      managementBase,
      "/api/v1/apps",
      "POST",
      {
        name,
        repoUrl: "https://github.com/acme/api",
        env: {
          staging: [{ key: "API_KEY", value: "secret" }],
          production: [{ key: "API_KEY", value: "prod-secret" }],
        },
      },
    );
    expect(created.status).toBe(201);
    const app = created.body.app;
    const env = await send<{
      env: {
        staging: Array<{ key: string; value: string }>;
        production: Array<{ key: string; value: string }>;
      };
    }>(managementBase, `/api/v1/apps/${app.id}/env`);
    expect(env.body.env.staging).toEqual([{ key: "API_KEY", value: "secret" }]);
    expect(env.body.env.production).toEqual([
      { key: "API_KEY", value: "prod-secret" },
    ]);

    appCounter += 1;
    const badName = `app-bad-env-${appCounter}`;
    expectError(
      await send(managementBase, "/api/v1/apps", "POST", {
        name: badName,
        repoUrl: "https://github.com/acme/api",
        env: { staging: [{ key: "PORT", value: "3000" }] },
      }),
      400,
      "RESERVED_ENV_KEY",
    );
    const apps = await send<{ apps: AppWithEnvironments[] }>(
      managementBase,
      "/api/v1/apps",
    );
    expect(apps.body.apps.some((item) => item.name === badName)).toBe(false);
    expectError(
      await send(managementBase, "/api/v1/apps", "POST", {
        name: `app-bad-env-${appCounter + 1}`,
        repoUrl: "https://github.com/acme/api",
        env: { staging: "not-a-list" },
      }),
      400,
      "INVALID_ENV_VARS",
    );
    expect(
      (await send(managementBase, `/api/v1/apps/${app.id}`, "DELETE")).status,
    ).toBe(204);
  });

  test("refuses env changes and restores while a deploy is active", async () => {
    const app = await createApp();
    const staging = await send<{ snapshot: { id: string } }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      "POST",
      { environment: "staging" },
    );
    const production = await send<{ snapshot: { id: string } }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      "POST",
    );
    core.queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/environments/staging/env`,
        "PUT",
        { vars: [] },
      ),
      409,
      "DEPLOY_IN_PROGRESS",
    );
    expect(
      (
        await send(
          managementBase,
          `/api/v1/apps/${app.id}/environments/production/env`,
          "PUT",
          { vars: [] },
        )
      ).status,
    ).toBe(200);
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/snapshots/${staging.body.snapshot.id}/restore`,
        "POST",
      ),
      409,
      "DEPLOY_IN_PROGRESS",
    );
    expect(
      (
        await send(
          managementBase,
          `/api/v1/apps/${app.id}/snapshots/${production.body.snapshot.id}/restore`,
          "POST",
        )
      ).status,
    ).toBe(200);
  });

  test("creates, lists and revokes deploy tokens", async () => {
    const app = await createApp();
    const created = await createToken(app);
    expect(created.deployToken).toMatchObject({
      label: "CI",
      refPrefix: "refs/heads/main",
    });
    expect(created.token).toContain(".");
    const list = await send<{ deployTokens: Array<{ id: string }> }>(
      managementBase,
      `/api/v1/apps/${app.id}/deploy-tokens`,
    );
    expect(list.body.deployTokens).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.token);
    const revoked = await send<{ deployToken: { revokedAt: string | null } }>(
      managementBase,
      `/api/v1/deploy-tokens/${created.deployToken.id}`,
      "DELETE",
    );
    expect(revoked.body.deployToken.revokedAt).not.toBeNull();
    expectError(await enqueueViaApi(app, created.token), 401, "INVALID_TOKEN");
  });

  test("queues manual deploys and returns logs and the feed", async () => {
    const app = await createApp();
    const created = await send<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/deployments`,
      "POST",
      { ref: "refs/tags/v1.2.3", sha: SHA_A },
    );
    expect(created.status).toBe(202);
    const deployment = created.body.deployment;
    expect(deployment).toMatchObject({
      trigger: "dashboard",
      status: "queued",
      environment: "production",
      ref: "refs/tags/v1.2.3",
    });
    const list = await send<{ deployments: Deployment[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/deployments?environment=production`,
    );
    expect(list.body.deployments.map((item) => item.id)).toEqual([
      deployment.id,
    ]);
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/deployments?environment=preview`,
      ),
      400,
      "INVALID_ENVIRONMENT",
    );
    core.logs.append(deployment.id, "first line");
    const logs = await send<{ lines: string[] }>(
      managementBase,
      `/api/v1/deployments/${deployment.id}/logs`,
    );
    expect(logs.body.lines).toEqual(["first line"]);
    const all = await send<{ deployments: Deployment[] }>(
      managementBase,
      "/api/v1/deployments",
    );
    expect(all.body.deployments.some((item) => item.id === deployment.id)).toBe(
      true,
    );
    expectError(
      await send(managementBase, "/api/v1/deployments/missing"),
      404,
      "DEPLOYMENT_NOT_FOUND",
    );
  });

  test("lists versions, promotes and rolls back releases", async () => {
    const app = await createApp();
    const createRelease = (sha: string) =>
      core.releases.create({
        appId: app.id,
        gitSha: sha,
        gitRef: "refs/heads/main",
        bunVersion: process.versions.bun,
        artifactPath: `/tmp/${sha}.aot`,
        artifactKind: "aot",
        startScript: false,
        artifactBytes: 100,
      });
    const first = createRelease(SHA_A);
    const second = createRelease(SHA_B);
    for (const release of [first, second]) {
      const staging = core.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: release.gitRef,
        sha: release.gitSha,
        trigger: "dashboard",
        releaseId: release.id,
      });
      await runQueueUntilLive(staging.id);
      const promoted = await send<DeploymentResponse>(
        managementBase,
        `/api/v1/apps/${app.id}/promote`,
        "POST",
        { releaseId: release.id },
      );
      expect(promoted.status).toBe(202);
      await runQueueUntilLive(promoted.body.deployment.id);
    }
    const versions = await send<{
      versions: Array<{
        id: string;
        productionCurrent: boolean;
        artifactKind: string;
      }>;
    }>(managementBase, `/api/v1/apps/${app.id}/versions`);
    expect(
      versions.body.versions.find((item) => item.id === second.id),
    ).toMatchObject({ productionCurrent: true, artifactKind: "aot" });

    const rollback = await send<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      "POST",
      { releaseId: first.id },
    );
    expect(rollback.body.deployment.trigger).toBe("rollback");
    await runQueueUntilLive(rollback.body.deployment.id);
    expect(core.apps.findEnvironment(app.id, "production")?.releaseId).toBe(
      first.id,
    );

    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}/promote`, "POST", {
        releaseId: first.id,
      }),
      409,
      "RELEASE_ALREADY_LIVE",
    );
  });
});

describe("deploy API", () => {
  test("authenticates, enforces token scope and reports deployment status", async () => {
    const app = await createApp();
    const { token } = await createToken(app);
    const otherApp = await createApp();
    const otherCreated = await createToken(otherApp);

    expectError(
      await send(deployBase, "/api/v1/deploy", "POST", {
        app: app.name,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SHA_A,
      }),
      401,
      "UNAUTHORIZED",
    );
    expectError(
      await request(deployBase, "/api/v1/deploy", {
        method: "POST",
        headers: { authorization: "Bearer nope" },
        body: JSON.stringify({
          app: app.name,
          environment: "staging",
          ref: "refs/heads/main",
          sha: SHA_A,
        }),
      }),
      401,
      "INVALID_TOKEN",
    );
    expectError(
      await enqueueViaApi(app, token, { ref: "refs/heads/feature" }),
      403,
      "TOKEN_REF_FORBIDDEN",
    );
    expectError(
      await enqueueViaApi(app, otherCreated.token),
      403,
      "TOKEN_SCOPE_MISMATCH",
    );
    expectError(
      await enqueueViaApi(app, token, { environment: "production" }),
      400,
      "TOKEN_STAGING_ONLY",
    );

    const enqueued = await enqueueViaApi(app, token);
    expect(enqueued.status).toBe(202);
    const deployment = enqueued.body.deployment;
    expect(deployment).toMatchObject({
      appId: app.id,
      environment: "staging",
      trigger: "api",
      status: "queued",
    });
    const status = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${deployment.id}`,
      { headers: bearer(token) },
    );
    expect(status.body.deployment.id).toBe(deployment.id);
    expectError(
      await request(deployBase, `/api/v1/deployments/${deployment.id}`, {
        headers: bearer(otherCreated.token),
      }),
      404,
      "DEPLOYMENT_NOT_FOUND",
    );
    expectError(
      await send(deployBase, `/api/v1/deployments/${deployment.id}`),
      401,
      "UNAUTHORIZED",
    );
    await runQueueUntilLive(deployment.id);
    const live = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${deployment.id}`,
      { headers: bearer(token) },
    );
    expect(live.body.deployment.status).toBe("live");
    expectError(
      await enqueueViaApi(app, token, { sha: "abc" }),
      400,
      "INVALID_SHA",
    );
  });
});

describe("Env API", () => {
  test("reads and saves env vars per environment", async () => {
    const app = await createApp();
    const empty = await send<{
      env: { staging: unknown[]; production: unknown[] };
    }>(managementBase, `/api/v1/apps/${app.id}/env`);
    expect(empty.body.env).toEqual({ staging: [], production: [] });
    const saved = await send<{
      vars: Array<{ key: string; value: string }>;
      applied: boolean;
    }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/env`,
      "PUT",
      {
        vars: [
          { key: "LOG_LEVEL", value: "debug" },
          { key: "API_KEY", value: "value-1" },
        ],
      },
    );
    expect(saved.body.applied).toBe(false);
    expect(saved.body.vars).toEqual([
      { key: "API_KEY", value: "value-1" },
      { key: "LOG_LEVEL", value: "debug" },
    ]);
    const env = await send<{
      env: { staging: unknown; production: unknown };
    }>(managementBase, `/api/v1/apps/${app.id}/env`);
    expect(env.body.env.staging).toEqual(saved.body.vars);
    expect(env.body.env.production).toEqual([]);
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/environments/staging/env`,
        "PUT",
        { vars: [{ key: "PORT", value: "1234" }] },
      ),
      400,
      "RESERVED_ENV_KEY",
    );
  });
});

describe("Snapshots API", () => {
  test("takes, lists, drills and restores data snapshots", async () => {
    const app = await createApp();
    const empty = await send<{ snapshots: unknown[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
    );
    expect(empty.body.snapshots).toEqual([]);
    const dir = join(dataDir, "apps", app.name, "data", "production");
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "app.db"), { create: true });
    db.run("CREATE TABLE notes (text TEXT NOT NULL)");
    db.run("INSERT INTO notes (text) VALUES ('first')");
    db.close();

    const created = await send<{
      snapshot: {
        id: string;
        environment: string;
        reason: string;
        files: Array<{ path: string }>;
      };
    }>(managementBase, `/api/v1/apps/${app.id}/snapshots`, "POST");
    expect(created.status).toBe(201);
    expect(created.body.snapshot).toMatchObject({
      environment: "production",
      reason: "manual",
    });
    expect(created.body.snapshot.files.map((file) => file.path)).toEqual([
      "app.db",
    ]);
    const staging = await send<{ snapshot: { id: string } }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      "POST",
      { environment: "staging" },
    );
    expect(staging.body.snapshot).toMatchObject({ environment: "staging" });
    const listed = await send<{ snapshots: Array<{ id: string }> }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
    );
    expect(listed.body.snapshots.map((item) => item.id)).toEqual([
      staging.body.snapshot.id,
      created.body.snapshot.id,
    ]);
    const drill = await send<{
      drill: { files: Array<{ path: string; tables: number }> };
    }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${created.body.snapshot.id}/drill`,
      "POST",
    );
    expect(drill.body.drill.files[0]).toMatchObject({
      path: "app.db",
      tables: 1,
    });
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/snapshots/${created.body.snapshot.id}/upload`,
        "POST",
      ),
      409,
      "STORAGE_NOT_CONFIGURED",
    );
    const restored = await send<{
      snapshot: { id: string };
      restarted: string[];
    }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${created.body.snapshot.id}/restore`,
      "POST",
    );
    expect(restored.body.snapshot.id).toBe(created.body.snapshot.id);
    expect(restored.body.restarted).toEqual([]);
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/snapshots/missing/restore`,
        "POST",
      ),
      404,
      "SNAPSHOT_NOT_FOUND",
    );
  });
});

describe("Notifications API", () => {
  test("reports status, validates URLs and configures webhooks", async () => {
    const initial = await send<{ notifications: unknown }>(
      managementBase,
      "/api/v1/notifications",
    );
    expect(initial.body.notifications).toEqual({
      webhookUrl: null,
      provider: null,
    });
    expectError(
      await send(managementBase, "/api/v1/notifications", "PUT", {
        webhookUrl: "ftp://example.org",
      }),
      400,
      "INVALID_NOTIFICATION_URL",
    );
    expectError(
      await send(managementBase, "/api/v1/notifications/test", "POST"),
      409,
      "NOTIFICATIONS_NOT_CONFIGURED",
    );
    const json = await send<{ notifications: { provider: string } }>(
      managementBase,
      "/api/v1/notifications",
      "PUT",
      { webhookUrl: "https://hooks.example.org/abc" },
    );
    expect(json.body.notifications.provider).toBe("json");
    const cleared = await send<{ notifications: unknown }>(
      managementBase,
      "/api/v1/notifications",
      "PUT",
      { webhookUrl: null },
    );
    expect(cleared.body.notifications).toEqual({
      webhookUrl: null,
      provider: null,
    });
  });
});

describe("Agent backups, runtimes and domains API", () => {
  test("lists, creates and removes agent backups", async () => {
    const empty = await send<{ backups: unknown[] }>(
      managementBase,
      "/api/v1/agent-backups",
    );
    expect(empty.body.backups).toEqual([]);
    const created = await send<{
      backup: { id: string; reason: string; dbBytes: number };
    }>(managementBase, "/api/v1/agent-backups", "POST");
    expect(created.status).toBe(201);
    expect(created.body.backup).toMatchObject({ reason: "manual" });
    expect(created.body.backup.dbBytes).toBeGreaterThan(0);
    expect(
      (
        await send(
          managementBase,
          `/api/v1/agent-backups/${created.body.backup.id}`,
          "DELETE",
        )
      ).status,
    ).toBe(204);
    expectError(
      await send(
        managementBase,
        `/api/v1/agent-backups/${created.body.backup.id}`,
        "DELETE",
      ),
      404,
      "AGENT_BACKUP_NOT_FOUND",
    );
  });

  test("lists runtimes and rejects bad versions and in-use removal", async () => {
    const list = await send<{ runtimes: Array<{ version: string }> }>(
      managementBase,
      "/api/v1/runtimes",
    );
    expect(list.body.runtimes).toContainEqual(
      expect.objectContaining({ version: process.versions.bun, base: true }),
    );
    expectError(
      await send(managementBase, "/api/v1/runtimes", "POST", {
        version: "nope",
      }),
      400,
      "INVALID_BUN_VERSION",
    );
    expectError(
      await send(managementBase, "/api/v1/runtimes/9.9.9/rebuild", "POST"),
      404,
      "RUNTIME_NOT_FOUND",
    );
    expectError(
      await send(
        managementBase,
        `/api/v1/runtimes/${process.versions.bun}`,
        "DELETE",
      ),
      409,
      "RUNTIME_IN_USE",
    );
  });

  test("lists custom domains and renames app environment subdomains", async () => {
    const app = await createApp();
    const empty = await send<{ domains: unknown[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/domains`,
    );
    expect(empty.body.domains).toEqual([]);
    expectError(
      await send(managementBase, `/api/v1/apps/${app.id}/domains`, "POST", {
        environment: "staging",
        hostname: "api.other.org",
      }),
      409,
      "CLOUDFLARE_NOT_CONNECTED",
    );
    expectError(
      await send(managementBase, "/api/v1/cloudflare/dashboard-access", "PUT", {
        enabled: true,
      }),
      409,
      "CLOUDFLARE_NOT_CONNECTED",
    );
    expectError(
      await send(managementBase, "/api/v1/cloudflare/dashboard-access", "GET"),
      405,
      "METHOD_NOT_ALLOWED",
    );
    expectError(
      await send(
        managementBase,
        "/api/v1/cloudflare/dashboard-access/subdomain",
        "PUT",
        { subdomain: "studio" },
      ),
      409,
      "CLOUDFLARE_NOT_CONNECTED",
    );
    expectError(
      await send(
        managementBase,
        "/api/v1/cloudflare/dashboard-access/subdomain",
        "GET",
      ),
      405,
      "METHOD_NOT_ALLOWED",
    );
    expectError(
      await send(managementBase, "/api/v1/domains/missing", "DELETE"),
      404,
      "CUSTOM_DOMAIN_NOT_FOUND",
    );

    const saved = await send<{
      environment: { name: string; subdomain: string | null };
    }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/subdomain`,
      "PUT",
      { subdomain: " WWW " },
    );
    expect(saved.body.environment).toMatchObject({
      name: "production",
      subdomain: "www",
    });
    const listed = await send<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
    );
    expect(
      listed.body.app.environments.find((env) => env.name === "production")
        ?.subdomain,
    ).toBe("www");
    const reset = await send<{ environment: { subdomain: string | null } }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/subdomain`,
      "PUT",
      { subdomain: null },
    );
    expect(reset.body.environment.subdomain).toBeNull();
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/environments/production/subdomain`,
        "PUT",
        { subdomain: "bad domain" },
      ),
      400,
      "INVALID_SUBDOMAIN",
    );
  });
});

describe("SSE logs API", () => {
  test("streams deploy logs until the deploy finishes and resumes with Last-Event-ID", async () => {
    const app = await createApp();
    const created = await send<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/deployments`,
      "POST",
      { ref: "refs/heads/main", sha: SHA_A },
    );
    const deployment = created.body.deployment;
    core.logs.append(deployment.id, "first line");
    core.logs.append(deployment.id, "second line");
    const response = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
    );
    expect(response.headers.get("content-type") ?? "").toContain(
      "text/event-stream",
    );
    let text = "";
    let done = false;
    const consuming = response.text().then((value) => {
      text = value;
      done = true;
    });
    core.logs.append(deployment.id, "third line");
    await Bun.sleep(20);
    expect(done).toBe(false);
    await runQueueUntilLive(deployment.id);
    await consuming;
    expect(text).toContain("first line");
    expect([...text.matchAll(/^id: (\d+)$/gm)]).toHaveLength(3);

    const replay = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
    );
    const ids = [...(await replay.text()).matchAll(/^id: (\d+)$/gm)].map(
      (match) => match[1]!,
    );
    expect(ids).toHaveLength(3);
    const resumed = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
      { headers: { "last-event-id": ids[0]! } },
    );
    const resumedText = await resumed.text();
    expect(resumedText).not.toContain("first line");
    expect(resumedText).toContain("second line");
  });

  test("lists and streams running app logs and follows the active production colour", async () => {
    const app = await createApp();
    const target: RuntimeLogTarget = {
      appId: app.id,
      appName: app.name,
      environment: "staging",
    };
    core.runtimeLogs.append(target, "first runtime line");
    const listed = await send<{ lines: string[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/logs`,
    );
    expect(listed.body.lines).toEqual(["first runtime line"]);
    const response = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/staging/logs/stream`,
    );
    const sse: SseAccumulator = {
      reader: response.body!.getReader(),
      text: "",
    };
    await readSseUntil(sse, "first runtime line");
    core.runtimeLogs.append(target, "second runtime line");
    await readSseUntil(sse, "second runtime line");

    const blue: RuntimeLogTarget = {
      ...target,
      environment: "production",
      slot: "blue",
    };
    const green: RuntimeLogTarget = { ...blue, slot: "green" };
    core.runtimeLogs.append(blue, "blue line");
    core.runtimeLogs.append(green, "green startup line");
    const productionResponse = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/production/logs/stream`,
    );
    const productionSse: SseAccumulator = {
      reader: productionResponse.body!.getReader(),
      text: "",
    };
    await readSseUntil(productionSse, "blue line");
    core.apps.recordProductionColor(app.id, {
      activeColor: "green",
      releaseId: null,
      blueReleaseId: null,
      greenReleaseId: null,
    });
    await readSseUntil(productionSse, "--- switched production to green ---");
    expect(productionSse.text).toContain("green startup line");
    core.runtimeLogs.append(green, "green live line");
    core.runtimeLogs.append(blue, "blue after flip");
    await readSseUntil(productionSse, "green live line");
    expect(productionSse.text).not.toContain("blue after flip");

    await send(managementBase, `/api/v1/apps/${app.id}`, "DELETE");
    await readSseToEnd(sse);
    await readSseToEnd(productionSse);
    expect(sse.text).toContain("second runtime line");
    expectError(
      await send(
        managementBase,
        `/api/v1/apps/${app.id}/environments/staging/logs`,
      ),
      404,
      "APP_NOT_FOUND",
    );
  });
});

describe("sseResponse", () => {
  test("stops the source on cancel and pulls one event at a time", async () => {
    let closed = false;
    let produced = 0;
    async function* events() {
      try {
        for (let index = 0; index < 5; index++) {
          produced += 1;
          yield { id: index + 1, line: `line-${index}` };
        }
        await Bun.sleep(10);
      } finally {
        closed = true;
      }
    }
    const response = sseResponse(events());
    await Bun.sleep(10);
    expect(produced).toBe(1);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await Bun.sleep(10);
    expect(produced).toBe(2);
    await reader.cancel();
    expect(closed).toBe(true);
  });
});
