import type { Database } from "bun:sqlite";
import type {
  AppWithEnvironments,
  EnvironmentName,
  SnapshotRestoreResult,
} from "@bunstation/shared";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { AppService } from "./apps.ts";
import {
  CloudflareService,
  type CloudflareServiceOptions,
} from "./cloudflare.ts";
import type { AgentConfig } from "./config.ts";
import { DeployQueue, type DeployRunner } from "./deploy-queue.ts";
import { DeployTokenService } from "./deploy-tokens.ts";
import { EnvVarsService } from "./env-vars.ts";
import { HttpError, notFound } from "./errors.ts";
import {
  Router,
  jsonResponse,
  noContent,
  readJson,
  requireBearer,
} from "./http.ts";
import { LogService } from "./logs.ts";
import { ReleaseService } from "./releases.ts";
import { SecretBox } from "./secrets.ts";
import { SnapshotsService } from "./snapshots.ts";
import {
  asRecord,
  getString,
  isRecord,
  parseEnvironment,
  parseRefAndSha,
} from "./validation.ts";
import { AGENT_NAME, AGENT_VERSION } from "./version.ts";
import uiIndex from "../../ui/src/index.html";

export interface AgentCore {
  apps: AppService;
  releases: ReleaseService;
  tokens: DeployTokenService;
  logs: LogService;
  envs: EnvVarsService;
  snapshots: SnapshotsService;
  cloudflare: CloudflareService;
  queue: DeployQueue;
  cleanupApp: ((app: AppWithEnvironments) => Promise<void>) | null;
  applyEnvChange: (
    appId: string,
    environment: EnvironmentName,
  ) => Promise<boolean>;
  restoreSnapshot: (
    appId: string,
    snapshotId: string,
  ) => Promise<SnapshotRestoreResult>;
}

export interface CoreServices {
  apps: AppService;
  releases: ReleaseService;
  tokens: DeployTokenService;
  logs: LogService;
  envs: EnvVarsService;
  snapshots: SnapshotsService;
}

export interface AgentServers {
  management: ReturnType<typeof Bun.serve>;
  deploy: ReturnType<typeof Bun.serve>;
  stop(): Promise<void>;
}

export function createCore(
  db: Database,
  createRunner: (services: CoreServices) => DeployRunner,
  options: {
    onLog?: (deploymentId: string, line: string) => void;
    secrets?: SecretBox;
    cloudflare?: CloudflareServiceOptions;
    cleanupApp?: (app: AppWithEnvironments) => Promise<void>;
    dataDir?: string;
    snapshotRetention?: number;
  } = {},
): AgentCore {
  const apps = new AppService(db);
  const releases = new ReleaseService(db);
  const tokens = new DeployTokenService(db, apps);
  const logs = new LogService(db);
  const secrets = options.secrets ?? SecretBox.ephemeral();
  const envs = new EnvVarsService(db, apps, secrets);
  const snapshots = new SnapshotsService(db, apps, options.dataDir ?? ".data", {
    retention: options.snapshotRetention,
  });
  const cloudflare = new CloudflareService(
    db,
    secrets,
    apps,
    options.cloudflare,
  );
  const runner = createRunner({
    apps,
    releases,
    tokens,
    logs,
    envs,
    snapshots,
  });
  const queue = new DeployQueue(db, runner, {
    onLog: (deploymentId, line) => {
      try {
        logs.append(deploymentId, line);
      } catch (error) {
        console.error("[agent] failed to store deploy log", error);
      }
      options.onLog?.(deploymentId, line);
    },
  });
  return {
    apps,
    releases,
    tokens,
    logs,
    envs,
    snapshots,
    cloudflare,
    queue,
    cleanupApp: options.cleanupApp ?? null,
    applyEnvChange: async (appId, environment) => {
      if (!runner.applyEnvChange) return false;
      return runner.applyEnvChange(appId, environment);
    },
    restoreSnapshot: async (appId, snapshotId) => {
      if (!runner.restoreSnapshot) {
        throw new HttpError(
          503,
          "RESTORE_UNAVAILABLE",
          "This agent cannot restore snapshots.",
        );
      }
      return runner.restoreSnapshot(appId, snapshotId);
    },
  };
}

