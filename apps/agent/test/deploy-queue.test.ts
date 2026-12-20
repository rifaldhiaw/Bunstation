import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Deployment } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import {
  DeployQueue,
  type DeployContext,
  type DeployRunner,
  type DeployRunResult,
} from "../src/services/deploy-queue.ts";
import { expectHttpError, waitFor } from "./helpers.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

class ManualRunner implements DeployRunner {
  readonly calls: Deployment[] = [];
  private readonly pending: Array<{
    resolve: (result: DeployRunResult) => void;
    reject: (error: Error) => void;
  }> = [];

  run(
    deployment: Deployment,
    context: DeployContext,
  ): Promise<DeployRunResult> {
    context.log("manual runner started");
    this.calls.push(deployment);
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }

  finish(result: DeployRunResult = {}): void {
    const item = this.pending.shift();
    if (!item) throw new Error("No deploy is running");
    item.resolve(result);
  }

  fail(error: Error): void {
    const item = this.pending.shift();
    if (!item) throw new Error("No deploy is running");
    item.reject(error);
  }
}

describe("DeployQueue", () => {
  let db: Database;
  let apps: AppService;
  let appId: string;
  let runner: ManualRunner;
  let queue: DeployQueue;

  beforeEach(() => {
    db = openDatabase(":memory:");
    apps = new AppService(db);
    const app = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    appId = app.id;
    runner = new ManualRunner();
    queue = new DeployQueue(db, runner);
  });

  afterEach(() => {
    db.close();
  });

  test("enqueue supersedes only queued deploys in the same environment", () => {
    const first = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    const second = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    const third = queue.enqueue({
      appId,
      environment: "production",
      ref: "refs/tags/v1.0.0",
      sha: SHA_B,
      trigger: "api",
    });

    const firstNow = queue.getDeployment(first.id);
    expect(firstNow?.status).toBe("superseded");
    expect(firstNow?.finishedAt).not.toBeNull();

    expect(queue.getDeployment(second.id)?.status).toBe("queued");
    expect(queue.getDeployment(third.id)?.status).toBe("queued");
  });

  test("processNext runs the oldest queued deploy and marks it live", async () => {
    const deployment = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    const processing = queue.processNext();
    expect(queue.getDeployment(deployment.id)?.status).toBe("building");

    runner.finish();
    await expect(processing).resolves.toBe(true);

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.id).toBe(deployment.id);
    const live = queue.getDeployment(deployment.id);
    expect(live?.status).toBe("live");
    expect(live?.startedAt).not.toBeNull();
    expect(live?.finishedAt).not.toBeNull();
    expect(live?.error).toBeNull();

    expect(await queue.processNext()).toBe(false);
  });

  test("a successful release updates the environment release", async () => {
    db.query(
      `INSERT INTO releases
        (id, app_id, git_sha, git_ref, bun_version, artifact_path, artifact_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "rel-1",
      appId,
      SHA_A,
      "refs/heads/main",
      "1.5.0",
      "/tmp/app.aot",
      100,
      new Date().toISOString(),
    );

    const deployment = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    const processing = queue.processNext();
    runner.finish({ releaseId: "rel-1" });
    await processing;

    const live = queue.getDeployment(deployment.id);
    expect(live?.status).toBe("live");
    expect(live?.releaseId).toBe("rel-1");
    expect(apps.findEnvironment(appId, "staging")?.releaseId).toBe("rel-1");
  });

  test("a failed deploy records the error and the queue keeps working", async () => {
    const failed = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    const processing = queue.processNext();
    runner.fail(new Error("build exploded"));
    await processing;

    const failedNow = queue.getDeployment(failed.id);
    expect(failedNow?.status).toBe("failed");
    expect(failedNow?.error).toBe("build exploded");
    expect(failedNow?.finishedAt).not.toBeNull();

    const next = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    const nextProcessing = queue.processNext();
    runner.finish();
    await nextProcessing;

    expect(queue.getDeployment(next.id)?.status).toBe("live");
  });

  test("a queued deploy waits while the current one is building", async () => {
    const first = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    const processingFirst = queue.processNext();
    expect(queue.getDeployment(first.id)?.status).toBe("building");

    const second = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    const third = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });

    expect(queue.getDeployment(first.id)?.status).toBe("building");
    expect(queue.getDeployment(second.id)?.status).toBe("superseded");
    expect(queue.getDeployment(third.id)?.status).toBe("queued");

    runner.finish();
    await processingFirst;
    expect(queue.getDeployment(first.id)?.status).toBe("live");

    const processingThird = queue.processNext();
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.id).toBe(third.id);
    runner.finish();
    await processingThird;
    expect(queue.getDeployment(third.id)?.status).toBe("live");
  });

  test("runs deploys for different app environments at the same time", async () => {
    const other = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    const first = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    const second = queue.enqueue({
      appId: other.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    const third = queue.enqueue({
      appId,
      environment: "production",
      ref: "refs/tags/v1.0.0",
      sha: SHA_B,
      trigger: "api",
    });

    const firstProcessing = queue.processNext();
    const secondProcessing = queue.processNext();
    const thirdProcessing = queue.processNext();
    expect(runner.calls.map((call) => call.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect(queue.getDeployment(first.id)?.status).toBe("building");
    expect(queue.getDeployment(second.id)?.status).toBe("building");
    expect(queue.getDeployment(third.id)?.status).toBe("building");
    expect(await queue.processNext()).toBe(false);

    runner.finish();
    await firstProcessing;
    runner.finish();
    await secondProcessing;
    runner.finish();
    await thirdProcessing;
    expect(queue.getDeployment(first.id)?.status).toBe("live");
    expect(queue.getDeployment(second.id)?.status).toBe("live");
    expect(queue.getDeployment(third.id)?.status).toBe("live");
  });

  test("keeps one active deploy per app environment", async () => {
    const first = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    const firstProcessing = queue.processNext();
    const next = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });

    expect(await queue.processNext()).toBe(false);
    expect(queue.getDeployment(next.id)?.status).toBe("queued");

    runner.finish();
    await firstProcessing;
    const nextProcessing = queue.processNext();
    expect(queue.getDeployment(next.id)?.status).toBe("building");
    runner.finish();
    await nextProcessing;
    expect(queue.getDeployment(first.id)?.status).toBe("live");
    expect(queue.getDeployment(next.id)?.status).toBe("live");
  });

  test("background loop dispatches different app environments together", async () => {
    const other = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    const first = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    const second = queue.enqueue({
      appId: other.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });

    queue.start();
    await waitFor(() => runner.calls.length === 2);
    runner.finish();
    runner.finish();
    await waitFor(
      () =>
        queue.getDeployment(first.id)?.status === "live" &&
        queue.getDeployment(second.id)?.status === "live",
    );
    await queue.stop();
  });

  test("recoverInterrupted fails deploys left building", () => {
    const deployment = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    db.query(
      "UPDATE deployments SET status = 'building', started_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), deployment.id);

    queue.recoverInterrupted();

    const recovered = queue.getDeployment(deployment.id);
    expect(recovered?.status).toBe("failed");
    expect(recovered?.error).toBe("Interrupted by agent restart");
    expect(recovered?.finishedAt).not.toBeNull();
  });

  test("background loop processes queued deploys and stops cleanly", async () => {
    const deployment = queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });

    queue.start();
    await waitFor(() => runner.calls.length === 1);
    runner.finish();
    await waitFor(() => queue.getDeployment(deployment.id)?.status === "live");
    await queue.stop();

    expect(queue.listDeployments({ appId })).toHaveLength(1);
  });

  test("lists deployments newest first with filters", () => {
    queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_A,
      trigger: "api",
    });
    queue.enqueue({
      appId,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    queue.enqueue({
      appId,
      environment: "production",
      ref: "refs/tags/v1.0.0",
      sha: SHA_B,
      trigger: "api",
    });

    expect(queue.listDeployments({ appId })).toHaveLength(3);
    expect(
      queue.listDeployments({ appId, environment: "staging" }).length,
    ).toBe(2);
    const staging = queue.listDeployments({
      appId,
      environment: "staging",
    });
    expect(staging[0]?.sha).toBe(SHA_B);
    expect(staging[1]?.status).toBe("superseded");
  });

  test("rejects unknown deployment", () => {
    expect(queue.getDeployment("missing")).toBeNull();
    expectHttpError(() => apps.get("missing"), 404, "APP_NOT_FOUND");
  });
});
