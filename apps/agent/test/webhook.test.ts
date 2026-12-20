import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Deployment } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import {
  createCore,
  createServers,
  type AgentCore,
  type AgentServers,
} from "../src/server.ts";

const SECRET = "test-webhook-secret";
const SHA_A = "a".repeat(40);

let db: Database;
let core: AgentCore;
let servers: AgentServers;
let apps: AppService;
let deployBase: string;

beforeAll(() => {
  db = openDatabase(":memory:");
  core = createCore(db, () => ({
    async run(deployment) {
      return { releaseId: deployment.releaseId };
    },
  }));
  apps = new AppService(db);
  apps.create({
    name: "hello",
    repoUrl: "https://github.com/acme/hello",
    stagingBranch: "main",
  });
  servers = createServers(
    {
      hostname: "127.0.0.1",
      managementPort: 0,
      publicPort: 0,
      dataDir: ":memory:",
      dbPath: ":memory:",
      webhookSecret: SECRET,
    },
    core,
  );
  deployBase = `http://127.0.0.1:${servers.deploy.port}`;
});

afterAll(async () => {
  await servers.stop();
  db.close();
});

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

interface WebhookResponse {
  ok: boolean;
  queued: Array<{ app: string; deploymentId: string }>;
  ignored?: boolean;
}

interface ErrorResponse {
  error: { code: string; message: string };
}

async function sendWebhook(
  body: string,
  options: {
    event?: string;
    signature?: string | null;
  } = {},
): Promise<{ status: number; body: WebhookResponse | ErrorResponse }> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": options.event ?? "push",
  });
  const signature =
    options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set("x-hub-signature-256", signature);
  const response = await fetch(`${deployBase}/github`, {
    method: "POST",
    headers,
    body,
  });
  return {
    status: response.status,
    body: (await response.json()) as WebhookResponse | ErrorResponse,
  };
}

function pushPayload(
  ref: string,
  after: string,
  fullName = "acme/hello",
): string {
  return JSON.stringify({
    ref,
    after,
    deleted: false,
    repository: { full_name: fullName },
  });
}

describe("GitHub push webhook", () => {
  test("queues a staging deploy for a push to main", async () => {
    const response = await sendWebhook(pushPayload("refs/heads/main", SHA_A));
    expect(response.status).toBe(202);
    const body = response.body as WebhookResponse;
    expect(body.ok).toBe(true);
    expect(body.queued).toHaveLength(1);
    expect(body.queued[0]?.app).toBe("hello");

    const deploymentId = body.queued[0]!.deploymentId;
    const deployment: Deployment | null =
      core.queue.getDeployment(deploymentId);
    expect(deployment?.trigger).toBe("webhook");
    expect(deployment?.environment).toBe("staging");
    expect(deployment?.sha).toBe(SHA_A);
    expect(deployment?.ref).toBe("refs/heads/main");
    expect(deployment?.releaseId).toBeNull();

    expect(await core.queue.processNext()).toBe(true);
    expect(core.queue.getDeployment(deploymentId)?.status).toBe("live");
  });

  test("ignores other branches, tags and other repos", async () => {
    const feature = await sendWebhook(pushPayload("refs/heads/feature", SHA_A));
    expect(feature.status).toBe(202);
    expect((feature.body as WebhookResponse).queued).toEqual([]);

    const tag = await sendWebhook(pushPayload("refs/tags/v1.0.0", SHA_A));
    expect(tag.status).toBe(202);
    expect((tag.body as WebhookResponse).queued).toEqual([]);

    const otherRepo = await sendWebhook(
      pushPayload("refs/heads/main", SHA_A, "other/repo"),
    );
    expect(otherRepo.status).toBe(202);
    expect((otherRepo.body as WebhookResponse).queued).toEqual([]);

    const deleted = await sendWebhook(
      JSON.stringify({
        ref: "refs/heads/main",
        after: "0".repeat(40),
        deleted: true,
        repository: { full_name: "acme/hello" },
      }),
    );
    expect(deleted.status).toBe(202);
    expect((deleted.body as WebhookResponse).ignored).toBe(true);
  });

  test("rejects missing or wrong signatures", async () => {
    const body = pushPayload("refs/heads/main", SHA_A);

    const missing = await sendWebhook(body, { signature: null });
    expect(missing.status).toBe(401);
    expect((missing.body as ErrorResponse).error.code).toBe(
      "INVALID_SIGNATURE",
    );

    const wrong = await sendWebhook(body, {
      signature: sign(body, "wrong-secret"),
    });
    expect(wrong.status).toBe(401);
    expect((wrong.body as ErrorResponse).error.code).toBe("INVALID_SIGNATURE");
  });

  test("acknowledges non-push events", async () => {
    const body = JSON.stringify({ zen: "Keep it logically awesome." });
    const response = await sendWebhook(body, { event: "ping" });
    expect(response.status).toBe(200);
    expect((response.body as WebhookResponse).ignored).toBe(true);
    expect((response.body as WebhookResponse).queued).toEqual([]);
  });

  test("returns 405 for other methods and 404 for other paths", async () => {
    const method = await fetch(`${deployBase}/github`);
    expect(method.status).toBe(405);
    expect(((await method.json()) as ErrorResponse).error.code).toBe(
      "METHOD_NOT_ALLOWED",
    );

    const missing = await fetch(`${deployBase}/nope`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ErrorResponse).error.code).toBe(
      "NOT_FOUND",
    );
  });
});