export function createServers(
  config: AgentConfig,
  core: AgentCore,
): AgentServers {
  const managementRouter = buildManagementRouter(config, core);
  const deployRouter = buildDeployRouter(core, config);
  const uiDir = config.uiDir ?? null;
  const uiRoot =
    uiDir !== null &&
    existsSync(join(uiDir, "index.html")) &&
    statSync(join(uiDir, "index.html")).isFile()
      ? resolve(uiDir)
      : null;

  const management =
    uiRoot !== null
      ? Bun.serve({
          hostname: config.hostname,
          port: config.managementPort,
          development: false,
          maxRequestBodySize: 1024 * 1024,
          fetch: (request) => {
            const response = serveUi(request, uiRoot);
            if (response !== null) return response;
            return managementRouter.handle(request);
          },
        })
      : Bun.serve({
          hostname: config.hostname,
          port: config.managementPort,
          development: false,
          maxRequestBodySize: 1024 * 1024,
          routes: {
            "/api/*": (request) => managementRouter.handle(request),
            "/*": uiIndex,
          },
          fetch: (request) => managementRouter.handle(request),
        });

  const deploy = Bun.serve({
    hostname: config.hostname,
    port: config.publicPort,
    development: false,
    maxRequestBodySize: 1024 * 1024,
    fetch: (request) => deployRouter.handle(request),
  });

  return {
    management,
    deploy,
    async stop(): Promise<void> {
      await management.stop(true);
      await deploy.stop(true);
    },
  };
}

