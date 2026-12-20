import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentBackupInfo,
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  CustomDomainInfo,
  Deployment,
  DeployTokenMeta,
  Environment,
  EnvVar,
  NotificationStatus,
  RuntimeInfo,
  SnapshotDrillResult,
  SnapshotInfo,
  SnapshotRestoreResult,
  VersionInfo,
} from "@bunstation/shared";
import { startTestStation, type TestStation } from "./helpers.ts";
import type { RuntimeLogTarget } from "../src/services/runtime-logs.ts";
import { sseResponse } from "../src/lib/http.ts";

interface AppResponse {
  app: AppWithEnvironments;
}
interface AppsResponse {
  apps: AppWithEnvironments[];
}
interface TokenCreatedResponse {
  token: string;
  deployToken: DeployTokenMeta;
}
interface TokensResponse {
  deployTokens: DeployTokenMeta[];
}
interface DeploymentResponse {
  deployment: Deployment;
}
interface DeploymentsResponse {
  deployments: Deployment[];
}
interface ErrorResponse {
  error: { code: string; message: string };
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

let station: TestStation;
let core: TestStation["core"];
let managementBase: string;
let deployBase: string;
let appCounter = 0;
let snapshotDataDir: string;

beforeAll(async () => {
  station = await startTestStation({ core: { snapshotRetention: 3 } });
  core = station.core;
  managementBase = station.managementBase;
  deployBase = station.deployBase;
  snapshotDataDir = station.dataDir;
});

afterAll(async () => {
  await station.close();
});

function nextAppName(): string {
  appCounter += 1;
  return `app-${appCounter}`;
}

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
  const body = (text === "" ? null : JSON.parse(text)) as T;
  return { status: response.status, body };
}

async function createApp(
  name = nextAppName(),
  repoUrl = "https://github.com/acme/api",
): Promise<AppWithEnvironments> {
  const created = await request<AppResponse>(managementBase, "/api/v1/apps", {
    method: "POST",
    body: JSON.stringify({ name, repoUrl }),
  });
  expect(created.status).toBe(201);
  return created.body.app;
}

async function createToken(
  app: AppWithEnvironments,
  body: Record<string, unknown> = {},
): Promise<TokenCreatedResponse> {
  const created = await request<TokenCreatedResponse>(
    managementBase,
    `/api/v1/apps/${app.id}/deploy-tokens`,
    { method: "POST", body: JSON.stringify(body) },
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
    const didWork = await core.queue.processNext();
    if (!didWork) break;
  }
  expect(core.queue.getDeployment(deploymentId)?.status).toBe("live");
}

