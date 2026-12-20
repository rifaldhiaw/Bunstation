import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  Deployment,
  DeployTokenMeta,
  EnvVar,
  SnapshotInfo,
  SnapshotRestoreResult,
  VersionInfo,
} from "@bunstation/shared";
import { openDatabase } from "../src/lib/db.ts";
import {
  createCore,
  createServers,
  type AgentCore,
  type AgentServers,
} from "../src/server.ts";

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

let db: Database;
let core: AgentCore;
let servers: AgentServers;
let managementBase: string;
let deployBase: string;
let appCounter = 0;
let snapshotDataDir: string;

beforeAll(() => {
  snapshotDataDir = mkdtempSync(join(process.cwd(), ".data-test-"));
  db = openDatabase(":memory:");
  core = createCore(
    db,
    () => ({
      async run(deployment) {
        return { releaseId: deployment.releaseId };
      },
      async restoreSnapshot(appId, snapshotId) {
        return {
          snapshot: core.snapshots.get(appId, snapshotId),
          preRestoreSnapshot: null,
          restarted: [],
        };
      },
    }),
    { dataDir: snapshotDataDir, snapshotRetention: 3 },
  );
  servers = createServers(
    {
      hostname: "127.0.0.1",
      managementPort: 0,
      publicPort: 0,
      dataDir: ":memory:",
      dbPath: ":memory:",
    },
    core,
  );
  managementBase = `http://127.0.0.1:${servers.management.port}`;
  deployBase = `http://127.0.0.1:${servers.deploy.port}`;
});

afterAll(async () => {
  await servers.stop();
  db.close();
  rmSync(snapshotDataDir, { recursive: true, force: true });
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
