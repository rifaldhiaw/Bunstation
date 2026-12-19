import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { AppWithEnvironments } from "@bunstation/shared";
import { AppService } from "../src/apps.ts";
import { openDatabase } from "../src/db.ts";
import { DeployQueue } from "../src/deploy-queue.ts";
import { EnvVarsService } from "../src/env-vars.ts";
import { DeployPipeline } from "../src/pipeline.ts";
import { ReleaseService } from "../src/releases.ts";
import { SecretBox } from "../src/secrets.ts";
import {
  DirectorySourceFetcher,
  type SourceFetchInput,
  type SourceFetcher,
} from "../src/source.ts";
import { LocalSupervisor } from "../src/supervisor.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const VALID_SHA = "a".repeat(40);
const BROKEN_SHA = "b".repeat(40);
const TYPE_ERROR_SHA = "c".repeat(40);

class ByShaSourceFetcher implements SourceFetcher {
  async fetch(input: SourceFetchInput): Promise<string> {
    const dir =
      input.sha === BROKEN_SHA
        ? join(FIXTURES, "broken")
        : input.sha === TYPE_ERROR_SHA
          ? join(FIXTURES, "type-error")
          : join(FIXTURES, "hello");
    return new DirectorySourceFetcher(dir).fetch(input);
  }
}

interface Harness {
  db: Database;
  apps: AppService;
  releases: ReleaseService;
  envs: EnvVarsService;
  supervisor: LocalSupervisor;
  pipeline: DeployPipeline;
  queue: DeployQueue;
  app: AppWithEnvironments;
  dataDir: string;
}

function createHarness(
  fetcher: SourceFetcher,
  options: { healthTimeoutMs?: number } = {},
): Harness {
  const dataDir = mkdtempSync(join(process.cwd(), ".data-test-"));
  const db = openDatabase(":memory:");
  const apps = new AppService(db, {
    portStart: 24000,
    portEnd: 24099,
  });
  const releases = new ReleaseService(db);
  const envs = new EnvVarsService(db, apps, SecretBox.ephemeral());
  const supervisor = new LocalSupervisor();
  const app = apps.create({
    name: "hello",
    repoUrl: "https://github.com/acme/hello",
    healthPath: "/",
  });
  const pipeline = new DeployPipeline(
    { db, apps, releases, envs },
    {
      dataDir,
      bunPath: process.execPath,
      sourceFetcher: fetcher,
      supervisor,
      healthTimeoutMs: options.healthTimeoutMs ?? 5000,
      healthPollMs: 50,
      commandTimeoutMs: 30000,
    },
  );
  const queue = new DeployQueue(db, pipeline);
  return {
    db,
    apps,
    releases,
    envs,
    supervisor,
    pipeline,
    queue,
    app,
    dataDir,
  };
}