async function enqueueViaApi<T = DeploymentResponse>(
  app: AppWithEnvironments,
  token: string,
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; body: T }> {
  return request<T>(deployBase, "/api/v1/deploy", {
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
  test("health and meta respond on loopback", async () => {
    const health = await request<{
      ok: boolean;
      name: string;
      version: string;
    }>(managementBase, "/api/v1/health");
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    expect(health.body.name).toBe("bunstation");

    const meta = await request<{
      bunVersion: string;
      execPath: string;
      dataDir: string;
    }>(managementBase, "/api/v1/meta");
    expect(meta.status).toBe(200);
    expect(meta.body.bunVersion).toBe(process.versions.bun);
    expect(meta.body.dataDir).toBe(":memory:");
  });

  test("reports VPS health from GET /system/health", async () => {
    const health = await request<{
      health: {
        sample: {
          cpu: { cores: number; usagePercent: number };
          memory: { totalBytes: number; percent: number };
          disk: { path: string; totalBytes: number; percent: number };
        };
        history: Array<{ at: string; cpuPercent: number }>;
      };
    }>(managementBase, "/api/v1/system/health");
    expect(health.status).toBe(200);
    expect(health.body.health.sample.cpu.cores).toBeGreaterThan(0);
    expect(health.body.health.sample.cpu.usagePercent).toBeGreaterThanOrEqual(
      0,
    );
    expect(health.body.health.sample.memory.totalBytes).toBeGreaterThan(0);
    expect(health.body.health.sample.disk.path).toBe(snapshotDataDir);
    expect(health.body.health.sample.disk.totalBytes).toBeGreaterThan(0);
    expect(health.body.health.history.length).toBeGreaterThan(0);

    const wrongMethod = await request<ErrorResponse>(
      managementBase,
      "/api/v1/system/health",
      { method: "POST" },
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.body.error.code).toBe("METHOD_NOT_ALLOWED");
  });

  test("creates, reads, lists and deletes apps", async () => {
    const name = nextAppName();
    const created = await request<AppResponse>(managementBase, "/api/v1/apps", {
      method: "POST",
      body: JSON.stringify({
        name,
        repoUrl: "https://github.com/acme/api.git",
        rootDirectory: "./apps/api/",
      }),
    });
    expect(created.status).toBe(201);
    const app = created.body.app;
    expect(app.name).toBe(name);
    expect(app.repoUrl).toBe("https://github.com/acme/api");
    expect(app.rootDirectory).toBe("apps/api");
    expect(app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);

    const got = await request<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
    );
    expect(got.status).toBe(200);
    expect(got.body.app.id).toBe(app.id);

    const updated = await request<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ outputDirectory: "build/client" }),
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.body.app.outputDirectory).toBe("build/client");
    expect(updated.body.app.rootDirectory).toBe("apps/api");

    const cleared = await request<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ outputDirectory: null, entry: "server.ts" }),
      },
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.app.outputDirectory).toBeNull();
    expect(cleared.body.app.entry).toBe("server.ts");

    const badUpdate = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ outputDirectory: "/dist" }),
      },
    );
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.body.error.code).toBe("INVALID_OUTPUT_DIRECTORY");

    const missingUpdate = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing-app",
      { method: "PUT", body: JSON.stringify({ healthPath: "/health" }) },
    );
    expect(missingUpdate.status).toBe(404);
    expect(missingUpdate.body.error.code).toBe("APP_NOT_FOUND");

    const list = await request<AppsResponse>(managementBase, "/api/v1/apps");
    expect(list.status).toBe(200);
    expect(list.body.apps.some((item) => item.id === app.id)).toBe(true);

    const duplicate = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps",
      {
        method: "POST",
        body: JSON.stringify({
          name,
          repoUrl: "https://github.com/acme/other",
        }),
      },
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("APP_EXISTS");

    const invalid = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps",
      {
        method: "POST",
        body: JSON.stringify({
          name: "Invalid Name",
          repoUrl: "https://github.com/acme/other",
        }),
      },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_APP_NAME");

    const appDir = join(snapshotDataDir, "apps", name);
    mkdirSync(join(appDir, "data", "production"), { recursive: true });
    writeFileSync(join(appDir, "data", "production", "app.db"), "kept");
    mkdirSync(join(appDir, "snapshots", "old-snapshot"), { recursive: true });

    const deleted = await request<null>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(204);
    expect(existsSync(appDir)).toBe(false);

    const missing = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("APP_NOT_FOUND");
  });

  test("refuses env changes and restores while a deploy is active", async () => {
    const app = await createApp();
    const created = await request<{ snapshot: SnapshotInfo }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      { method: "POST", body: JSON.stringify({ environment: "staging" }) },
    );
    expect(created.status).toBe(201);
    const productionSnapshot = await request<{ snapshot: SnapshotInfo }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      { method: "POST" },
    );
    expect(productionSnapshot.status).toBe(201);
    core.queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    const blocked = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/env`,
      { method: "PUT", body: JSON.stringify({ vars: [] }) },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("DEPLOY_IN_PROGRESS");

    const allowed = await request<{ vars: EnvVar[]; applied: boolean }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/env`,
      { method: "PUT", body: JSON.stringify({ vars: [] }) },
    );
    expect(allowed.status).toBe(200);

    const blockedRestore = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${created.body.snapshot.id}/restore`,
      { method: "POST" },
    );
    expect(blockedRestore.status).toBe(409);
    expect(blockedRestore.body.error.code).toBe("DEPLOY_IN_PROGRESS");

    const allowedRestore = await request<SnapshotRestoreResult>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${productionSnapshot.body.snapshot.id}/restore`,
      { method: "POST" },
    );
    expect(allowedRestore.status).toBe(200);
  });

  test("rejects bad request bodies and unknown routes", async () => {
    const noBody = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps",
      { method: "POST" },
    );
    expect(noBody.status).toBe(400);
    expect(noBody.body.error.code).toBe("EMPTY_BODY");

    const badJson = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps",
      { method: "POST", body: "{" },
    );
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe("INVALID_JSON");

    const wrongMethod = await request<ErrorResponse>(
      managementBase,
      "/api/v1/health",
      { method: "PUT" },
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.body.error.code).toBe("METHOD_NOT_ALLOWED");

    const notFound = await request<ErrorResponse>(
      managementBase,
      "/api/v1/nope",
    );
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe("NOT_FOUND");
  });

  test("creates, lists and revokes deploy tokens", async () => {
    const app = await createApp();
    const created = await createToken(app, {
      label: "CI",
    });
    expect(created.deployToken.label).toBe("CI");
    expect(created.deployToken.refPrefix).toBe("refs/heads/main");
    expect(created.token).toContain(".");

    const list = await request<TokensResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/deploy-tokens`,
    );
    expect(list.status).toBe(200);
    expect(list.body.deployTokens).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.token);

    const invalidPrefix = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/deploy-tokens`,
      { method: "POST", body: JSON.stringify({ refPrefix: "main" }) },
    );
    expect(invalidPrefix.status).toBe(400);
    expect(invalidPrefix.body.error.code).toBe("INVALID_REF_PREFIX");

    const revoked = await request<{ deployToken: DeployTokenMeta }>(
      managementBase,
      `/api/v1/deploy-tokens/${created.deployToken.id}`,
      { method: "DELETE" },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.deployToken.revokedAt).not.toBeNull();

    const afterRevoke = await enqueueViaApi<ErrorResponse>(app, created.token);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.error.code).toBe("INVALID_TOKEN");

    const missing = await request<ErrorResponse>(
      managementBase,
      "/api/v1/deploy-tokens/missing",
      { method: "DELETE" },
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("TOKEN_NOT_FOUND");
  });

  test("manual deploy, list and deployment lookup", async () => {
    const app = await createApp();
    const created = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/deployments`,
      {
        method: "POST",
        body: JSON.stringify({
          ref: "refs/tags/v1.2.3",
          sha: SHA_A,
        }),
      },
    );
    expect(created.status).toBe(202);
    const deployment = created.body.deployment;
    expect(deployment.trigger).toBe("dashboard");
    expect(deployment.status).toBe("queued");
    expect(deployment.environment).toBe("production");

    const prodList = await request<DeploymentsResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/deployments?environment=production`,
    );
    expect(prodList.status).toBe(200);
    expect(prodList.body.deployments).toHaveLength(1);
    expect(prodList.body.deployments[0]?.id).toBe(deployment.id);

    const stagingList = await request<DeploymentsResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/deployments?environment=staging`,
    );
    expect(stagingList.status).toBe(200);
    expect(stagingList.body.deployments).toHaveLength(0);

    const badEnv = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/deployments?environment=preview`,
    );
    expect(badEnv.status).toBe(400);
    expect(badEnv.body.error.code).toBe("INVALID_ENVIRONMENT");

    const got = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/deployments/${deployment.id}`,
    );
    expect(got.status).toBe(200);
    expect(got.body.deployment.id).toBe(deployment.id);

    const missingDeploy = await request<ErrorResponse>(
      managementBase,
      "/api/v1/deployments/missing",
    );
    expect(missingDeploy.status).toBe(404);
    expect(missingDeploy.body.error.code).toBe("DEPLOYMENT_NOT_FOUND");

    const missingApp = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing/deployments",
    );
    expect(missingApp.status).toBe(404);
    expect(missingApp.body.error.code).toBe("APP_NOT_FOUND");

    await runQueueUntilLive(deployment.id);
  });

  test("reports Cloudflare as disconnected initially", async () => {
    const response = await request<{ cloudflare: CloudflareStatus }>(
      managementBase,
      "/api/v1/cloudflare",
    );
    expect(response.status).toBe(200);
    expect(response.body.cloudflare.connected).toBe(false);
    expect(response.body.cloudflare.hostnames).toEqual([]);
    expect(response.body.cloudflare.cloudflaredRunning).toBe(false);
  });

  test("returns deploy logs and a global deployment feed", async () => {
    const app = await createApp();
    const created = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/deployments`,
      {
        method: "POST",
        body: JSON.stringify({
          ref: "refs/heads/main",
          sha: SHA_A,
        }),
      },
    );
    expect(created.status).toBe(202);
    const deployment = created.body.deployment;

    core.logs.append(deployment.id, "first line");
    core.logs.append(deployment.id, "second line");

    const logs = await request<{ lines: string[] }>(
      managementBase,
      `/api/v1/deployments/${deployment.id}/logs`,
    );
    expect(logs.status).toBe(200);
    expect(logs.body.lines).toEqual(["first line", "second line"]);

    const missingLogs = await request<ErrorResponse>(
      managementBase,
      "/api/v1/deployments/missing/logs",
    );
    expect(missingLogs.status).toBe(404);
    expect(missingLogs.body.error.code).toBe("DEPLOYMENT_NOT_FOUND");

    const all = await request<DeploymentsResponse>(
      managementBase,
      "/api/v1/deployments",
    );
    expect(all.status).toBe(200);
    expect(all.body.deployments.some((item) => item.id === deployment.id)).toBe(
      true,
    );

    await runQueueUntilLive(deployment.id);
  });

  test("lists versions and promotes the staging release to production", async () => {
    const app = await createApp();
    const release = core.releases.create({
      appId: app.id,
      gitSha: SHA_A,
      gitRef: "refs/heads/main",
      bunVersion: process.versions.bun,
      artifactPath: "/tmp/fake-app.aot",
      artifactBytes: 123,
    });
    const stagingDeploy = core.queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref: release.gitRef,
      sha: release.gitSha,
      trigger: "dashboard",
      releaseId: release.id,
    });
    await runQueueUntilLive(stagingDeploy.id);

    const before = await request<{ versions: VersionInfo[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/versions`,
    );
    expect(before.status).toBe(200);
    const versionBefore = before.body.versions.find(
      (item) => item.id === release.id,
    );
    expect(versionBefore?.stagingLive).toBe(true);
    expect(versionBefore?.stagingCurrent).toBe(true);
    expect(versionBefore?.productionLive).toBe(false);
    expect(versionBefore?.productionCurrent).toBe(false);

    const promoted = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(promoted.status).toBe(202);
    expect(promoted.body.deployment.environment).toBe("production");
    expect(promoted.body.deployment.trigger).toBe("promote");
    expect(promoted.body.deployment.releaseId).toBe(release.id);
    expect(promoted.body.deployment.ref).toBe("refs/heads/main");
    expect(promoted.body.deployment.sha).toBe(SHA_A);

    await runQueueUntilLive(promoted.body.deployment.id);
    expect(core.apps.findEnvironment(app.id, "production")?.releaseId).toBe(
      release.id,
    );

    const after = await request<{ versions: VersionInfo[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/versions`,
    );
    const versionAfter = after.body.versions.find(
      (item) => item.id === release.id,
    );
    expect(versionAfter?.productionLive).toBe(true);
    expect(versionAfter?.productionCurrent).toBe(true);

    const again = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      { method: "POST", body: JSON.stringify({ releaseId: release.id }) },
    );
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("RELEASE_ALREADY_LIVE");
  });

  test("rolls back with an older production release and rejects unverified releases", async () => {
    const app = await createApp();

    const empty = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe("NOTHING_TO_PROMOTE");

    const first = core.releases.create({
      appId: app.id,
      gitSha: SHA_A,
      gitRef: "refs/heads/main",
      bunVersion: process.versions.bun,
      artifactPath: "/tmp/first.aot",
      artifactBytes: 100,
    });
    const second = core.releases.create({
      appId: app.id,
      gitSha: SHA_B,
      gitRef: "refs/heads/main",
      bunVersion: process.versions.bun,
      artifactPath: "/tmp/second.aot",
      artifactBytes: 200,
    });
    const unverified = core.releases.create({
      appId: app.id,
      gitSha: "c".repeat(40),
      gitRef: "refs/heads/main",
      bunVersion: process.versions.bun,
      artifactPath: "/tmp/unverified.aot",
      artifactBytes: 300,
    });

    for (const release of [first, second]) {
      const stagingDeploy = core.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: release.gitRef,
        sha: release.gitSha,
        trigger: "dashboard",
        releaseId: release.id,
      });
      await runQueueUntilLive(stagingDeploy.id);
      const promoted = await request<DeploymentResponse>(
        managementBase,
        `/api/v1/apps/${app.id}/promote`,
        {
          method: "POST",
          body: JSON.stringify({ releaseId: release.id }),
        },
      );
      expect(promoted.status).toBe(202);
      expect(promoted.body.deployment.trigger).toBe("promote");
      await runQueueUntilLive(promoted.body.deployment.id);
    }

    const rollback = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      { method: "POST", body: JSON.stringify({ releaseId: first.id }) },
    );
    expect(rollback.status).toBe(202);
    expect(rollback.body.deployment.trigger).toBe("rollback");
    await runQueueUntilLive(rollback.body.deployment.id);
    expect(core.apps.findEnvironment(app.id, "production")?.releaseId).toBe(
      first.id,
    );

    const unverifiedResponse = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ releaseId: unverified.id }),
      },
    );
    expect(unverifiedResponse.status).toBe(409);
    expect(unverifiedResponse.body.error.code).toBe("RELEASE_NOT_VERIFIED");

    const missing = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/promote`,
      { method: "POST", body: JSON.stringify({ releaseId: "missing" }) },
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("RELEASE_NOT_FOUND");
  });
});

describe("deploy API", () => {
  test("rejects missing and invalid tokens", async () => {
    const app = await createApp();
    const noAuth = await request<ErrorResponse>(deployBase, "/api/v1/deploy", {
      method: "POST",
      body: JSON.stringify({
        app: app.name,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SHA_A,
      }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe("UNAUTHORIZED");

    const badAuth = await request<ErrorResponse>(deployBase, "/api/v1/deploy", {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: JSON.stringify({
        app: app.name,
        environment: "staging",
        ref: "refs/heads/main",
        sha: SHA_A,
      }),
    });
    expect(badAuth.status).toBe(401);
    expect(badAuth.body.error.code).toBe("INVALID_TOKEN");
  });

  test("accepts a deploy, reports status and runs the queue", async () => {
    const app = await createApp();
    const { token } = await createToken(app);

    const enqueued = await enqueueViaApi(app, token);
    expect(enqueued.status).toBe(202);
    const deployment = enqueued.body.deployment;
    expect(deployment.appId).toBe(app.id);
    expect(deployment.environment).toBe("staging");
    expect(deployment.ref).toBe("refs/heads/main");
    expect(deployment.sha).toBe(SHA_A);
    expect(deployment.trigger).toBe("api");
    expect(deployment.status).toBe("queued");
    expect(deployment.startedAt).toBeNull();

    const status = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${deployment.id}`,
      { headers: bearer(token) },
    );
    expect(status.status).toBe(200);
    expect(status.body.deployment.id).toBe(deployment.id);

    const noAuthStatus = await request<ErrorResponse>(
      deployBase,
      `/api/v1/deployments/${deployment.id}`,
    );
    expect(noAuthStatus.status).toBe(401);

    await runQueueUntilLive(deployment.id);
    const live = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${deployment.id}`,
      { headers: bearer(token) },
    );
    expect(live.status).toBe(200);
    expect(live.body.deployment.status).toBe("live");
    expect(live.body.deployment.startedAt).not.toBeNull();
    expect(live.body.deployment.finishedAt).not.toBeNull();
  });

  test("a newer queued deploy supersedes the pending one", async () => {
    const app = await createApp();
    const { token } = await createToken(app);

    const first = await enqueueViaApi(app, token, { sha: SHA_A });
    const second = await enqueueViaApi(app, token, { sha: SHA_B });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);

    const firstNow = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${first.body.deployment.id}`,
      { headers: bearer(token) },
    );
    expect(firstNow.status).toBe(200);
    expect(firstNow.body.deployment.status).toBe("superseded");

    const secondNow = await request<DeploymentResponse>(
      deployBase,
      `/api/v1/deployments/${second.body.deployment.id}`,
      { headers: bearer(token) },
    );
    expect(secondNow.status).toBe(200);
    expect(secondNow.body.deployment.status).toBe("queued");
  });

  test("enforces token app scope, ref prefix and staging-only deploys", async () => {
    const app = await createApp();
    const created = await createToken(app);
    const otherApp = await createApp();
    const otherCreated = await createToken(otherApp);

    const wrongRef = await enqueueViaApi<ErrorResponse>(app, created.token, {
      ref: "refs/heads/feature",
    });
    expect(wrongRef.status).toBe(403);
    expect(wrongRef.body.error.code).toBe("TOKEN_REF_FORBIDDEN");

    const wrongApp = await enqueueViaApi<ErrorResponse>(
      app,
      otherCreated.token,
    );
    expect(wrongApp.status).toBe(403);
    expect(wrongApp.body.error.code).toBe("TOKEN_SCOPE_MISMATCH");

    const pushedToProd = await enqueueViaApi<ErrorResponse>(
      app,
      created.token,
      { environment: "production" },
    );
    expect(pushedToProd.status).toBe(400);
    expect(pushedToProd.body.error.code).toBe("TOKEN_STAGING_ONLY");

    const ok = await enqueueViaApi(app, created.token);
    expect(ok.status).toBe(202);
    expect(ok.body.deployment.environment).toBe("staging");

    const otherView = await request<ErrorResponse>(
      deployBase,
      `/api/v1/deployments/${ok.body.deployment.id}`,
      { headers: bearer(otherCreated.token) },
    );
    expect(otherView.status).toBe(404);
    expect(otherView.body.error.code).toBe("DEPLOYMENT_NOT_FOUND");
  });

  test("rejects unknown apps and bad payloads", async () => {
    const app = await createApp();
    const { token } = await createToken(app);

    const unknownApp = await enqueueViaApi<ErrorResponse>(app, token, {
      app: "does-not-exist",
    });
    expect(unknownApp.status).toBe(404);
    expect(unknownApp.body.error.code).toBe("APP_NOT_FOUND");

    const badSha = await enqueueViaApi<ErrorResponse>(app, token, {
      sha: "abc",
    });
    expect(badSha.status).toBe(400);
    expect(badSha.body.error.code).toBe("INVALID_SHA");

    const badRef = await enqueueViaApi<ErrorResponse>(app, token, {
      ref: "main",
    });
    expect(badRef.status).toBe(400);
    expect(badRef.body.error.code).toBe("INVALID_REF");
  });
});

