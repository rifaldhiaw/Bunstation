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

let station: TestStation;
let fakeGithub: FakeGitHubApi;
let fakeGithubUrl: string;

beforeAll(async () => {
  fakeGithub = new FakeGitHubApi();
  fakeGithubUrl = "https://hooks.example.com/github";
  station = await startTestStation({
    core: {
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
      github: { fetch: fakeGithub.fetch, webhookUrl: () => fakeGithubUrl },
      envTemplates: {
        fetch: async (input) => {
          const href =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const url = new URL(href);
          if (url.pathname === "/repos/acme/template-app") {
            return Response.json({ default_branch: "main" });
          }
          if (url.pathname === "/repos/acme/template-app/contents") {
            return Response.json([
              { name: "package.json", type: "file" },
              { name: ".env.example", type: "file" },
            ]);
          }
          if (url.pathname.endsWith("/contents/package.json")) {
            const pkg = JSON.stringify({
              devDependencies: { vite: "^8.0.0" },
              scripts: { build: "vite build" },
            });
            return Response.json({
              encoding: "base64",
              size: pkg.length,
              content: Buffer.from(pkg).toString("base64"),
            });
          }
          if (url.pathname.endsWith("/contents/.env.example")) {
            const content = "TEMPLATE_KEY=1\n";
            return Response.json({
              encoding: "base64",
              size: content.length,
              content: Buffer.from(content).toString("base64"),
            });
          }
          return Response.json({ message: "Not Found" }, { status: 404 });
        },
      },
      notifications: { fetch: async () => new Response("ok") },
      cloudflare: {
        fetch: async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ message: "bad token" }],
              result: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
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
      expect((await api.meta()).upgradeSupported).toBe(true);
      expect((await api.health()).ok).toBe(true);
      expect((await api.updateStatus()).update).toMatchObject({
        latest: "9.9.9",
        updateAvailable: true,
        error: null,
        upgrading: false,
      });
      expect((await api.checkUpdate()).update.latest).toBe("9.9.9");
      expect((await api.upgrade("v1.2.3")).upgrade.release).toBe("v1.2.3");
      expect(await expectApiError(() => api.upgrade())).toMatchObject({
        status: 409,
        code: "UPGRADE_IN_PROGRESS",
      });
      expect((await api.apps()).apps).toEqual([]);
      expect((await api.cloudflare()).cloudflare.connected).toBe(false);
      expect(
        (await api.systemHealth()).health.sample.cpu.cores,
      ).toBeGreaterThan(0);

      const { app } = await api.createApp({
        name: "ui-client-app",
        repoUrl: "https://github.com/acme/ui-client",
        deployMode: "ci",
      });
      expect(app.deployMode).toBe("ci");
      const updatedApp = await api.updateApp(app.id, {
        outputDirectory: "dist",
        artifactMode: "bundle",
        deployMode: "push",
      });
      expect(updatedApp.app).toMatchObject({
        outputDirectory: "dist",
        artifactMode: "bundle",
        deployMode: "push",
      });
      expect(
        await expectApiError(() =>
          api.createApp({
            name: "ui-client-app",
            repoUrl: "https://github.com/acme/other",
          }),
        ),
      ).toMatchObject({ status: 409, code: "APP_EXISTS" });

      expect((await api.env(app.id)).env).toEqual({
        staging: [],
        production: [],
      });
      const saved = await api.saveEnv(app.id, "staging", [
        { key: "LOG_LEVEL", value: "debug" },
      ]);
      expect(saved.applied).toBe(false);

      const createdToken = await api.createToken(app.id, { label: "CI" });
      expect((await api.tokens(app.id)).deployTokens).toHaveLength(1);
      expect(
        (await api.revokeToken(createdToken.deployToken.id)).deployToken
          .revokedAt,
      ).not.toBeNull();

      expect((await api.snapshots(app.id)).snapshots).toEqual([]);
      const { snapshot } = await api.createSnapshot(app.id, "staging");
      expect(
        (await api.drillSnapshot(app.id, snapshot.id)).drill.files,
      ).toEqual([]);
      expect((await api.restoreSnapshot(app.id, snapshot.id)).snapshot.id).toBe(
        snapshot.id,
      );
      expect(
        await expectApiError(() => api.uploadSnapshot(app.id, snapshot.id)),
      ).toMatchObject({ status: 409, code: "STORAGE_NOT_CONFIGURED" });

      expect((await api.deployments(app.id)).deployments).toEqual([]);
      const { deployment } = await api.deploy(
        app.id,
        "staging",
        "refs/heads/main",
        "c".repeat(40),
      );
      expect(
        (await api.deployments(app.id, "staging")).deployments[0]?.id,
      ).toBe(deployment.id);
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

      const runtimeTarget = {
        appId: app.id,
        appName: app.name,
        environment: "staging" as const,
      };
      station.core.runtimeLogs.append(runtimeTarget, "app boot line");
      expect((await api.appLogs(app.id, "staging")).lines).toEqual([
        "app boot line",
      ]);
      const controller = new AbortController();
      const appLines: string[] = [];
      const appIterator = await api.appLogsStream(app.id, "staging", {
        signal: controller.signal,
      });
      const consumingAppLogs = (async () => {
        try {
          for await (const event of appIterator) {
            appLines.push(event.line);
            if (event.line === "app live line") controller.abort();
          }
        } catch (error) {
          if (!controller.signal.aborted) throw error;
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
        artifactKind: "aot",
        startScript: false,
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
      expect((await api.promote(app.id, release.id)).deployment).toMatchObject({
        environment: "production",
        trigger: "promote",
      });
      expect(await station.core.queue.processNext()).toBe(true);

      expect((await api.customDomains(app.id)).domains).toEqual([]);
      expect(
        await expectApiError(() =>
          api.addCustomDomain(app.id, "staging", "api.other.org"),
        ),
      ).toMatchObject({ status: 409, code: "CLOUDFLARE_NOT_CONNECTED" });
      expect(
        await expectApiError(() => api.removeCustomDomain("missing")),
      ).toMatchObject({ status: 404, code: "CUSTOM_DOMAIN_NOT_FOUND" });
      expect(
        (await api.setSubdomain(app.id, "production", "www")).environment
          .subdomain,
      ).toBe("www");
      expect(
        await expectApiError(() =>
          api.setSubdomain(app.id, "production", "bad subdomain"),
        ),
      ).toMatchObject({ status: 400, code: "INVALID_SUBDOMAIN" });
      expect(
        (await api.setSubdomain(app.id, "production", null)).environment
          .subdomain,
      ).toBeNull();

      expect(
        await expectApiError(() =>
          api.connectCloudflare("token", "example.com"),
        ),
      ).toMatchObject({ status: 502, code: "CLOUDFLARE_API_ERROR" });
      expect(
        (await api.connectCloudflareToken("tunnel-token")).cloudflare.mode,
      ).toBe("token");
      expect(
        await expectApiError(() => api.setCloudflareDashboardAccess(true)),
      ).toMatchObject({ status: 409, code: "CLOUDFLARE_API_MODE_REQUIRED" });
      expect(
        await expectApiError(() =>
          api.setCloudflareDashboardSubdomain("studio"),
        ),
      ).toMatchObject({ status: 409, code: "CLOUDFLARE_API_MODE_REQUIRED" });
      await api.syncCloudflare();
      expect((await api.disconnectCloudflare()).cloudflare.connected).toBe(
        false,
      );

      expect((await api.notifications()).notifications).toEqual({
        webhookUrl: null,
        provider: null,
      });
      expect(
        await expectApiError(() =>
          api.configureNotifications("ftp://example.org"),
        ),
      ).toMatchObject({ status: 400, code: "INVALID_NOTIFICATION_URL" });
      expect(
        (await api.configureNotifications("https://hooks.example.org/abc"))
          .notifications.provider,
      ).toBe("json");
      expect((await api.testNotification()).ok).toBe(true);
      expect(
        (await api.configureNotifications(null)).notifications.webhookUrl,
      ).toBeNull();

      expect((await api.runtimes()).runtimes).toContainEqual(
        expect.objectContaining({ version: process.versions.bun, base: true }),
      );
      expect(
        await expectApiError(() => api.installRuntime("nope")),
      ).toMatchObject({ code: "INVALID_BUN_VERSION" });
      expect(
        await expectApiError(() => api.rebuildOnRuntime("9.9.9")),
      ).toMatchObject({ status: 404, code: "RUNTIME_NOT_FOUND" });
      expect(
        await expectApiError(() => api.removeRuntime(process.versions.bun)),
      ).toMatchObject({ status: 409, code: "RUNTIME_IN_USE" });

      await api.deleteApp(app.id);
      expect(
        await expectApiError(() => api.saveEnv(app.id, "staging", [])),
      ).toMatchObject({ status: 404, code: "APP_NOT_FOUND" });
    });
  });

  test("scans env templates and creates apps with env vars", async () => {
    await withUiFetch(async () => {
      const inspection = await api.inspectRepo(
        "https://github.com/acme/template-app",
      );
      expect(inspection.repo?.defaultBranch).toBe("main");
      expect(inspection.signals).toMatchObject({
        vite: true,
        nitro: false,
        reactRouter: false,
        hasPackageJson: true,
      });
      expect(inspection.template?.file).toBe(".env.example");
      const scan = await api.scanEnvTemplate(
        "https://github.com/acme/template-app",
      );
      expect(scan.reason).toBeNull();
      expect(scan.template?.file).toBe(".env.example");
      expect(scan.template?.keys).toEqual([
        { key: "TEMPLATE_KEY", defaultValue: "1", optional: false },
      ]);
      expect(
        await api.scanEnvTemplate("https://github.com/acme/missing-template"),
      ).toMatchObject({ template: null, reason: expect.any(String) });

      const { app } = await api.createApp({
        name: "ui-env-app",
        repoUrl: "https://github.com/acme/ui-env-app",
        env: {
          staging: [{ key: "TEMPLATE_KEY", value: "staging" }],
          production: [{ key: "TEMPLATE_KEY", value: "production" }],
        },
      });
      expect((await api.env(app.id)).env).toEqual({
        staging: [{ key: "TEMPLATE_KEY", value: "staging" }],
        production: [{ key: "TEMPLATE_KEY", value: "production" }],
      });
      expect((await api.envTemplate(app.id)).template).toBeNull();
      station.core.envTemplates.record(app.id, scan.template!);
      expect((await api.envTemplate(app.id)).template).toEqual(scan.template);

      expect(
        await expectApiError(() =>
          api.createApp({
            name: "ui-bad-env-app",
            repoUrl: "https://github.com/acme/ui-bad-env-app",
            env: { staging: [{ key: "PORT", value: "3000" }] },
          }),
        ),
      ).toMatchObject({ status: 400, code: "RESERVED_ENV_KEY" });
      expect(
        (await api.apps()).apps.some((item) => item.name === "ui-bad-env-app"),
      ).toBe(false);
      await api.deleteApp(app.id);
    });
  });

  test("connects GitHub, syncs app webhooks and verifies pushes with its secret", async () => {
    await withUiFetch(async () => {
      expect((await api.github()).github.connected).toBe(false);
      expect(
        await expectApiError(() => api.connectGitHub("wrong-token")),
      ).toMatchObject({ status: 400, code: "GITHUB_TOKEN_INVALID" });
      const { app } = await api.createApp({
        name: "hook-app",
        repoUrl: "https://github.com/acme/hook-app",
      });
      const connected = await api.connectGitHub("good-token");
      expect(connected.github).toMatchObject({
        connected: true,
        login: "alice",
        webhookUrl: fakeGithubUrl,
        lastSyncError: null,
      });
      const hook = connected.github.webhooks.find(
        (webhook) => webhook.appId === app.id,
      );
      expect(hook).toMatchObject({ repo: "acme/hook-app", url: fakeGithubUrl });
      expect(
        fakeGithub.findHook("acme/hook-app", hook!.hookId)?.config.secret,
      ).toBe(station.core.github.webhookSecret()!);

      const payload = JSON.stringify({
        ref: "refs/heads/main",
        after: "f".repeat(40),
        deleted: false,
        repository: { full_name: "acme/hook-app" },
      });
      const signature = `sha256=${createHmac("sha256", station.core.github.webhookSecret()!).update(payload).digest("hex")}`;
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
      expect(
        ((await pushed.json()) as { queued: Array<{ app: string }> }).queued[0]
          ?.app,
      ).toBe("hook-app");

      await api.deleteApp(app.id);
      expect(
        fakeGithub.findHook("acme/hook-app", hook!.hookId),
      ).toBeUndefined();
      await api.syncGitHub();
      expect((await api.disconnectGitHub()).github.connected).toBe(false);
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
    });
  });
});