async function disposeHarness(harness: Harness): Promise<void> {
  await harness.supervisor.stopAll();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

interface AppPayload {
  app: string | null;
  env: string | null;
  host: string | null;
  port: string | null;
  dataDir: string | null;
  gitSha: string | null;
  releaseId: string | null;
  custom: string | null;
  bunVersion: string;
}

async function fetchApp(port: number): Promise<AppPayload> {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  expect(response.status).toBe(200);
  return (await response.json()) as AppPayload;
}

describe("DeployPipeline", () => {
  test("builds a release, runs it locally and injects runtime env", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });

      expect(await harness.queue.processNext()).toBe(true);

      const live = harness.queue.getDeployment(deployment.id);
      expect(live?.status).toBe("live");
      expect(live?.error).toBeNull();
      expect(live?.releaseId).not.toBeNull();

      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const release = harness.releases.get(releaseId);
      expect(release).not.toBeNull();
      if (!release) throw new Error("Expected a release row");

      expect(release.gitSha).toBe(VALID_SHA);
      expect(release.gitRef).toBe("refs/heads/main");
      expect(release.bunVersion).toBe(process.versions.bun);
      expect(release.artifactBytes).toBeGreaterThan(0);
      expect(release.artifactPath).toBe(
        join(
          harness.dataDir,
          "apps",
          "hello",
          "releases",
          release.id,
          "app.aot",
        ),
      );
      expect(existsSync(release.artifactPath)).toBe(true);
      expect(
        existsSync(join(dirname(release.artifactPath), "manifest.json")),
      ).toBe(true);
      expect(
        existsSync(
          join(harness.dataDir, "apps", "hello", "builds", deployment.id),
        ),
      ).toBe(false);

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      expect(environment?.releaseId).toBe(release.id);
      if (!environment) throw new Error("Expected an environment");

      const payload = await fetchApp(environment.port);
      expect(payload.app).toBe("hello");
      expect(payload.env).toBe("staging");
      expect(payload.host).toBe("127.0.0.1");
      expect(payload.port).toBe(String(environment.port));
      expect(payload.dataDir).toBe(
        join(harness.dataDir, "apps", "hello", "data"),
      );
      expect(payload.gitSha).toBe(VALID_SHA);
      expect(payload.releaseId).toBe(release.id);
      expect(payload.bunVersion).toBe(process.versions.bun);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("rolls back to the previous release when health fails", async () => {
    const harness = createHarness(new ByShaSourceFetcher(), {
      healthTimeoutMs: 700,
    });
    try {
      const first = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstLive = harness.queue.getDeployment(first.id);
      expect(firstLive?.status).toBe("live");
      const firstReleaseId = firstLive?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const second = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: BROKEN_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);

      const failed = harness.queue.getDeployment(second.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("Health check");
      expect(failed?.releaseId).toBeNull();
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(firstReleaseId);

      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(firstReleaseId);
      expect(payload.gitSha).toBe(VALID_SHA);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("keeps the previous release live when a build fails type checking", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const first = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const firstLive = harness.queue.getDeployment(first.id);
      const firstReleaseId = firstLive?.releaseId;
      if (!firstReleaseId) throw new Error("Expected a first release");

      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const second = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: TYPE_ERROR_SHA,
        trigger: "api",
      });
      expect(await harness.queue.processNext()).toBe(true);

      const failed = harness.queue.getDeployment(second.id);
      expect(failed?.status).toBe("failed");
      expect(failed?.error).toContain("bun compile failed with exit code 1");
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(firstReleaseId);

      const payload = await fetchApp(environment.port);
      expect(payload.releaseId).toBe(firstReleaseId);
    } finally {
      await disposeHarness(harness);
    }
  });

  test("promotes a release to production without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      const stagingDeploy = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const stagingLive = harness.queue.getDeployment(stagingDeploy.id);
      const releaseId = stagingLive?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);

      const stagingEnvironment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      const productionEnvironment = harness.apps.findEnvironment(
        harness.app.id,
        "production",
      );
      if (!stagingEnvironment || !productionEnvironment) {
        throw new Error("Expected environments");
      }

      const promoted = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "production",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "promote",
        releaseId,
      });
      expect(await harness.queue.processNext()).toBe(true);

      const promotedLive = harness.queue.getDeployment(promoted.id);
      expect(promotedLive?.status).toBe("live");
      expect(promotedLive?.releaseId).toBe(releaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
      expect(
        harness.apps.findEnvironment(harness.app.id, "production")?.releaseId,
      ).toBe(releaseId);

      const stagingPayload = await fetchApp(stagingEnvironment.port);
      expect(stagingPayload.env).toBe("staging");
      expect(stagingPayload.releaseId).toBe(releaseId);

      const productionPayload = await fetchApp(productionEnvironment.port);
      expect(productionPayload.env).toBe("production");
      expect(productionPayload.releaseId).toBe(releaseId);
      expect(productionPayload.port).toBe(String(productionEnvironment.port));
    } finally {
      await disposeHarness(harness);
    }
  });

  test("applies env changes to a live environment without rebuilding", async () => {
    const harness = createHarness(new ByShaSourceFetcher());
    try {
      expect(
        await harness.pipeline.applyEnvChange(harness.app.id, "production"),
      ).toBe(false);

      const deployment = harness.queue.enqueue({
        appId: harness.app.id,
        environment: "staging",
        ref: "refs/heads/main",
        sha: VALID_SHA,
        trigger: "dashboard",
      });
      expect(await harness.queue.processNext()).toBe(true);
      const live = harness.queue.getDeployment(deployment.id);
      const releaseId = live?.releaseId;
      if (!releaseId) throw new Error("Expected a release");
      const environment = harness.apps.findEnvironment(
        harness.app.id,
        "staging",
      );
      if (!environment) throw new Error("Expected an environment");

      const before = await fetchApp(environment.port);
      expect(before.custom).toBeNull();

      harness.envs.replace(harness.app.id, "staging", {
        vars: [{ key: "CUSTOM_KEY", value: "from-env" }],
      });
      expect(
        await harness.pipeline.applyEnvChange(harness.app.id, "staging"),
      ).toBe(true);

      const after = await fetchApp(environment.port);
      expect(after.custom).toBe("from-env");
      expect(after.releaseId).toBe(releaseId);
      expect(
        harness.apps.findEnvironment(harness.app.id, "staging")?.releaseId,
      ).toBe(releaseId);
      expect(harness.releases.listByApp(harness.app.id)).toHaveLength(1);
    } finally {
      await disposeHarness(harness);
    }
  });
});
