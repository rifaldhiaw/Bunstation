import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { ApiError, api } from "../../ui/src/lib/api.ts";
import { FakeGitHubApi } from "./fake-github.ts";
import { startTestStation, type TestStation } from "./helpers.ts";

const fakeCloudflared = {
  running: false,
  error: null as string | null,
  start(): void {
    this.running = true;
  },
  async stop(): Promise<void> {
    this.running = false;
  },
};

async function fakeCloudflareFetch(): Promise<Response> {
  return new Response(
    JSON.stringify({
      success: false,
      errors: [{ message: "bad token" }],
      result: null,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

let station: TestStation;
let fakeGithub: FakeGitHubApi;
let fakeGithubUrl: string;

beforeAll(async () => {
  fakeGithub = new FakeGitHubApi();
  fakeGithubUrl = "https://hooks.example.com/github";
  station = await startTestStation({
    core: {
      github: {
        fetch: fakeGithub.fetch,
        webhookUrl: () => fakeGithubUrl,
      },
      notifications: {
        fetch: async () => new Response("ok"),
      },
      cloudflare: {
        fetch: fakeCloudflareFetch,
        cloudflared: fakeCloudflared,
      },
    },
  });
});

afterAll(async () => {
  await station.close();
});

async function withUiFetch<T>(run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) {
      return originalFetch(`${station.managementBase}${input}`, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function expectApiError(fn: () => Promise<unknown>): Promise<ApiError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("Expected an ApiError");
}

describe("dashboard api client", () => {
  test("covers the management routes", async () => {
    await withUiFetch(async () => {
      expect((await api.meta()).dataDir).toBe(":memory:");
      expect((await api.apps()).apps).toEqual([]);
      expect((await api.cloudflare()).cloudflare.connected).toBe(false);
      expect(
        (await api.systemHealth()).health.sample.cpu.cores,
      ).toBeGreaterThan(0);

      const { app } = await api.createApp({
        name: "ui-client-app",
        repoUrl: "https://github.com/acme/ui-client",
      });
      expect(app.name).toBe("ui-client-app");
      const updatedApp = await api.updateApp(app.id, {
        outputDirectory: "dist",
        healthPath: "/health",
      });
      expect(updatedApp.app.outputDirectory).toBe("dist");
      expect(updatedApp.app.healthPath).toBe("/health");
      const duplicate = await expectApiError(() =>
        api.createApp({
          name: "ui-client-app",
          repoUrl: "https://github.com/acme/other",
        }),
      );
      expect(duplicate.status).toBe(409);
      expect(duplicate.code).toBe("APP_EXISTS");

      expect((await api.env(app.id)).env).toEqual({
        staging: [],
        production: [],
      });
      const saved = await api.saveEnv(app.id, "staging", [
        { key: "LOG_LEVEL", value: "debug" },
      ]);
      expect(saved.applied).toBe(false);
      expect((await api.env(app.id)).env.staging).toEqual(saved.vars);

      const createdToken = await api.createToken(app.id, { label: "CI" });
      expect(createdToken.deployToken.label).toBe("CI");
      expect((await api.tokens(app.id)).deployTokens).toHaveLength(1);
      const revoked = await api.revokeToken(createdToken.deployToken.id);
      expect(revoked.deployToken.revokedAt).not.toBeNull();

      expect((await api.snapshots(app.id)).snapshots).toEqual([]);
      const { snapshot } = await api.createSnapshot(app.id, "staging");
      expect(snapshot.environment).toBe("staging");
      expect(
        (await api.snapshots(app.id)).snapshots.map((item) => item.id),
      ).toEqual([snapshot.id]);
      const { drill } = await api.drillSnapshot(app.id, snapshot.id);
      expect(drill.files).toEqual([]);
      const restored = await api.restoreSnapshot(app.id, snapshot.id);
      expect(restored.snapshot.id).toBe(snapshot.id);
      const uploadError = await expectApiError(() =>
        api.uploadSnapshot(app.id, snapshot.id),
      );
      expect(uploadError.status).toBe(409);
      expect(uploadError.code).toBe("STORAGE_NOT_CONFIGURED");

      expect((await api.deployments(app.id)).deployments).toEqual([]);
      const { deployment } = await api.deploy(
        app.id,
        "staging",
        "refs/heads/main",
        "c".repeat(40),
      );
      expect(deployment.status).toBe("queued");
      expect(
        (await api.deployments(app.id, "staging")).deployments.map(
          (item) => item.id,
        ),
      ).toEqual([deployment.id]);
      expect((await api.deployment(deployment.id)).deployment.id).toBe(
        deployment.id,
      );
      expect((await api.logs(deployment.id)).lines).toEqual([]);
      expect(
        (await api.activity()).deployments.map((item) => item.id),
      ).toContain(deployment.id);

      const streamed: string[] = [];
      const iterator = await api.logsStream(deployment.id);
      const consuming = (async () => {
        for await (const event of iterator) streamed.push(event.line);
      })();
      station.core.logs.append(deployment.id, "client log line");
      expect(await station.core.queue.processNext()).toBe(true);
      await consuming;
      expect(streamed).toEqual(["client log line"]);
      expect((await api.logs(deployment.id)).lines).toEqual([
        "client log line",
      ]);

      const runtimeTarget = {
        appId: app.id,
        appName: app.name,
        environment: "staging" as const,
      };
      station.core.runtimeLogs.append(runtimeTarget, "app boot line");
      expect((await api.appLogs(app.id, "staging")).lines).toEqual([
        "app boot line",
      ]);

      const appStreamController = new AbortController();
      const appLines: string[] = [];
      const appIterator = await api.appLogsStream(app.id, "staging", {
        signal: appStreamController.signal,
      });
      const consumingAppLogs = (async () => {
        try {
          for await (const event of appIterator) {
            appLines.push(event.line);
            if (event.line === "app live line") appStreamController.abort();
          }
        } catch (error) {
          if (!appStreamController.signal.aborted) throw error;
        }
      })();
      station.core.runtimeLogs.append(runtimeTarget, "app live line");
      await consumingAppLogs;
      expect(appLines).toEqual(["app boot line", "app live line"]);

      const release = station.core.releases.create({
        appId: app.id,
        gitSha: "a".repeat(40),
        gitRef: "refs/heads/main",
        bunVersion: process.versions.bun,
        artifactPath: "/tmp/fake-app.aot",
        artifactBytes: 123,
      });
      station.core.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref: release.gitRef,
        sha: release.gitSha,
        trigger: "dashboard",
        releaseId: release.id,
      });
      expect(await station.core.queue.processNext()).toBe(true);
      expect((await api.versions(app.id)).versions[0]?.stagingCurrent).toBe(
        true,
      );
      const promoted = await api.promote(app.id, release.id);
      expect(promoted.deployment.environment).toBe("production");
      expect(promoted.deployment.trigger).toBe("promote");
      expect(await station.core.queue.processNext()).toBe(true);

      expect((await api.customDomains(app.id)).domains).toEqual([]);
      const domainError = await expectApiError(() =>
        api.addCustomDomain(app.id, "staging", "api.other.org"),
      );
      expect(domainError.status).toBe(409);
      expect(domainError.code).toBe("CLOUDFLARE_NOT_CONNECTED");
      const missingDomain = await expectApiError(() =>
        api.removeCustomDomain("missing"),
      );
      expect(missingDomain.status).toBe(404);
      expect(missingDomain.code).toBe("CUSTOM_DOMAIN_NOT_FOUND");

      const renamedSubdomain = await api.setSubdomain(
        app.id,
        "production",
        "www",
      );
      expect(renamedSubdomain.environment).toMatchObject({
        name: "production",
        subdomain: "www",
      });
      expect(
        (await api.apps()).apps
          .find((item) => item.id === app.id)
          ?.environments.find((item) => item.name === "production")?.subdomain,
      ).toBe("www");
      const invalidSubdomain = await expectApiError(() =>
        api.setSubdomain(app.id, "production", "bad subdomain"),
      );
      expect(invalidSubdomain.status).toBe(400);
      expect(invalidSubdomain.code).toBe("INVALID_SUBDOMAIN");
      const resetSubdomain = await api.setSubdomain(app.id, "production", null);
      expect(resetSubdomain.environment.subdomain).toBeNull();

      const cloudflareError = await expectApiError(() =>
        api.connectCloudflare("token", "example.com"),
      );
      expect(cloudflareError.status).toBe(502);
      expect(cloudflareError.code).toBe("CLOUDFLARE_API_ERROR");
      const tokenConnected = await api.connectCloudflareToken("tunnel-token");
      expect(tokenConnected.cloudflare.connected).toBe(true);
      expect(tokenConnected.cloudflare.mode).toBe("token");
      expect((await api.syncCloudflare()).cloudflare.mode).toBe("token");
      expect((await api.disconnectCloudflare()).cloudflare.connected).toBe(
        false,
      );

      expect((await api.notifications()).notifications).toEqual({
        webhookUrl: null,
        provider: null,
      });
      const badWebhook = await expectApiError(() =>
        api.configureNotifications("ftp://example.org"),
      );
      expect(badWebhook.status).toBe(400);
      expect(badWebhook.code).toBe("INVALID_NOTIFICATION_URL");
      const configured = await api.configureNotifications(
        "https://hooks.example.org/abc",
      );
      expect(configured.notifications.provider).toBe("json");
      expect((await api.testNotification()).ok).toBe(true);
      expect((await api.configureNotifications(null)).notifications).toEqual({
        webhookUrl: null,
        provider: null,
      });

      const runtimes = (await api.runtimes()).runtimes;
      expect(runtimes).toContainEqual(
        expect.objectContaining({
          version: process.versions.bun,
          base: true,
        }),
      );
      const badVersion = await expectApiError(() => api.installRuntime("nope"));
      expect(badVersion.code).toBe("INVALID_BUN_VERSION");
      const missingRuntime = await expectApiError(() =>
        api.rebuildOnRuntime("9.9.9"),
      );
      expect(missingRuntime.status).toBe(404);
      expect(missingRuntime.code).toBe("RUNTIME_NOT_FOUND");
      const inUse = await expectApiError(() =>
        api.removeRuntime(process.versions.bun),
      );
      expect(inUse.status).toBe(409);
      expect(inUse.code).toBe("RUNTIME_IN_USE");

      await api.deleteApp(app.id);
      const missingApp = await expectApiError(() =>
        api.saveEnv(app.id, "staging", []),
      );
      expect(missingApp.status).toBe(404);
      expect(missingApp.code).toBe("APP_NOT_FOUND");
    });
  });

  test("connects GitHub, syncs app webhooks and verifies pushes with its secret", async () => {
    await withUiFetch(async () => {
      expect((await api.github()).github.connected).toBe(false);

      const bad = await expectApiError(() => api.connectGitHub("wrong-token"));
      expect(bad.status).toBe(400);
      expect(bad.code).toBe("GITHUB_TOKEN_INVALID");

      const { app } = await api.createApp({
        name: "hook-app",
        repoUrl: "https://github.com/acme/hook-app",
      });
      const connected = await api.connectGitHub("good-token");
      expect(connected.github.connected).toBe(true);
      expect(connected.github.login).toBe("alice");
      expect(connected.github.webhookUrl).toBe(fakeGithubUrl);
      expect(connected.github.lastSyncError).toBeNull();
      expect(connected.github.webhooks.length).toBeGreaterThan(0);
      for (const webhook of connected.github.webhooks) {
        expect(fakeGithub.findHook(webhook.repo, webhook.hookId)).toBeDefined();
      }
      const hook = connected.github.webhooks.find(
        (webhook) => webhook.appId === app.id,
      );
      expect(hook).toBeDefined();
      expect(hook?.repo).toBe("acme/hook-app");
      expect(hook?.url).toBe(fakeGithubUrl);
      const remote = fakeGithub.findHook("acme/hook-app", hook!.hookId);
      expect(remote?.config.secret).toBe(station.core.github.webhookSecret()!);

      const secret = station.core.github.webhookSecret();
      expect(secret).not.toBeNull();
      const payload = JSON.stringify({
        ref: "refs/heads/main",
        after: "f".repeat(40),
        deleted: false,
        repository: { full_name: "acme/hook-app" },
      });
      const signature = `sha256=${createHmac("sha256", secret!).update(payload).digest("hex")}`;
      const pushed = await fetch(`${station.deployBase}/github`, {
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

      await api.deleteApp(app.id);
      expect(
        fakeGithub.findHook("acme/hook-app", hook!.hookId),
      ).toBeUndefined();
      const afterDelete = await api.github();
      expect(
        afterDelete.github.webhooks.some((webhook) => webhook.appId === app.id),
      ).toBe(false);

      const synced = await api.syncGitHub();
      expect(synced.github.lastSyncError).toBeNull();
      const disconnected = await api.disconnectGitHub();
      expect(disconnected.github.connected).toBe(false);
      expect(fakeGithub.hookCount()).toBe(0);

      const unconfigured = await fetch(`${station.deployBase}/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
        },
        body: payload,
      });
      expect(unconfigured.status).toBe(503);
      expect(
        ((await unconfigured.json()) as { error: { code: string } }).error.code,
      ).toBe("WEBHOOK_NOT_CONFIGURED");
    });
  });
});