function buildManagementRouter(config: AgentConfig, core: AgentCore): Router {
  const router = new Router();

  router.add("GET", "/api/v1/health", () =>
    jsonResponse({ ok: true, name: AGENT_NAME, version: AGENT_VERSION }),
  );

  router.add("GET", "/api/v1/meta", () =>
    jsonResponse({
      name: AGENT_NAME,
      version: AGENT_VERSION,
      bunVersion: process.versions.bun,
      execPath: process.execPath,
      dataDir: config.dataDir,
      managementPort: config.managementPort,
      deployPort: config.publicPort,
    }),
  );

  router.add("GET", "/api/v1/apps", () =>
    jsonResponse({ apps: core.apps.list() }),
  );

  router.add("POST", "/api/v1/apps", async (request) => {
    const body = await readJson(request);
    const app = core.apps.create(body);
    await core.cloudflare.trySync();
    return jsonResponse({ app }, 201);
  });

  router.add("GET", "/api/v1/apps/:appId", (_request, params) =>
    jsonResponse({ app: core.apps.get(params.appId!) }),
  );

  router.add("DELETE", "/api/v1/apps/:appId", async (_request, params) => {
    const app = core.apps.get(params.appId!);
    if (core.cleanupApp) {
      try {
        await core.cleanupApp(app);
      } catch (error) {
        console.error(`[agent] failed to clean up app ${app.name}`, error);
      }
    }
    core.apps.delete(app.id);
    await core.cloudflare.afterAppDeleted(app);
    return noContent();
  });

  router.add("GET", "/api/v1/cloudflare", () =>
    jsonResponse({ cloudflare: core.cloudflare.status() }),
  );

  router.add("POST", "/api/v1/cloudflare/connect", async (request) => {
    const body = await readJson(request);
    const cloudflare = await core.cloudflare.connect(body);
    return jsonResponse({ cloudflare });
  });

  router.add("POST", "/api/v1/cloudflare/sync", async () => {
    await core.cloudflare.trySync();
    return jsonResponse({ cloudflare: core.cloudflare.status() });
  });

  router.add("DELETE", "/api/v1/cloudflare", async () => {
    const cloudflare = await core.cloudflare.disconnect();
    return jsonResponse({ cloudflare });
  });

  router.add("GET", "/api/v1/apps/:appId/env", (_request, params) =>
    jsonResponse({ env: core.envs.getAll(params.appId!) }),
  );

  router.add(
    "PUT",
    "/api/v1/apps/:appId/environments/:env/env",
    async (request, params) => {
      const environment = parseEnvironment(params.env!);
      const body = await readJson(request);
      const app = core.apps.get(params.appId!);
      const previous = core.envs.listFor(app.id, environment);
      const vars = core.envs.replace(app.id, environment, body);
      let applied: boolean;
      try {
        applied = await core.applyEnvChange(app.id, environment);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        core.envs.replace(app.id, environment, { vars: previous });
        try {
          await core.applyEnvChange(app.id, environment);
        } catch (rollbackError) {
          console.error(
            `[agent] env rollback failed for ${app.name}/${environment}`,
            rollbackError,
          );
        }
        throw new HttpError(
          502,
          "ENV_APPLY_FAILED",
          `The restart failed with the new env: ${message}. Previous env vars were restored.`,
        );
      }
      return jsonResponse({ vars, applied });
    },
  );

  router.add("GET", "/api/v1/apps/:appId/snapshots", (_request, params) => {
    const app = core.apps.get(params.appId!);
    return jsonResponse({ snapshots: core.snapshots.list(app.id) });
  });

  router.add("POST", "/api/v1/apps/:appId/snapshots", (_request, params) => {
    const app = core.apps.get(params.appId!);
    try {
      const snapshot = core.snapshots.create(app.id, { reason: "manual" });
      return jsonResponse({ snapshot }, 201);
    } catch (error) {
      throw new HttpError(500, "SNAPSHOT_FAILED", errorMessage(error));
    }
  });

  router.add(
    "POST",
    "/api/v1/apps/:appId/snapshots/:snapshotId/restore",
    async (_request, params) => {
      const app = core.apps.get(params.appId!);
      try {
        const result = await core.restoreSnapshot(app.id, params.snapshotId!);
        return jsonResponse(result);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          500,
          "SNAPSHOT_RESTORE_FAILED",
          errorMessage(error),
        );
      }
    },
  );

  router.add(
    "POST",
    "/api/v1/apps/:appId/deploy-tokens",
    async (request, params) => {
      const body = await readJson(request, { optional: true });
      const created = core.tokens.create(params.appId!, body);
      return jsonResponse(created, 201);
    },
  );

  router.add("GET", "/api/v1/apps/:appId/deploy-tokens", (_request, params) =>
    jsonResponse({
      deployTokens: core.tokens.list(params.appId!),
    }),
  );

  router.add("DELETE", "/api/v1/deploy-tokens/:tokenId", (_request, params) =>
    jsonResponse({ deployToken: core.tokens.revoke(params.tokenId!) }),
  );

  router.add(
    "GET",
    "/api/v1/apps/:appId/deployments",
    (_request, params, url) => {
      core.apps.get(params.appId!);
      const environmentParam = url.searchParams.get("environment");
      const environment =
        environmentParam === null
          ? undefined
          : parseEnvironment(environmentParam);
      return jsonResponse({
        deployments: core.queue.listDeployments({
          appId: params.appId!,
          environment,
        }),
      });
    },
  );

  router.add(
    "POST",
    "/api/v1/apps/:appId/environments/:env/deployments",
    async (request, params) => {
      const environment = parseEnvironment(params.env!);
      const app = core.apps.get(params.appId!);
      const body = await readJson(request);
      const { ref, sha } = parseRefAndSha(asRecord(body));
      const deployment = core.queue.enqueue({
        appId: app.id,
        environment,
        ref,
        sha,
        trigger: "dashboard",
      });
      return jsonResponse({ deployment }, 202);
    },
  );

  router.add("GET", "/api/v1/apps/:appId/versions", (_request, params) => {
    const app = core.apps.get(params.appId!);
    return jsonResponse({
      versions: core.releases.listWithLiveState(app.id),
    });
  });

  router.add("POST", "/api/v1/apps/:appId/promote", async (request, params) => {
    const app = core.apps.get(params.appId!);
    const staging = core.apps.findEnvironment(app.id, "staging");
    if (!staging) {
      throw notFound("Staging environment not found", "ENVIRONMENT_NOT_FOUND");
    }

    const body = await readJson(request, { optional: true });
    const record = asRecord(body);
    const requested = getString(record, "releaseId");
    const releaseId = requested === null ? staging.releaseId : requested.trim();
    if (releaseId === null || releaseId === "") {
      throw new HttpError(
        409,
        "NOTHING_TO_PROMOTE",
        "Staging has no live release to promote. Deploy to staging first.",
      );
    }

    const release = core.releases.get(releaseId);
    if (!release || release.appId !== app.id) {
      throw notFound("Release not found", "RELEASE_NOT_FOUND");
    }
    const version = core.releases
      .listWithLiveState(app.id)
      .find((item) => item.id === release.id);
    if (!version) {
      throw notFound("Release not found", "RELEASE_NOT_FOUND");
    }
    if (version.productionCurrent) {
      throw new HttpError(
        409,
        "RELEASE_ALREADY_LIVE",
        "This release is already live in production.",
      );
    }

    let trigger: "promote" | "rollback";
    if (version.stagingCurrent) {
      trigger = "promote";
    } else if (version.productionLive) {
      trigger = "rollback";
    } else if (version.stagingLive) {
      trigger = "promote";
    } else {
      throw new HttpError(
        409,
        "RELEASE_NOT_VERIFIED",
        "This release has not been live on staging yet.",
      );
    }

    const deployment = core.queue.enqueue({
      appId: app.id,
      environment: "production",
      ref: release.gitRef,
      sha: release.gitSha,
      trigger,
      releaseId: release.id,
    });
    return jsonResponse({ deployment }, 202);
  });

  router.add("GET", "/api/v1/deployments", () =>
    jsonResponse({ deployments: core.queue.listDeployments() }),
  );

  router.add(
    "GET",
    "/api/v1/deployments/:deploymentId/logs",
    (_request, params) => {
      const deployment = core.queue.getDeployment(params.deploymentId!);
      if (!deployment) {
        throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
      }
      return jsonResponse({ lines: core.logs.list(deployment.id) });
    },
  );

  router.add("GET", "/api/v1/deployments/:deploymentId", (_request, params) => {
    const deployment = core.queue.getDeployment(params.deploymentId!);
    if (!deployment) {
      throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
    }
    return jsonResponse({ deployment });
  });

  return router;
}

