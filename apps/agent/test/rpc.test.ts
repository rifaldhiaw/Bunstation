import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  contract,
  deployContract,
  parseApiErrorBody,
  type ApiContractClient,
  type DeployContractClient,
} from "@bunstation/api";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";
import { FakeGitHubApi } from "./fake-github.ts";
import { startTestStation, type TestStation } from "./helpers.ts";

let station: TestStation;
let core: TestStation["core"];
let base: string;
let deployBase: string;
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
    },
  });
  core = station.core;
  base = station.managementBase;
  deployBase = station.deployBase;
});

afterAll(async () => {
  await station.close();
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
