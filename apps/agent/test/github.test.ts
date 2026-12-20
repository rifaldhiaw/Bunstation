import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { GitHubService } from "../src/integrations/github.ts";
import { SecretBox } from "../src/lib/secrets.ts";
import { FakeGitHubApi } from "./fake-github.ts";

let db: Database;
let apps: AppService;
let secrets: SecretBox;
let fake: FakeGitHubApi;
let webhookUrl: string | null;
let github: GitHubService;

beforeEach(() => {
  db = openDatabase(":memory:");
  apps = new AppService(db, { portStart: 27000, portEnd: 27099 });
  secrets = SecretBox.ephemeral();
  fake = new FakeGitHubApi();
  webhookUrl = "https://hooks.example.com/github";
  github = new GitHubService(db, apps, secrets, {
    fetch: fake.fetch,
    webhookUrl: () => webhookUrl,
  });
});

afterEach(() => {
  db.close();
});

async function connect(): Promise<void> {
  await github.connect({ token: "good-token" });
}

describe("GitHubService", () => {
  test("verifies the token and stores it encrypted with its webhook secret", async () => {
    await expect(github.connect({})).rejects.toMatchObject({
      code: "INVALID_GITHUB_TOKEN",
      status: 400,
    });
    await expect(github.connect({ token: "bad token" })).rejects.toMatchObject({
      code: "INVALID_GITHUB_TOKEN",
      status: 400,
    });
    await expect(
      github.connect({ token: "wrong-token" }),
    ).rejects.toMatchObject({ code: "GITHUB_TOKEN_INVALID", status: 400 });
    expect(github.status().connected).toBe(false);

    const status = await github.connect({ token: "good-token" });
    expect(status.connected).toBe(true);
    expect(status.login).toBe("alice");
    expect(status.webhookUrl).toBe(webhookUrl);
    expect(status.webhooks).toEqual([]);
    expect(JSON.stringify(status)).not.toContain("good-token");

    const row = db
      .query("SELECT token_encrypted, webhook_secret_encrypted FROM github")
      .get() as { token_encrypted: string; webhook_secret_encrypted: string };
    expect(row.token_encrypted).not.toContain("good-token");
    expect(secrets.decrypt(row.token_encrypted)).toBe("good-token");

    const secret = github.webhookSecret();
    expect(secret).not.toBeNull();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.decrypt(row.webhook_secret_encrypted)).toBe(secret!);

    const verify = fake.requests.find(
      (request) => request.method === "GET" && request.path === "/user",
    );
    expect(verify?.headers.get("user-agent")).toBe("Bunstation");
    expect(verify?.headers.get("x-github-api-version")).toBe("2022-11-28");

    await connect();
    expect(github.webhookSecret()).toBe(secret!);
  });

  test("exposes the stored token for source fetches", async () => {
    expect(github.accessToken()).toBeNull();
    await connect();
    expect(github.accessToken()).toBe("good-token");
    expect(JSON.stringify(github.status())).not.toContain("good-token");
    await github.disconnect();
    expect(github.accessToken()).toBeNull();
  });

  test("creates webhooks for existing and new apps", async () => {
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const status = await github.connect({ token: "good-token" });

    expect(status.webhooks).toHaveLength(1);
    expect(status.webhooks[0]?.appName).toBe("api");
    expect(status.webhooks[0]?.repo).toBe("acme/api");
    expect(status.webhooks[0]?.url).toBe(webhookUrl!);
    const hook = fake.findHook("acme/api", status.webhooks[0]!.hookId);
    expect(hook).toBeDefined();
    expect(hook?.active).toBe(true);
    expect(hook?.events).toEqual(["push"]);
    expect(hook?.config).toEqual({
      url: webhookUrl!,
      content_type: "json",
      secret: github.webhookSecret()!,
      insecure_ssl: "0",
    });

    apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    await github.trySync();
    const synced = github.status();
    expect(synced.webhooks.map((item) => item.repo).sort()).toEqual([
      "acme/api",
      "acme/web",
    ]);
    expect(synced.lastSyncError).toBeNull();
    expect(synced.lastSyncAt).not.toBeNull();
    expect(fake.hooksFor("acme/web")).toHaveLength(1);

    const row = db
      .query("SELECT app_id FROM github_webhooks WHERE app_id = ?")
      .get(api.id) as { app_id: string } | null;
    expect(row?.app_id).toBe(api.id);
  });

  test("adopts an existing hook with the same URL instead of creating another", async () => {
    apps.create({
      name: "existing",
      repoUrl: "https://github.com/acme/existing",
    });
    fake.addHook("acme/existing", webhookUrl!, 77);

    const status = await github.connect({ token: "good-token" });
    expect(status.webhooks).toHaveLength(1);
    expect(status.webhooks[0]?.hookId).toBe(77);
    expect(fake.hooksFor("acme/existing")).toHaveLength(1);
    expect(
      fake.requests.some(
        (request) =>
          request.method === "POST" &&
          request.path === "/repos/acme/existing/hooks",
      ),
    ).toBe(false);
    expect(
      fake.requests.some(
        (request) =>
          request.method === "PATCH" &&
          request.path === "/repos/acme/existing/hooks/77",
      ),
    ).toBe(true);
  });

  test("updates hooks when the webhook URL changes and recreates missing hooks", async () => {
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    await connect();
    const hook = fake.hooksFor("acme/api")[0]!;

    webhookUrl = "https://hooks.new.example/github";
    await github.sync();
    const updated = github.status();
    expect(updated.webhookUrl).toBe(webhookUrl);
    expect(updated.webhooks[0]?.url).toBe(webhookUrl);
    expect(fake.findHook("acme/api", hook.id)?.config.url).toBe(webhookUrl);

    fake.removeHook("acme/api", hook.id);
    await github.sync();
    const recreated = github.status();
    expect(recreated.webhooks).toHaveLength(1);
    expect(recreated.webhooks[0]?.hookId).not.toBe(hook.id);
    expect(recreated.webhooks[0]?.url).toBe(webhookUrl);
    expect(fake.hooksFor("acme/api")).toHaveLength(1);
  });

  test("deletes hooks when an app is deleted and on disconnect", async () => {
    const api = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    await connect();
    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    await github.trySync();
    expect(fake.hookCount()).toBe(2);

    await github.afterAppDeleted(api);
    apps.delete(api.id);
    expect(fake.hooksFor("acme/api")).toEqual([]);
    expect(github.status().webhooks.map((item) => item.appId)).toEqual([
      web.id,
    ]);

    await github.afterAppDeleted(web);
    apps.delete(web.id);
    expect(fake.hookCount()).toBe(0);

    const other = apps.create({
      name: "other",
      repoUrl: "https://github.com/acme/other",
    });
    await github.trySync();
    expect(fake.hooksFor("acme/other")).toHaveLength(1);

    const disconnected = await github.disconnect();
    expect(disconnected.connected).toBe(false);
    expect(disconnected.webhooks).toEqual([]);
    expect(disconnected.webhookUrl).toBeNull();
    expect(github.webhookSecret()).toBeNull();
    expect(fake.hookCount()).toBe(0);
    expect(
      (
        db.query("SELECT COUNT(*) AS count FROM github_webhooks").get() as {
          count: number;
        }
      ).count,
    ).toBe(0);
    expect(other.id).toBeTruthy();
  });

  test("records sync errors without losing the connection", async () => {
    apps.create({ name: "api", repoUrl: "https://github.com/acme/api" });
    await connect();
    expect(github.status().lastSyncError).toBeNull();

    webhookUrl = null;
    await github.trySync();
    const missingUrl = github.status();
    expect(missingUrl.connected).toBe(true);
    expect(missingUrl.webhookUrl).toBeNull();
    expect(missingUrl.lastSyncError).toContain("Connect Cloudflare");

    webhookUrl = "https://hooks.example.com/github";
    const web = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    fake.failures.push({
      method: "POST",
      pathIncludes: "/repos/acme/web/hooks",
      status: 403,
      message: "Resource not accessible by personal access token",
    });
    await github.trySync();
    const failed = github.status();
    expect(failed.lastSyncError).toContain("Could not create the webhook");
    expect(failed.webhooks.some((item) => item.appId === web.id)).toBe(false);

    fake.failures.length = 0;
    await github.sync();
    const recovered = github.status();
    expect(recovered.lastSyncError).toBeNull();
    expect(recovered.webhooks.some((item) => item.appId === web.id)).toBe(true);

    fake.failures.push({
      method: "GET",
      pathIncludes: "/user",
      status: 500,
      message: "Server Error",
    });
    await expect(github.connect({ token: "good-token" })).rejects.toMatchObject(
      {
        code: "GITHUB_API_ERROR",
        status: 502,
      },
    );

    await github.disconnect();
    await expect(github.sync()).rejects.toMatchObject({
      code: "GITHUB_NOT_CONNECTED",
      status: 409,
    });
  });
});
