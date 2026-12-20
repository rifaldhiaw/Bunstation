import { describe, expect, test } from "bun:test";
import type { Deployment } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { DeployQueue } from "../src/services/deploy-queue.ts";
import { NotificationsService } from "../src/services/notifications.ts";
import { waitFor } from "./helpers.ts";

interface SentCall {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

class FakeWebhook {
  readonly calls: SentCall[] = [];
  status = 200;
  throwError: string | null = null;

  fetch = async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    if (this.throwError !== null) throw new Error(this.throwError);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<
      string,
      unknown
    >;
    this.calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body,
    });
    return new Response("ok", { status: this.status });
  };
}

function createHarness(appName?: (appId: string) => string | null) {
  const db = openDatabase(":memory:");
  const webhook = new FakeWebhook();
  const logs: string[] = [];
  const service = new NotificationsService(db, {
    fetch: webhook.fetch,
    log: (line) => logs.push(line),
    timeoutMs: 1000,
    appName,
  });
  return { db, webhook, logs, service };
}

const FAILED: Deployment = {
  id: "dep-1",
  appId: "app-1",
  environment: "production",
  ref: "refs/heads/main",
  sha: "a".repeat(40),
  trigger: "promote",
  status: "failed",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:01.000Z",
  finishedAt: "2026-01-01T00:00:02.000Z",
  error: "Health check failed",
  releaseId: null,
};

