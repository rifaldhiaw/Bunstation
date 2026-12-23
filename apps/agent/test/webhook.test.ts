import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { Deployment } from "@bunstation/shared";
import { startTestStation, type TestStation } from "./helpers.ts";

const SECRET = "test-webhook-secret";
const SHA_A = "a".repeat(40);

let station: TestStation;
let core: TestStation["core"];
let deployBase: string;

beforeAll(async () => {
  station = await startTestStation({ config: { webhookSecret: SECRET } });
  core = station.core;
  deployBase = station.deployBase;
  core.apps.create({
    name: "hello",
    repoUrl: "https://github.com/acme/hello",
    stagingBranch: "main",
  });
  core.apps.create({
    name: "worker",
    repoUrl: "https://github.com/acme/worker",
    stagingBranch: "main",
    deployMode: "ci",
  });
});

afterAll(async () => {
  await station.close();
});

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

interface WebhookResponse {
  ok: boolean;
  queued: Array<{ app: string; deploymentId: string }>;
  ignored?: boolean;
}

async function sendWebhook(
  body: string,
  options: { event?: string; signature?: string | null } = {},
) {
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
    body: (await response.json()) as WebhookResponse & {
      error?: { code: string };
    },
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
    expect(response.body.queued).toHaveLength(1);
    expect(response.body.queued[0]?.app).toBe("hello");
    expect(response.body.queued.some((item) => item.app === "worker")).toBe(
      false,
    );
    const deploymentId = response.body.queued[0]!.deploymentId;
    const deployment: Deployment | null =
      core.queue.getDeployment(deploymentId);
    expect(deployment).toMatchObject({
      trigger: "webhook",
      environment: "staging",
      sha: SHA_A,
      ref: "refs/heads/main",
    });
    expect(await core.queue.processNext()).toBe(true);
    expect(core.queue.getDeployment(deploymentId)?.status).toBe("live");
  });

  test("ignores other branches, tags, repos, deleted pushes and non-push events", async () => {
    for (const body of [
      pushPayload("refs/heads/feature", SHA_A),
      pushPayload("refs/tags/v1.0.0", SHA_A),
      pushPayload("refs/heads/main", SHA_A, "other/repo"),
      pushPayload("refs/heads/main", SHA_A, "acme/worker"),
    ]) {
      const response = await sendWebhook(body);
      expect(response.status).toBe(202);
      expect(response.body.queued).toEqual([]);
    }
    const deleted = await sendWebhook(
      JSON.stringify({
        ref: "refs/heads/main",
        after: "0".repeat(40),
        deleted: true,
        repository: { full_name: "acme/hello" },
      }),
    );
    expect(deleted.body.ignored).toBe(true);
    const ping = await sendWebhook(JSON.stringify({ zen: "hi" }), {
      event: "ping",
    });
    expect(ping.body).toMatchObject({ ignored: true, queued: [] });
  });

  test("rejects missing or wrong signatures and unknown paths", async () => {
    const body = pushPayload("refs/heads/main", SHA_A);
    const missing = await sendWebhook(body, { signature: null });
    expect(missing.status).toBe(401);
    expect(missing.body.error?.code).toBe("INVALID_SIGNATURE");
    const wrong = await sendWebhook(body, {
      signature: sign(body, "wrong-secret"),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error?.code).toBe("INVALID_SIGNATURE");

    const method = await fetch(`${deployBase}/github`);
    expect(method.status).toBe(405);
    const notFound = await fetch(`${deployBase}/nope`);
    expect(notFound.status).toBe(404);
  });
});
