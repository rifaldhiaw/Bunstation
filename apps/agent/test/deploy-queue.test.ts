import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { Deployment } from "@bunstation/shared";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import {
  DeployQueue,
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

  run(deployment: Deployment): Promise<DeployRunResult> {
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
    appId = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    }).id;
    runner = new ManualRunner();
    queue = new DeployQueue(db, runner);
  });

  afterEach(() => {
    db.close();
  });

  const enqueue = (environment: "staging" | "production", sha: string) =>
    queue.enqueue({
      appId,
      environment,
      ref: "refs/heads/main",
      sha,
      trigger: "api",
    });

  test("enqueue supersedes only queued deploys in the same environment", () => {
    const first = enqueue("staging", SHA_A);
    const second = enqueue("staging", SHA_B);
    const third = enqueue("production", SHA_B);
    expect(queue.getDeployment(first.id)).toMatchObject({
      status: "superseded",
    });
    expect(queue.getDeployment(first.id)?.finishedAt).not.toBeNull();
    expect(queue.getDeployment(second.id)?.status).toBe("queued");
    expect(queue.getDeployment(third.id)?.status).toBe("queued");
  });

  test("processNext runs the oldest queued deploy, records the release and failures", async () => {
    const deployment = enqueue("staging", SHA_A);
    const processing = queue.processNext();
    expect(queue.getDeployment(deployment.id)?.status).toBe("building");
    runner.finish();
    await expect(processing).resolves.toBe(true);
    expect(runner.calls.map((call) => call.id)).toEqual([deployment.id]);
    const live = queue.getDeployment(deployment.id);
    expect(live).toMatchObject({
      status: "live",
      error: null,
    });
    expect(live?.finishedAt).not.toBeNull();
    expect(await queue.processNext()).toBe(false);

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
    const withRelease = enqueue("staging", SHA_A);
    const releaseProcessing = queue.processNext();
    runner.finish({ releaseId: "rel-1" });
    await releaseProcessing;
    expect(queue.getDeployment(withRelease.id)).toMatchObject({
      status: "live",
      releaseId: "rel-1",
    });
    expect(apps.findEnvironment(appId, "staging")?.releaseId).toBe("rel-1");

    const failed = enqueue("staging", SHA_A);
    const failedProcessing = queue.processNext();
    runner.fail(new Error("build exploded"));
    await failedProcessing;
    expect(queue.getDeployment(failed.id)).toMatchObject({
      status: "failed",
      error: "build exploded",
    });
  });

  test("keeps one active deploy per app environment", async () => {
    const first = enqueue("staging", SHA_A);
    const processingFirst = queue.processNext();
    const second = enqueue("staging", SHA_B);
    const third = enqueue("staging", SHA_B);
    expect(queue.getDeployment(second.id)?.status).toBe("superseded");
    expect(queue.getDeployment(third.id)?.status).toBe("queued");
    expect(await queue.processNext()).toBe(false);
    runner.finish();
    await processingFirst;
    const processingThird = queue.processNext();
    expect(runner.calls.map((call) => call.id)).toEqual([first.id, third.id]);
    runner.finish();
    await processingThird;
    expect(queue.getDeployment(third.id)?.status).toBe("live");
  });

  test("runs deploys for different app environments at the same time", async () => {
    const other = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    const first = enqueue("staging", SHA_A);
    const second = queue.enqueue({
      appId: other.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: SHA_B,
      trigger: "api",
    });
    const third = enqueue("production", SHA_B);
    const firstProcessing = queue.processNext();
    const secondProcessing = queue.processNext();
    const thirdProcessing = queue.processNext();
    expect(runner.calls.map((call) => call.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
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

  test("background loop dispatches deploys and stops cleanly", async () => {
    const other = apps.create({
      name: "web",
      repoUrl: "https://github.com/acme/web",
    });
    const first = enqueue("staging", SHA_A);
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
    expect(queue.listDeployments({ appId })).toHaveLength(1);
  });

  test("recoverInterrupted fails deploys left building", () => {
    const deployment = enqueue("staging", SHA_A);
    db.query(
      "UPDATE deployments SET status = 'building', started_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), deployment.id);
    queue.recoverInterrupted();
    expect(queue.getDeployment(deployment.id)).toMatchObject({
      status: "failed",
      error: "Interrupted by agent restart",
    });
  });

  test("lists deployments newest first with filters and rejects unknown ones", () => {
    enqueue("staging", SHA_A);
    enqueue("staging", SHA_B);
    enqueue("production", SHA_B);
    expect(queue.listDeployments({ appId })).toHaveLength(3);
    const staging = queue.listDeployments({ appId, environment: "staging" });
    expect(staging).toHaveLength(2);
    expect(staging[0]?.sha).toBe(SHA_B);
    expect(staging[1]?.status).toBe("superseded");
    expect(queue.getDeployment("missing")).toBeNull();
    expectHttpError(() => apps.get("missing"), 404, "APP_NOT_FOUND");
  });
});