describe("Env API", () => {
  test("reads and saves env vars per environment", async () => {
    const app = await createApp();

    const empty = await request<{ env: AppEnv }>(
      managementBase,
      `/api/v1/apps/${app.id}/env`,
    );
    expect(empty.status).toBe(200);
    expect(empty.body.env).toEqual({ staging: [], production: [] });

    const saved = await request<{ vars: EnvVar[]; applied: boolean }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/env`,
      {
        method: "PUT",
        body: JSON.stringify({
          vars: [
            { key: "LOG_LEVEL", value: "debug" },
            { key: "API_KEY", value: "value-1" },
          ],
        }),
      },
    );
    expect(saved.status).toBe(200);
    expect(saved.body.applied).toBe(false);
    expect(saved.body.vars).toEqual([
      { key: "API_KEY", value: "value-1" },
      { key: "LOG_LEVEL", value: "debug" },
    ]);

    const env = await request<{ env: AppEnv }>(
      managementBase,
      `/api/v1/apps/${app.id}/env`,
    );
    expect(env.body.env.staging).toEqual(saved.body.vars);
    expect(env.body.env.production).toEqual([]);

    const prod = await request<{ vars: EnvVar[]; applied: boolean }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/env`,
      {
        method: "PUT",
        body: JSON.stringify({
          vars: [{ key: "API_KEY", value: "prod-value" }],
        }),
      },
    );
    expect(prod.status).toBe(200);
    expect(prod.body.applied).toBe(false);
    expect(prod.body.vars).toEqual([{ key: "API_KEY", value: "prod-value" }]);

    const updated = await request<{ env: AppEnv }>(
      managementBase,
      `/api/v1/apps/${app.id}/env`,
    );
    expect(updated.body.env.staging).toEqual(saved.body.vars);
    expect(updated.body.env.production).toEqual(prod.body.vars);

    const reserved = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/env`,
      {
        method: "PUT",
        body: JSON.stringify({ vars: [{ key: "PORT", value: "1234" }] }),
      },
    );
    expect(reserved.status).toBe(400);
    expect(reserved.body.error.code).toBe("RESERVED_ENV_KEY");
  });
});

describe("Snapshots API", () => {
  test("takes, lists and restores data snapshots", async () => {
    const app = await createApp();

    const empty = await request<{ snapshots: SnapshotInfo[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
    );
    expect(empty.status).toBe(200);
    expect(empty.body.snapshots).toEqual([]);

    const dataDir = join(
      snapshotDataDir,
      "apps",
      app.name,
      "data",
      "production",
    );
    mkdirSync(dataDir, { recursive: true });
    const appDb = new Database(join(dataDir, "app.db"), { create: true });
    appDb.run("PRAGMA journal_mode = WAL");
    appDb.run("CREATE TABLE notes (text TEXT NOT NULL)");
    appDb.run("INSERT INTO notes (text) VALUES ('first')");
    appDb.close();

    const created = await request<{ snapshot: SnapshotInfo }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      { method: "POST" },
    );
    expect(created.status).toBe(201);
    const snapshot = created.body.snapshot;
    expect(snapshot.appId).toBe(app.id);
    expect(snapshot.environment).toBe("production");
    expect(snapshot.reason).toBe("manual");
    expect(snapshot.releaseId).toBeNull();
    expect(snapshot.files.map((file) => file.path)).toEqual(["app.db"]);
    expect(snapshot.files[0]!.bytes).toBeGreaterThan(0);
    expect(snapshot.totalBytes).toBe(snapshot.files[0]!.bytes);

    const stagingCreated = await request<{ snapshot: SnapshotInfo }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
      { method: "POST", body: JSON.stringify({ environment: "staging" }) },
    );
    expect(stagingCreated.status).toBe(201);
    expect(stagingCreated.body.snapshot.environment).toBe("staging");
    expect(stagingCreated.body.snapshot.files).toEqual([]);

    const listed = await request<{ snapshots: SnapshotInfo[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.snapshots.map((item) => item.id)).toEqual([
      stagingCreated.body.snapshot.id,
      snapshot.id,
    ]);

    const drilled = await request<{ drill: SnapshotDrillResult }>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${snapshot.id}/drill`,
      { method: "POST" },
    );
    expect(drilled.status).toBe(200);
    expect(drilled.body.drill.snapshot.id).toBe(snapshot.id);
    expect(drilled.body.drill.files[0]?.path).toBe("app.db");
    expect(drilled.body.drill.files[0]?.tables).toBe(1);

    const upload = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${snapshot.id}/upload`,
      { method: "POST" },
    );
    expect(upload.status).toBe(409);
    expect(upload.body.error.code).toBe("STORAGE_NOT_CONFIGURED");

    const restored = await request<SnapshotRestoreResult>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/${snapshot.id}/restore`,
      { method: "POST" },
    );
    expect(restored.status).toBe(200);
    expect(restored.body.snapshot.id).toBe(snapshot.id);
    expect(restored.body.preRestoreSnapshot).toBeNull();
    expect(restored.body.restarted).toEqual([]);

    const missingSnapshot = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/snapshots/missing/restore`,
      { method: "POST" },
    );
    expect(missingSnapshot.status).toBe(404);
    expect(missingSnapshot.body.error.code).toBe("SNAPSHOT_NOT_FOUND");

    const missingApp = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing/snapshots",
    );
    expect(missingApp.status).toBe(404);
    expect(missingApp.body.error.code).toBe("APP_NOT_FOUND");

    const createMissing = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing/snapshots",
      { method: "POST" },
    );
    expect(createMissing.status).toBe(404);
    expect(createMissing.body.error.code).toBe("APP_NOT_FOUND");
  });
});

describe("Notifications API", () => {
  test("reports status, validates URLs and configures JSON and Slack webhooks", async () => {
    const initial = await request<{ notifications: NotificationStatus }>(
      managementBase,
      "/api/v1/notifications",
    );
    expect(initial.status).toBe(200);
    expect(initial.body.notifications).toEqual({
      webhookUrl: null,
      provider: null,
    });

    const badWebhook = await request<ErrorResponse>(
      managementBase,
      "/api/v1/notifications",
      {
        method: "PUT",
        body: JSON.stringify({ webhookUrl: "ftp://example.org" }),
      },
    );
    expect(badWebhook.status).toBe(400);
    expect(badWebhook.body.error.code).toBe("INVALID_NOTIFICATION_URL");

    const unconfiguredTest = await request<ErrorResponse>(
      managementBase,
      "/api/v1/notifications/test",
      { method: "POST" },
    );
    expect(unconfiguredTest.status).toBe(409);
    expect(unconfiguredTest.body.error.code).toBe(
      "NOTIFICATIONS_NOT_CONFIGURED",
    );

    const json = await request<{ notifications: NotificationStatus }>(
      managementBase,
      "/api/v1/notifications",
      {
        method: "PUT",
        body: JSON.stringify({
          webhookUrl: "https://hooks.example.org/abc",
        }),
      },
    );
    expect(json.status).toBe(200);
    expect(json.body.notifications).toEqual({
      webhookUrl: "https://hooks.example.org/abc",
      provider: "json",
    });

    const slack = await request<{ notifications: NotificationStatus }>(
      managementBase,
      "/api/v1/notifications",
      {
        method: "PUT",
        body: JSON.stringify({
          webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
        }),
      },
    );
    expect(slack.status).toBe(200);
    expect(slack.body.notifications.provider).toBe("slack");

    const cleared = await request<{ notifications: NotificationStatus }>(
      managementBase,
      "/api/v1/notifications",
      { method: "PUT", body: JSON.stringify({ webhookUrl: null }) },
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.notifications).toEqual({
      webhookUrl: null,
      provider: null,
    });
  });
});

describe("Agent backups, runtimes and domains API", () => {
  test("lists, creates and removes agent backups", async () => {
    const empty = await request<{ backups: AgentBackupInfo[] }>(
      managementBase,
      "/api/v1/agent-backups",
    );
    expect(empty.status).toBe(200);
    expect(empty.body.backups).toEqual([]);

    const created = await request<{ backup: AgentBackupInfo }>(
      managementBase,
      "/api/v1/agent-backups",
      { method: "POST" },
    );
    expect(created.status).toBe(201);
    expect(created.body.backup.reason).toBe("manual");
    expect(created.body.backup.dbBytes).toBeGreaterThan(0);

    const listed = await request<{ backups: AgentBackupInfo[] }>(
      managementBase,
      "/api/v1/agent-backups",
    );
    expect(listed.body.backups.map((item) => item.id)).toEqual([
      created.body.backup.id,
    ]);

    const removed = await request<null>(
      managementBase,
      `/api/v1/agent-backups/${created.body.backup.id}`,
      { method: "DELETE" },
    );
    expect(removed.status).toBe(204);

    const missing = await request<ErrorResponse>(
      managementBase,
      `/api/v1/agent-backups/${created.body.backup.id}`,
      { method: "DELETE" },
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("AGENT_BACKUP_NOT_FOUND");
  });

  test("lists runtimes and rejects bad versions and in-use removal", async () => {
    const list = await request<{ runtimes: RuntimeInfo[] }>(
      managementBase,
      "/api/v1/runtimes",
    );
    expect(list.status).toBe(200);
    expect(list.body.runtimes).toContainEqual(
      expect.objectContaining({
        version: process.versions.bun,
        base: true,
        default: true,
        inUse: true,
      }),
    );

    const badInstall = await request<ErrorResponse>(
      managementBase,
      "/api/v1/runtimes",
      { method: "POST", body: JSON.stringify({ version: "nope" }) },
    );
    expect(badInstall.status).toBe(400);
    expect(badInstall.body.error.code).toBe("INVALID_BUN_VERSION");

    const missingRebuild = await request<ErrorResponse>(
      managementBase,
      "/api/v1/runtimes/9.9.9/rebuild",
      { method: "POST" },
    );
    expect(missingRebuild.status).toBe(404);
    expect(missingRebuild.body.error.code).toBe("RUNTIME_NOT_FOUND");

    const inUse = await request<ErrorResponse>(
      managementBase,
      `/api/v1/runtimes/${process.versions.bun}`,
      { method: "DELETE" },
    );
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.code).toBe("RUNTIME_IN_USE");
  });

  test("lists, rejects and removes custom domains", async () => {
    const app = await createApp();
    const empty = await request<{ domains: CustomDomainInfo[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/domains`,
    );
    expect(empty.status).toBe(200);
    expect(empty.body.domains).toEqual([]);

    const disconnected = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/domains`,
      {
        method: "POST",
        body: JSON.stringify({
          environment: "staging",
          hostname: "api.other.org",
        }),
      },
    );
    expect(disconnected.status).toBe(409);
    expect(disconnected.body.error.code).toBe("CLOUDFLARE_NOT_CONNECTED");

    const missing = await request<ErrorResponse>(
      managementBase,
      "/api/v1/domains/missing",
      { method: "DELETE" },
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("CUSTOM_DOMAIN_NOT_FOUND");
  });

  test("renames and resets an app environment subdomain", async () => {
    const app = await createApp();
    const saved = await request<{ environment: Environment }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/subdomain`,
      { method: "PUT", body: JSON.stringify({ subdomain: " WWW " }) },
    );
    expect(saved.status).toBe(200);
    expect(saved.body.environment.name).toBe("production");
    expect(saved.body.environment.subdomain).toBe("www");

    const listed = await request<AppResponse>(
      managementBase,
      `/api/v1/apps/${app.id}`,
    );
    expect(
      listed.body.app.environments.find((env) => env.name === "production")
        ?.subdomain,
    ).toBe("www");
    expect(
      listed.body.app.environments.find((env) => env.name === "staging")
        ?.subdomain,
    ).toBeNull();

    const reset = await request<{ environment: Environment }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/subdomain`,
      { method: "PUT", body: JSON.stringify({ subdomain: null }) },
    );
    expect(reset.status).toBe(200);
    expect(reset.body.environment.subdomain).toBeNull();

    const invalid = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/production/subdomain`,
      { method: "PUT", body: JSON.stringify({ subdomain: "bad domain" }) },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_SUBDOMAIN");

    const badEnv = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/qa/subdomain`,
      { method: "PUT", body: JSON.stringify({ subdomain: "www" }) },
    );
    expect(badEnv.status).toBe(400);
    expect(badEnv.body.error.code).toBe("INVALID_ENVIRONMENT");

    const missing = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing/environments/staging/subdomain",
      { method: "PUT", body: JSON.stringify({ subdomain: "www" }) },
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("APP_NOT_FOUND");
  });
});

describe("SSE logs API", () => {
  test("streams deploy logs over SSE until the deploy finishes", async () => {
    const app = await createApp();
    const created = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/deployments`,
      {
        method: "POST",
        body: JSON.stringify({ ref: "refs/heads/main", sha: SHA_A }),
      },
    );
    expect(created.status).toBe(202);
    const deployment = created.body.deployment;
    core.logs.append(deployment.id, "first line");
    core.logs.append(deployment.id, "second line");

    const response = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
    );
    expect(response.status).toBe(200);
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
    expect(done).toBe(true);
    expect(text).toContain("first line");
    expect(text).toContain("third line");
    expect([...text.matchAll(/^id: (\d+)$/gm)]).toHaveLength(3);

    const missing = await request<ErrorResponse>(
      managementBase,
      "/api/v1/deployments/missing/logs/stream",
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("DEPLOYMENT_NOT_FOUND");
  });

  test("streams existing log lines and resumes with Last-Event-ID", async () => {
    const app = await createApp();
    const created = await request<DeploymentResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/deployments`,
      {
        method: "POST",
        body: JSON.stringify({ ref: "refs/heads/main", sha: SHA_B }),
      },
    );
    expect(created.status).toBe(202);
    const deployment = created.body.deployment;
    core.logs.append(deployment.id, "one");
    core.logs.append(deployment.id, "two");
    await runQueueUntilLive(deployment.id);

    const first = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type") ?? "").toContain(
      "text/event-stream",
    );
    const firstText = await first.text();
    const ids = [...firstText.matchAll(/^id: (\d+)$/gm)].map(
      (match) => match[1]!,
    );
    expect(ids).toHaveLength(2);
    expect(firstText).toContain("one");
    expect(firstText).toContain("two");

    const resumed = await fetch(
      `${managementBase}/api/v1/deployments/${deployment.id}/logs/stream`,
      { headers: { "last-event-id": ids[0]! } },
    );
    expect(resumed.status).toBe(200);
    const resumedText = await resumed.text();
    expect(resumedText).not.toContain("one");
    expect(resumedText).toContain("two");
  });
});

describe("runtime logs API", () => {
  test("lists and streams running app logs over SSE", async () => {
    const app = await createApp();
    const target: RuntimeLogTarget = {
      appId: app.id,
      appName: app.name,
      environment: "staging",
    };
    core.runtimeLogs.append(target, "first runtime line");

    const listed = await request<{ lines: string[] }>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/logs`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.lines).toEqual(["first runtime line"]);

    const response = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/staging/logs/stream`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain(
      "text/event-stream",
    );
    const sse: SseAccumulator = {
      reader: response.body!.getReader(),
      text: "",
    };
    await readSseUntil(sse, "first runtime line");
    core.runtimeLogs.append(target, "second runtime line");
    await readSseUntil(sse, "second runtime line");
    const ids = [...sse.text.matchAll(/^id: (.+)$/gm)].map(
      (match) => match[1]!,
    );
    expect(ids).toHaveLength(2);
    expect(ids[0]!.startsWith(`${core.runtimeLogs.epoch}:`)).toBe(true);

    const resumed = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/staging/logs/stream`,
      { headers: { "last-event-id": ids[0]! } },
    );
    expect(resumed.status).toBe(200);
    const resumedSse: SseAccumulator = {
      reader: resumed.body!.getReader(),
      text: "",
    };
    await readSseUntil(resumedSse, "second runtime line");
    expect(resumedSse.text).not.toContain("first runtime line");

    const stale = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/staging/logs/stream`,
      { headers: { "last-event-id": "previous-run:99" } },
    );
    expect(stale.status).toBe(200);
    const staleSse: SseAccumulator = {
      reader: stale.body!.getReader(),
      text: "",
    };
    await readSseUntil(staleSse, "first runtime line");
    expect(staleSse.text).toContain("second runtime line");

    const wrongMethod = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/logs/stream`,
      { method: "POST" },
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.body.error.code).toBe("METHOD_NOT_ALLOWED");

    const deleted = await request<null>(
      managementBase,
      `/api/v1/apps/${app.id}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(204);
    await readSseToEnd(sse);
    await readSseToEnd(resumedSse);
    await readSseToEnd(staleSse);
    expect(sse.text).toContain("second runtime line");

    const missing = await request<ErrorResponse>(
      managementBase,
      `/api/v1/apps/${app.id}/environments/staging/logs`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("APP_NOT_FOUND");

    const invalid = await request<ErrorResponse>(
      managementBase,
      "/api/v1/apps/missing/environments/qa/logs",
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_ENVIRONMENT");
  });

  test("follows the active production colour while streaming", async () => {
    const app = await createApp();
    const blue: RuntimeLogTarget = {
      appId: app.id,
      appName: app.name,
      environment: "production",
      slot: "blue",
    };
    const green: RuntimeLogTarget = { ...blue, slot: "green" };
    core.runtimeLogs.append(blue, "blue line");
    core.runtimeLogs.append(green, "green startup line");

    const response = await fetch(
      `${managementBase}/api/v1/apps/${app.id}/environments/production/logs/stream`,
    );
    expect(response.status).toBe(200);
    const sse: SseAccumulator = {
      reader: response.body!.getReader(),
      text: "",
    };
    await readSseUntil(sse, "blue line");

    core.apps.recordProductionColor(app.id, {
      activeColor: "green",
      releaseId: null,
      blueReleaseId: null,
      greenReleaseId: null,
    });
    await readSseUntil(sse, "--- switched production to green ---");
    expect(sse.text).toContain("green startup line");
    core.runtimeLogs.append(green, "green live line");
    core.runtimeLogs.append(blue, "blue after flip");
    await readSseUntil(sse, "green live line");
    expect(sse.text).not.toContain("blue after flip");

    await request<null>(managementBase, `/api/v1/apps/${app.id}`, {
      method: "DELETE",
    });
    await readSseToEnd(sse);
  });
});

describe("sseResponse", () => {
  test("stops the source when the response body is cancelled", async () => {
    let closed = false;
    async function* events() {
      try {
        yield { id: 1, line: "one" };
        yield { id: 2, line: "two" };
        await Bun.sleep(10);
      } finally {
        closed = true;
      }
    }
    const reader = sseResponse(events()).body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    expect(closed).toBe(true);
  });

  test("pulls one event at a time so a slow client applies backpressure", async () => {
    let produced = 0;
    async function* events() {
      for (let index = 0; index < 5; index++) {
        produced += 1;
        yield { id: index + 1, line: `line-${index}` };
      }
    }
    const response = sseResponse(events());
    await Bun.sleep(10);
    expect(produced).toBe(1);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await Bun.sleep(10);
    expect(produced).toBe(2);
    await reader.cancel();
  });
});
