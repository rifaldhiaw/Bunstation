import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contract,
  deployContract,
  parseApiErrorBody,
  type ApiContractClient,
  type DeployContractClient,
} from "@bunstation/api";
import type { EnvVar } from "@bunstation/shared";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";
import { openDatabase } from "../src/lib/db.ts";
import {
  createCore,
  createServers,
  type AgentCore,
  type AgentServers,
} from "../src/server.ts";
import { FakeGitHubApi } from "./fake-github.ts";

let db: Database;
let core: AgentCore;
let servers: AgentServers;
let base: string;
let deployBase: string;
let fakeGithub: FakeGitHubApi;
let fakeGithubUrl: string;
let testDataDir: string;

beforeAll(() => {
  db = openDatabase(":memory:");
  testDataDir = mkdtempSync(join(tmpdir(), "bunstation-rpc-"));
  fakeGithub = new FakeGitHubApi();
  fakeGithubUrl = "https://hooks.example.com/github";
  core = createCore(
    db,
    () => ({
      async run() {
        return { releaseId: null };
      },
      async restoreSnapshot(appId, snapshotId) {
        return {
          snapshot: core.snapshots.get(appId, snapshotId),
          preRestoreSnapshot: null,
          restarted: [],
        };
      },
    }),
    {
      dataDir: testDataDir,
      github: {
        fetch: fakeGithub.fetch,
        webhookUrl: () => fakeGithubUrl,
      },
    },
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
  base = `http://127.0.0.1:${servers.management.port}`;
  deployBase = `http://127.0.0.1:${servers.deploy.port}`;
});

afterAll(async () => {
  await servers.stop();
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

const decoder = (
  body: unknown,
  _response: unknown,
  defaultError: () => Error,
): Error => {
  const parsed = parseApiErrorBody(body);
  if (parsed !== null) {
    return new ORPCError(parsed.code, { message: parsed.message });
  }
  return defaultError();
};

function createClient(origin = base): JsonifiedClient<ApiContractClient> {
  return createORPCClient(
    new OpenAPILink(contract, {
      origin,
      url: "/api/v1",
      errorResponseBodyDecoder: decoder,
    }),
  );
}

function createDeployClient(
  headers: Record<string, string> = {},
): JsonifiedClient<DeployContractClient> {
  return createORPCClient(
    new OpenAPILink(deployContract, {
      origin: deployBase,
      url: "/api/v1",
      headers,
      errorResponseBodyDecoder: decoder,
    }),
  );
}

async function drainQueue(): Promise<void> {
  while (await core.queue.processNext()) {
    // finish queued deployments from earlier tests
  }
}

async function expectError(
  fn: () => Promise<unknown>,
): Promise<ORPCError<string, unknown>> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ORPCError);
    return error as ORPCError<string, unknown>;
  }
  throw new Error("Expected an ORPCError");
}