function buildDeployRouter(core: AgentCore, config: AgentConfig): Router {
  const router = new Router();

  router.add("POST", "/github", async (request) => {
    const secret = config.webhookSecret ?? null;
    if (secret === null) {
      throw new HttpError(
        503,
        "WEBHOOK_NOT_CONFIGURED",
        "Set BUNSTATION_WEBHOOK_SECRET on the agent to accept GitHub webhooks.",
      );
    }

    const body = await request.text();
    const signature = request.headers.get("x-hub-signature-256");
    if (signature === null || !verifyGitHubSignature(secret, body, signature)) {
      throw new HttpError(
        401,
        "INVALID_SIGNATURE",
        "GitHub webhook signature did not match.",
      );
    }

    const event = request.headers.get("x-github-event");
    if (event !== "push") {
      return jsonResponse({ ok: true, queued: [], ignored: true });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body) as unknown;
    } catch {
      throw new HttpError(
        400,
        "INVALID_JSON",
        "Webhook body must be valid JSON.",
      );
    }

    const record = asRecord(payload);
    const ref = getString(record, "ref");
    const after = getString(record, "after");
    const repository = record.repository;
    if (
      ref === null ||
      after === null ||
      !isRecord(repository) ||
      typeof repository.full_name !== "string"
    ) {
      throw new HttpError(
        400,
        "INVALID_WEBHOOK_PAYLOAD",
        "Push payload is missing ref, after or repository.full_name.",
      );
    }
    const fullName = repository.full_name;

    if (
      record.deleted === true ||
      !/^[0-9a-f]{40}$/i.test(after) ||
      /^0+$/.test(after)
    ) {
      return jsonResponse({ ok: true, queued: [], ignored: true }, 202);
    }

    const repoUrl = `https://github.com/${fullName}`;
    const queued: Array<{ app: string; deploymentId: string }> = [];
    for (const app of core.apps.list()) {
      if (app.repoUrl !== repoUrl) continue;
      if (ref !== `refs/heads/${app.stagingBranch}`) continue;
      const deployment = core.queue.enqueue({
        appId: app.id,
        environment: "staging",
        ref,
        sha: after.toLowerCase(),
        trigger: "webhook",
      });
      queued.push({ app: app.name, deploymentId: deployment.id });
    }
    return jsonResponse({ ok: true, queued }, 202);
  });

  router.add("POST", "/api/v1/deploy", async (request) => {
    const token = core.tokens.verify(requireBearer(request));
    const body = await readJson(request);
    const record = asRecord(body);

    const appName = getString(record, "app", { required: true })!.trim();
    const environmentField = record.environment;
    if (
      environmentField !== undefined &&
      environmentField !== null &&
      environmentField !== "staging"
    ) {
      throw new HttpError(
        400,
        "TOKEN_STAGING_ONLY",
        "Deploy tokens deploy to staging only. Promote staging releases to production in the dashboard.",
      );
    }
    const { ref, sha } = parseRefAndSha(record);

    const app = core.apps.findByName(appName);
    if (!app) throw notFound("App not found", "APP_NOT_FOUND");

    core.tokens.authorize(token, app.id, ref);
    if (!core.apps.findEnvironment(app.id, "staging")) {
      throw notFound("Environment not found", "ENVIRONMENT_NOT_FOUND");
    }

    const deployment = core.queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref,
      sha,
      trigger: "api",
    });
    return jsonResponse({ deployment }, 202);
  });

  router.add("GET", "/api/v1/deployments/:deploymentId", (request, params) => {
    const token = core.tokens.verify(requireBearer(request));
    const deployment = core.queue.getDeployment(params.deploymentId!);
    if (
      !deployment ||
      deployment.appId !== token.appId ||
      deployment.environment !== "staging"
    ) {
      throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
    }
    return jsonResponse({ deployment });
  });

  return router;
}

function serveUi(request: Request, uiRoot: string): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return null;
  }
  if (pathname.startsWith("/api/")) return null;

  const relativePath = pathname.replace(/^\/+/, "");
  const candidate = resolve(
    uiRoot,
    relativePath === "" ? "index.html" : relativePath,
  );
  const prefix = uiRoot.endsWith(sep) ? uiRoot : `${uiRoot}${sep}`;
  if (candidate !== uiRoot && !candidate.startsWith(prefix)) return null;

  const filePath = isFile(candidate) ? candidate : join(uiRoot, "index.html");
  if (!isFile(filePath)) return null;

  const file = Bun.file(filePath);
  const headers = new Headers();
  if (file.type !== "") headers.set("content-type", file.type);
  headers.set(
    "cache-control",
    filePath.endsWith("index.html")
      ? "no-cache"
      : "public, max-age=31536000, immutable",
  );
  return new Response(request.method === "HEAD" ? null : file, { headers });
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function verifyGitHubSignature(
  secret: string,
  body: string,
  header: string,
): boolean {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const given = match[1]!.toLowerCase();
  return timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(given, "hex"),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