describe("NotificationsService", () => {
  test("configures and clears a webhook URL with validation", async () => {
    const { service } = createHarness();
    expect(service.status()).toEqual({ webhookUrl: null, provider: null });

    expect(
      service.configure({ webhookUrl: "  https://hooks.example.org/abc  " }),
    ).toEqual({
      webhookUrl: "https://hooks.example.org/abc",
      provider: "json",
    });
    expect(service.status()).toEqual({
      webhookUrl: "https://hooks.example.org/abc",
      provider: "json",
    });

    expect(
      service.configure({
        webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
      }),
    ).toEqual({
      webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
      provider: "slack",
    });
    expect(
      service.configure({
        webhookUrl: "https://discord.com/api/webhooks/123456/abc",
      }),
    ).toEqual({
      webhookUrl: "https://discord.com/api/webhooks/123456/abc",
      provider: "discord",
    });
    expect(
      service.configure({
        webhookUrl: "https://ptb.discord.com/api/webhooks/123456/abc",
      }),
    ).toEqual({
      webhookUrl: "https://ptb.discord.com/api/webhooks/123456/abc",
      provider: "discord",
    });

    expect(() =>
      service.configure({ webhookUrl: "ftp://hooks.example.org" }),
    ).toThrow("http(s) URL");
    expect(() => service.configure({ webhookUrl: "not a url" })).toThrow(
      "http(s) URL",
    );
    expect(() => service.configure({ webhookUrl: 5 })).toThrow("http(s) URL");
    for (const bad of [
      { webhookUrl: "ftp://hooks.example.org" },
      { webhookUrl: "not a url" },
      { webhookUrl: `https://example.org/${"a".repeat(2100)}` },
    ]) {
      try {
        service.configure(bad);
        throw new Error("Expected configure to throw");
      } catch (error) {
        expect(error).toMatchObject({
          code: "INVALID_NOTIFICATION_URL",
          status: 400,
        });
      }
    }

    expect(service.configure({ webhookUrl: "  " })).toEqual({
      webhookUrl: null,
      provider: null,
    });
    expect(service.configure({ webhookUrl: null })).toEqual({
      webhookUrl: null,
      provider: null,
    });
  });

  test("formats failed deploy messages for Slack and Discord webhooks", async () => {
    const { service, webhook } = createHarness((appId) =>
      appId === "app-1" ? "api" : null,
    );

    service.configure({
      webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
    });
    await service.notifyDeployFailed(FAILED);
    expect(webhook.calls).toHaveLength(1);
    const slackText = String(webhook.calls[0]!.body.text);
    expect(slackText).toContain("Bunstation deploy failed: api (production)");
    expect(slackText).toContain("Health check failed");
    expect(slackText).toContain(`ref: refs/heads/main @ ${"a".repeat(7)}`);
    expect(slackText).toContain("trigger: promote");
    expect(slackText).toContain("deployment: dep-1");
    expect(webhook.calls[0]!.body.event).toBeUndefined();

    expect(await service.test()).toEqual({ ok: true });
    expect(webhook.calls[1]!.body).toEqual({
      text: expect.stringContaining("Bunstation notification test"),
    });

    service.configure({
      webhookUrl: "https://discord.com/api/webhooks/123456/abc",
    });
    await service.notifyDeployFailed({
      ...FAILED,
      error: "@everyone exploded",
    });
    expect(webhook.calls).toHaveLength(3);
    const discord = webhook.calls[2]!;
    expect(discord.body.allowed_mentions).toEqual({ parse: [] });
    const discordText = String(discord.body.content);
    expect(discordText).toContain("Bunstation deploy failed: api (production)");
    expect(discordText).toContain("@everyone exploded");
    expect(discord.body.event).toBeUndefined();

    expect(await service.test()).toEqual({ ok: true });
    expect(webhook.calls[3]!.body).toEqual({
      content: expect.stringContaining("Bunstation notification test"),
      allowed_mentions: { parse: [] },
    });

    await service.notifyDeployFailed({ ...FAILED, error: "e".repeat(3000) });
    const truncated = String(webhook.calls[4]!.body.content);
    expect(truncated.length).toBeLessThanOrEqual(1800);
    expect(truncated.endsWith("...")).toBe(true);

    await service.notifyDeployFailed({ ...FAILED, appId: "deleted-app" });
    expect(String(webhook.calls[5]!.body.content)).toContain(
      "Bunstation deploy failed: deleted-app (production)",
    );
  });

  test("sends failed deploy payloads and logs delivery failures", async () => {
    const { service, webhook, logs } = createHarness();
    await service.notifyDeployFailed(FAILED);
    expect(webhook.calls).toHaveLength(0);

    service.configure({ webhookUrl: "https://hooks.example.org/abc" });
    await service.notifyDeployFailed(FAILED);
    expect(webhook.calls).toHaveLength(1);
    expect(webhook.calls[0]!.url).toBe("https://hooks.example.org/abc");
    expect(webhook.calls[0]!.headers.get("content-type")).toBe(
      "application/json",
    );
    expect(webhook.calls[0]!.body).toMatchObject({
      event: "deploy.failed",
      deploymentId: "dep-1",
      appId: "app-1",
      environment: "production",
      ref: "refs/heads/main",
      trigger: "promote",
      error: "Health check failed",
      finishedAt: "2026-01-01T00:00:02.000Z",
    });

    webhook.status = 500;
    await service.notifyDeployFailed(FAILED);
    expect(logs.at(-1)).toContain("failed to send deploy dep-1");
    expect(logs.at(-1)).toContain("HTTP 500");

    webhook.throwError = "network down";
    await service.notifyDeployFailed(FAILED);
    expect(logs.at(-1)).toContain("network down");
  });

  test("test() needs a configured URL and reports delivery errors", async () => {
    const { service, webhook } = createHarness();
    await expect(service.test()).rejects.toMatchObject({
      code: "NOTIFICATIONS_NOT_CONFIGURED",
      status: 409,
    });

    service.configure({ webhookUrl: "https://hooks.example.org/abc" });
    expect(await service.test()).toEqual({ ok: true });
    expect(webhook.calls.at(-1)?.body).toMatchObject({ event: "test" });

    webhook.status = 503;
    await expect(service.test()).rejects.toMatchObject({
      code: "NOTIFICATION_FAILED",
      status: 502,
    });

    webhook.throwError = "connection refused";
    await expect(service.test()).rejects.toMatchObject({
      code: "NOTIFICATION_FAILED",
      status: 502,
    });
  });

  test("the deploy queue notifies only failed deploys", async () => {
    const db = openDatabase(":memory:");
    const apps = new AppService(db, { portStart: 21000, portEnd: 21099 });
    const app = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const webhook = new FakeWebhook();
    const service = new NotificationsService(db, {
      fetch: webhook.fetch,
      log: () => {},
    });
    service.configure({ webhookUrl: "https://hooks.example.org/abc" });

    let fail = false;
    const queue = new DeployQueue(
      db,
      {
        run: async () => {
          if (fail) throw new Error("Health check failed");
          return { releaseId: null };
        },
      },
      {
        onFailed: (deployment) => {
          void service.notifyDeployFailed(deployment);
        },
      },
    );

    const okDeploy = queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      trigger: "webhook",
    });
    expect(await queue.processNext()).toBe(true);
    expect(queue.getDeployment(okDeploy.id)?.status).toBe("live");
    expect(webhook.calls).toHaveLength(0);

    fail = true;
    const failedDeploy = queue.enqueue({
      appId: app.id,
      environment: "production",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      trigger: "promote",
    });
    expect(await queue.processNext()).toBe(true);
    expect(queue.getDeployment(failedDeploy.id)?.status).toBe("failed");
    await waitFor(() => webhook.calls.length === 1);
    expect(webhook.calls[0]!.body).toMatchObject({
      event: "deploy.failed",
      deploymentId: failedDeploy.id,
      appId: app.id,
      environment: "production",
      trigger: "promote",
      error: "Health check failed",
    });
  });
});