describe("oRPC API", () => {
  test("serves health and apps through the typed OpenAPI client", async () => {
    const client = createClient();

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.name).toBe("bunstation");
    expect(health.version).not.toBe("");

    expect((await client.apps.list()).apps).toEqual([]);

    const created = await client.apps.create({
      name: "rpc-app",
      repoUrl: "https://github.com/acme/rpc",
    });
    expect(created.app.name).toBe("rpc-app");
    expect(created.app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect((await client.apps.list()).apps.map((app) => app.id)).toContain(
      created.app.id,
    );

    const duplicate = await expectError(() =>
      client.apps.create({
        name: "rpc-app",
        repoUrl: "https://github.com/acme/other",
      }),
    );
    expect(duplicate.code).toBe("APP_EXISTS");
    expect(duplicate.message).toContain("rpc-app");

    const invalid = await expectError(() =>
      client.apps.create({
        name: "Bad Name",
        repoUrl: "https://github.com/acme/other",
      }),
    );
    expect(invalid.code).toBe("INVALID_APP_NAME");
  });

  test("covers the rest of the management API through the typed client", async () => {
    const client = createClient();

    expect((await client.github.status()).github.connected).toBe(false);

    const meta = await client.meta();
    expect(meta.dataDir).toBe(":memory:");
    expect(meta.managementPort).toBe(0);
    expect(meta.deployPort).toBe(0);

    const health = await client.system.health();
    expect(health.health.sample.cpu.cores).toBeGreaterThan(0);
    expect(health.health.sample.memory.totalBytes).toBeGreaterThan(0);
    expect(health.health.sample.disk.totalBytes).toBeGreaterThan(0);
    expect(health.health.sample.disk.path).toBe(testDataDir);
    expect(health.health.history.length).toBeGreaterThan(0);

    const { app } = await client.apps.create({
      name: "rpc-full",
      repoUrl: "https://github.com/acme/full",
    });
    expect((await client.apps.get({ appId: app.id })).app.id).toBe(app.id);
    const healthy = await client.system.health();
    expect(healthy.health.sample.apps.map((item) => item.appName)).toContain(
      "rpc-full",
    );

    expect((await client.apps.env.get({ appId: app.id })).env).toEqual({
      staging: [],
      production: [],
    });
    expect(
      await client.apps.env.replace({
        appId: app.id,
        env: "staging",
        vars: [{ key: "CUSTOM_KEY", value: "one" }],
      }),
    ).toEqual({
      vars: [{ key: "CUSTOM_KEY", value: "one" }],
      applied: false,
    });
    expect((await client.apps.env.get({ appId: app.id })).env.staging).toEqual([
      { key: "CUSTOM_KEY", value: "one" },
    ]);
    const badEnv = await expectError(() =>
      client.apps.env.replace({
        appId: app.id,
        env: "staging",
        vars: "nope" as unknown as EnvVar[],
      }),
    );
    expect(badEnv.code).toBe("INVALID_ENV_VARS");

    expect((await client.apps.versions({ appId: app.id })).versions).toEqual(
      [],
    );
    const nothing = await expectError(() =>
      client.apps.promote({ appId: app.id }),
    );
    expect(nothing.code).toBe("NOTHING_TO_PROMOTE");

    const createdToken = await client.apps.deployTokens.create({
      appId: app.id,
      label: "CI",
    });
    expect(createdToken.token).toContain(".");
    expect(createdToken.deployToken.label).toBe("CI");
    expect(createdToken.deployToken.refPrefix).toBe("refs/heads/main");
    expect(
      (await client.apps.deployTokens.list({ appId: app.id })).deployTokens,
    ).toHaveLength(1);
    const revoked = await client.deployTokens.revoke({
      tokenId: createdToken.deployToken.id,
    });
    expect(revoked.deployToken.revokedAt).not.toBeNull();

    expect(
      (await client.apps.snapshots.list({ appId: app.id })).snapshots,
    ).toEqual([]);
    const { snapshot } = await client.apps.snapshots.create({
      appId: app.id,
    });
    expect(snapshot.environment).toBe("production");
    expect(snapshot.files).toEqual([]);
    const { snapshot: stagingSnapshot } = await client.apps.snapshots.create({
      appId: app.id,
      environment: "staging",
    });
    expect(stagingSnapshot.environment).toBe("staging");
    const restored = await client.apps.snapshots.restore({
      appId: app.id,
      snapshotId: snapshot.id,
    });
    expect(restored.snapshot.id).toBe(snapshot.id);

    expect(
      (await client.apps.deployments.list({ appId: app.id })).deployments,
    ).toEqual([]);
    expect(
      (
        await client.apps.deployments.list({
          appId: app.id,
          environment: "staging",
        })
      ).deployments,
    ).toEqual([]);
    const { deployment } = await client.apps.deployments.create({
      appId: app.id,
      env: "staging",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
    });
    expect(deployment.status).toBe("queued");
    expect(deployment.trigger).toBe("dashboard");
    expect(
      (await client.apps.deployments.list({ appId: app.id })).deployments.map(
        (item) => item.id,
      ),
    ).toEqual([deployment.id]);
    expect(
      (await client.deployments.get({ deploymentId: deployment.id })).deployment
        .id,
    ).toBe(deployment.id);
    expect(
      (await client.deployments.logs({ deploymentId: deployment.id })).lines,
    ).toEqual([]);
    expect(
      (await client.deployments.list()).deployments.map((item) => item.id),
    ).toContain(deployment.id);

    const missingDeployment = await expectError(() =>
      client.deployments.get({ deploymentId: "missing" }),
    );
    expect(missingDeployment.code).toBe("DEPLOYMENT_NOT_FOUND");

    expect((await client.cloudflare.status()).cloudflare.connected).toBe(false);
    expect((await client.apps.domains.list({ appId: app.id })).domains).toEqual(
      [],
    );
    const domainWithoutCloudflare = await expectError(() =>
      client.apps.domains.add({
        appId: app.id,
        environment: "staging",
        hostname: "api.other.org",
      }),
    );
    expect(domainWithoutCloudflare.code).toBe("CLOUDFLARE_NOT_CONNECTED");
    const missingDomain = await expectError(() =>
      client.domains.remove({ domainId: "missing" }),
    );
    expect(missingDomain.code).toBe("CUSTOM_DOMAIN_NOT_FOUND");

    const runtimes = (await client.runtimes.list()).runtimes;
    expect(runtimes).toContainEqual(
      expect.objectContaining({
        version: process.versions.bun,
        base: true,
        default: true,
        inUse: true,
      }),
    );
    const badRuntime = await expectError(() =>
      client.runtimes.install({ version: "nope" }),
    );
    expect(badRuntime.code).toBe("INVALID_BUN_VERSION");
    const missingRuntime = await expectError(() =>
      client.runtimes.rebuild({ version: "9.9.9" }),
    );
    expect(missingRuntime.code).toBe("RUNTIME_NOT_FOUND");
    const baseRemoval = await expectError(() =>
      client.runtimes.remove({ version: process.versions.bun }),
    );
    expect(baseRemoval.code).toBe("RUNTIME_IN_USE");

    expect((await client.notifications.status()).notifications).toEqual({
      webhookUrl: null,
      provider: null,
    });
    const badWebhook = await expectError(() =>
      client.notifications.configure({ webhookUrl: "ftp://example.org" }),
    );
    expect(badWebhook.code).toBe("INVALID_NOTIFICATION_URL");
    const unconfiguredTest = await expectError(() =>
      client.notifications.test(),
    );
    expect(unconfiguredTest.code).toBe("NOTIFICATIONS_NOT_CONFIGURED");
    expect(
      (
        await client.notifications.configure({
          webhookUrl: "https://hooks.example.org/abc",
        })
      ).notifications,
    ).toEqual({
      webhookUrl: "https://hooks.example.org/abc",
      provider: "json",
    });
    expect(
      (
        await client.notifications.configure({
          webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
        })
      ).notifications,
    ).toEqual({
      webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
      provider: "slack",
    });
    expect(
      (await client.notifications.configure({ webhookUrl: null }))
        .notifications,
    ).toEqual({ webhookUrl: null, provider: null });

    expect((await client.agentBackups.list()).backups).toEqual([]);
    const { backup } = await client.agentBackups.create();
    expect(backup.reason).toBe("manual");
    expect(backup.dbBytes).toBeGreaterThan(0);
    expect(
      (await client.agentBackups.list()).backups.map((item) => item.id),
    ).toEqual([backup.id]);
    expect(
      await client.agentBackups.remove({ backupId: backup.id }),
    ).toBeUndefined();
    const missingBackup = await expectError(() =>
      client.agentBackups.remove({ backupId: backup.id }),
    );
    expect(missingBackup.code).toBe("AGENT_BACKUP_NOT_FOUND");

    const { snapshot: drillTarget } = await client.apps.snapshots.create({
      appId: app.id,
    });
    const { drill } = await client.apps.snapshots.drill({
      appId: app.id,
      snapshotId: drillTarget.id,
    });
    expect(drill.snapshot.id).toBe(drillTarget.id);
    expect(drill.files).toEqual([]);
    const noStorage = await expectError(() =>
      client.apps.snapshots.upload({
        appId: app.id,
        snapshotId: drillTarget.id,
      }),
    );
    expect(noStorage.code).toBe("STORAGE_NOT_CONFIGURED");

    expect(await client.apps.delete({ appId: app.id })).toBeUndefined();
    const deleted = await expectError(() => client.apps.get({ appId: app.id }));
    expect(deleted.code).toBe("APP_NOT_FOUND");
  });

  test("serves the deploy API through the typed client with bearer auth", async () => {
    const client = createClient();
    const { app } = await client.apps.create({
      name: "rpc-deploy",
      repoUrl: "https://github.com/acme/deploy",
    });
    const { token } = await client.apps.deployTokens.create({
      appId: app.id,
      label: "CI",
    });

    const deployClient = createDeployClient({
      authorization: `Bearer ${token}`,
    });
    const { deployment } = await deployClient.deploy({
      app: "rpc-deploy",
      ref: "refs/heads/main",
      sha: "b".repeat(40),
    });
    expect(deployment.appId).toBe(app.id);
    expect(deployment.environment).toBe("staging");
    expect(deployment.trigger).toBe("api");
    expect(deployment.status).toBe("queued");

    const fetched = await deployClient.getDeployment({
      deploymentId: deployment.id,
    });
    expect(fetched.deployment.id).toBe(deployment.id);

    const noAuth = createDeployClient();
    const unauthorized = await expectError(() =>
      noAuth.deploy({
        app: "rpc-deploy",
        ref: "refs/heads/main",
        sha: "b".repeat(40),
      }),
    );
    expect(unauthorized.code).toBe("UNAUTHORIZED");

    const wrongRef = await expectError(() =>
      deployClient.deploy({
        app: "rpc-deploy",
        ref: "refs/heads/feature",
        sha: "b".repeat(40),
      }),
    );
    expect(wrongRef.code).toBe("TOKEN_REF_FORBIDDEN");

    const unknownApp = await expectError(() =>
      deployClient.deploy({
        app: "rpc-missing",
        ref: "refs/heads/main",
        sha: "b".repeat(40),
      }),
    );
    expect(unknownApp.code).toBe("APP_NOT_FOUND");
  });

  test("streams deploy logs over SSE until the deploy finishes", async () => {
    const client = createClient();
    await drainQueue();
    const { app } = await client.apps.create({
      name: "rpc-logs",
      repoUrl: "https://github.com/acme/logs",
    });
    const { deployment } = await client.apps.deployments.create({
      appId: app.id,
      env: "staging",
      ref: "refs/heads/main",
      sha: "c".repeat(40),
    });

    const received: string[] = [];
    let done = false;
    const iterator = await client.deployments.streamLogs({
      deploymentId: deployment.id,
    });
    const consuming = (async () => {
      for await (const event of iterator) {
        received.push(event.line);
      }
      done = true;
    })();

    core.logs.append(deployment.id, "first line");
    core.logs.append(deployment.id, "second line");
    await Bun.sleep(20);
    expect(done).toBe(false);

    expect(await core.queue.processNext()).toBe(true);
    await consuming;
    expect(done).toBe(true);
    expect(received).toEqual(["first line", "second line"]);

    const missing = await expectError(() =>
      client.deployments.streamLogs({ deploymentId: "missing" }),
    );
    expect(missing.code).toBe("DEPLOYMENT_NOT_FOUND");

    const missingResponse = await fetch(
      `${base}/api/v1/deployments/missing/logs/stream`,
    );
    expect(missingResponse.status).toBe(404);
    expect(await missingResponse.json()).toEqual({
      error: {
        code: "DEPLOYMENT_NOT_FOUND",
        message: "Deployment not found",
      },
    });
  });

  test("streams existing log lines and resumes with Last-Event-ID", async () => {
    const client = createClient();
    await drainQueue();
    const { app } = await client.apps.create({
      name: "rpc-resume",
      repoUrl: "https://github.com/acme/resume",
    });
    const { deployment } = await client.apps.deployments.create({
      appId: app.id,
      env: "staging",
      ref: "refs/heads/main",
      sha: "d".repeat(40),
    });
    core.logs.append(deployment.id, "one");
    core.logs.append(deployment.id, "two");
    expect(await core.queue.processNext()).toBe(true);

    const first = await fetch(
      `${base}/api/v1/deployments/${deployment.id}/logs/stream`,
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
      `${base}/api/v1/deployments/${deployment.id}/logs/stream`,
      { headers: { "last-event-id": ids[0]! } },
    );
    expect(resumed.status).toBe(200);
    const resumedText = await resumed.text();
    expect(resumedText).not.toContain("one");
    expect(resumedText).toContain("two");
  });

  test("the dashboard api client talks to the typed routes", async () => {
    await drainQueue();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === "string" && input.startsWith("/")) {
        return originalFetch(`${base}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const ui = await import("../../ui/src/lib/api.ts");
      const meta = await ui.api.meta();
      expect(meta.dataDir).toBe(":memory:");
      expect((await ui.api.apps()).apps.length).toBeGreaterThan(0);
      expect((await ui.api.cloudflare()).cloudflare.connected).toBe(false);
      const health = await ui.api.systemHealth();
      expect(health.health.sample.cpu.cores).toBeGreaterThan(0);
      expect(health.health.sample.disk.path).toBeTruthy();

      const { app } = await ui.api.createApp({
        name: "ui-rpc-app",
        repoUrl: "https://github.com/acme/ui-rpc",
      });
      expect(app.name).toBe("ui-rpc-app");
      expect((await ui.api.versions(app.id)).versions).toEqual([]);
      expect((await ui.api.deployments(app.id)).deployments).toEqual([]);

      const { deployment } = await ui.api.deploy(
        app.id,
        "staging",
        "refs/heads/main",
        "e".repeat(40),
      );
      const streamed: string[] = [];
      const iterator = await ui.api.logsStream(deployment.id);
      const consuming = (async () => {
        for await (const event of iterator) streamed.push(event.line);
      })();
      core.logs.append(deployment.id, "ui log line");
      expect(await core.queue.processNext()).toBe(true);
      await consuming;
      expect(streamed).toEqual(["ui log line"]);

      let caught: unknown;
      try {
        await ui.api.createApp({
          name: "ui-rpc-app",
          repoUrl: "https://github.com/acme/ui-rpc-2",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ui.ApiError);
      expect((caught as { code?: string }).code).toBe("APP_EXISTS");

      await ui.api.deleteApp(app.id);
      expect((await ui.api.apps()).apps.map((item) => item.id)).not.toContain(
        app.id,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("connects GitHub, syncs app webhooks and verifies pushes with its secret", async () => {
    const client = createClient();
    expect((await client.github.status()).github.connected).toBe(false);

    const bad = await expectError(() =>
      client.github.connect({ token: "wrong-token" }),
    );
    expect(bad.code).toBe("GITHUB_TOKEN_INVALID");

    const connected = await client.github.connect({ token: "good-token" });
    expect(connected.github.connected).toBe(true);
    expect(connected.github.login).toBe("alice");
    expect(connected.github.webhookUrl).toBe(fakeGithubUrl);
    expect(connected.github.lastSyncError).toBeNull();
    expect(connected.github.webhooks.length).toBeGreaterThan(0);
    for (const webhook of connected.github.webhooks) {
      expect(fakeGithub.findHook(webhook.repo, webhook.hookId)).toBeDefined();
    }

    const { app } = await client.apps.create({
      name: "hook-app",
      repoUrl: "https://github.com/acme/hook-app",
    });
    const afterCreate = await client.github.status();
    const hook = afterCreate.github.webhooks.find(
      (webhook) => webhook.appId === app.id,
    );
    expect(hook).toBeDefined();
    expect(hook?.repo).toBe("acme/hook-app");
    expect(hook?.url).toBe(fakeGithubUrl);
    const remote = fakeGithub.findHook("acme/hook-app", hook!.hookId);
    expect(remote?.config.secret).toBe(core.github.webhookSecret()!);

    const secret = core.github.webhookSecret();
    expect(secret).not.toBeNull();
    const payload = JSON.stringify({
      ref: "refs/heads/main",
      after: "f".repeat(40),
      deleted: false,
      repository: { full_name: "acme/hook-app" },
    });
    const signature = `sha256=${createHmac("sha256", secret!).update(payload).digest("hex")}`;
    const pushed = await fetch(`${deployBase}/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-hub-signature-256": signature,
      },
      body: payload,
    });
    expect(pushed.status).toBe(202);
    const pushedBody = (await pushed.json()) as {
      queued: Array<{ app: string; deploymentId: string }>;
    };
    expect(pushedBody.queued.map((item) => item.app)).toEqual(["hook-app"]);

    await client.apps.delete({ appId: app.id });
    expect(fakeGithub.findHook("acme/hook-app", hook!.hookId)).toBeUndefined();
    const afterDelete = await client.github.status();
    expect(
      afterDelete.github.webhooks.some((webhook) => webhook.appId === app.id),
    ).toBe(false);

    const synced = await client.github.sync();
    expect(synced.github.lastSyncError).toBeNull();

    const disconnected = await client.github.disconnect();
    expect(disconnected.github.connected).toBe(false);
    expect(fakeGithub.hookCount()).toBe(0);

    const unconfigured = await fetch(`${deployBase}/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push" },
      body: payload,
    });
    expect(unconfigured.status).toBe(503);
    expect(
      ((await unconfigured.json()) as { error: { code: string } }).error.code,
    ).toBe("WEBHOOK_NOT_CONFIGURED");
  });
});
