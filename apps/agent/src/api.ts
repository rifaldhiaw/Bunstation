import {
  isTerminalDeploymentStatus,
  type Deployment,
  type EnvironmentName,
} from "@bunstation/shared";
import type { AgentConfig } from "./lib/config.ts";
import { errorMessage, HttpError, notFound } from "./lib/errors.ts";
import {
  requireBearer,
  Router,
  sseResponse,
  type RouteHandler,
} from "./lib/http.ts";
import {
  asRecord,
  getString,
  parseEnvironment,
  parseRefAndSha,
} from "./lib/validation.ts";
import { AGENT_NAME, AGENT_VERSION } from "./lib/version.ts";
import type { LogEntry } from "./services/logs.ts";
import type { AgentCore } from "./server.ts";

const API_PREFIX = "/api/v1";

export function buildManagementApi(
  config: AgentConfig,
  core: AgentCore,
): Router {
  const router = new Router();
  const route = (
    method: string,
    path: string,
    handler: RouteHandler,
    options: { status?: number } = {},
  ): void => {
    router.add(method, `${API_PREFIX}${path}`, handler, options);
  };

  route("GET", "/health", () => ({
    ok: true,
    name: AGENT_NAME,
    version: AGENT_VERSION,
  }));
  route("GET", "/meta", () => ({
    name: AGENT_NAME,
    version: AGENT_VERSION,
    bunVersion: process.versions.bun,
    execPath: process.execPath,
    dataDir: config.dataDir,
    managementPort: config.managementPort,
    deployPort: config.publicPort,
  }));
  route("GET", "/system/health", () => ({
    health: core.systemHealth.sample(),
  }));

  route("GET", "/apps", () => ({ apps: core.apps.list() }));
  route(
    "POST",
    "/apps",
    async ({ input }) => {
      const app = core.apps.create(requireInput(input));
      await core.cloudflare.trySync();
      await core.github.trySync();
      return { app };
    },
    { status: 201 },
  );
  route("GET", "/apps/:appId", ({ params }) => ({
    app: core.apps.get(params.appId!),
  }));
  route(
    "DELETE",
    "/apps/:appId",
    async ({ params }) => {
      const app = core.apps.get(params.appId!);
      if (core.cleanupApp) {
        try {
          await core.cleanupApp(app);
        } catch (error) {
          console.error(`[agent] failed to clean up app ${app.name}`, error);
        }
      }
      await core.afterAppDeleted(app);
      await core.github.afterAppDeleted(app);
      await core.cloudflare.beforeAppDeleted(app);
      core.apps.delete(app.id);
      await core.cloudflare.afterAppDeleted(app);
      try {
        await core.removeAppFiles(app);
      } catch (error) {
        console.error(
          `[agent] failed to delete files for app ${app.name}`,
          error,
        );
      }
    },
    { status: 204 },
  );
  route("GET", "/apps/:appId/versions", ({ params }) => {
    const app = core.apps.get(params.appId!);
    return { versions: core.releases.listWithLiveState(app.id) };
  });
  route(
    "POST",
    "/apps/:appId/promote",
    ({ params, input }) => {
      const app = core.apps.get(params.appId!);
      const staging = core.apps.findEnvironment(app.id, "staging");
      if (!staging) {
        throw notFound(
          "Staging environment not found",
          "ENVIRONMENT_NOT_FOUND",
        );
      }

      const requested = getString(asRecord(input), "releaseId");
      const releaseId =
        requested === null ? staging.releaseId : requested.trim();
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
      return { deployment };
    },
    { status: 202 },
  );

  route("GET", "/apps/:appId/env", ({ params }) => ({
    env: core.envs.getAll(params.appId!),
  }));
  route(
    "PUT",
    "/apps/:appId/environments/:env/env",
    async ({ params, input }) => {
      const environment = parseEnvironment(params.env!);
      const app = core.apps.get(params.appId!);
      assertNoActiveDeploy(core, app.id, environment);
      const previous = core.envs.listFor(app.id, environment);
      const vars = core.envs.replace(app.id, environment, input);
      let applied: boolean;
      try {
        applied = await core.applyEnvChange(app.id, environment);
      } catch (error) {
        const message = errorMessage(error);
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
      return { vars, applied };
    },
  );

  route("GET", "/apps/:appId/deployments", ({ params, input }) => {
    core.apps.get(params.appId!);
    const environmentField = getString(asRecord(input), "environment");
    const environment =
      environmentField === null
        ? undefined
        : parseEnvironment(environmentField);
    return {
      deployments: core.queue.listDeployments({
        appId: params.appId!,
        environment,
      }),
    };
  });
  route(
    "POST",
    "/apps/:appId/environments/:env/deployments",
    ({ params, input }) => {
      const environment = parseEnvironment(params.env!);
      const app = core.apps.get(params.appId!);
      const { ref, sha } = parseRefAndSha(asRecord(input));
      const deployment = core.queue.enqueue({
        appId: app.id,
        environment,
        ref,
        sha,
        trigger: "dashboard",
      });
      return { deployment };
    },
    { status: 202 },
  );

  route("GET", "/apps/:appId/deploy-tokens", ({ params }) => ({
    deployTokens: core.tokens.list(params.appId!),
  }));
  route(
    "POST",
    "/apps/:appId/deploy-tokens",
    ({ params, input }) => core.tokens.create(params.appId!, input),
    { status: 201 },
  );

  route("GET", "/apps/:appId/domains", ({ params }) => ({
    domains: core.cloudflare.listCustomDomains(params.appId!),
  }));
  route(
    "POST",
    "/apps/:appId/domains",
    async ({ params, input }) => ({
      domain: await core.cloudflare.addCustomDomain(params.appId!, input),
    }),
    { status: 201 },
  );

  route("GET", "/apps/:appId/snapshots", ({ params }) => {
    const app = core.apps.get(params.appId!);
    return { snapshots: core.snapshots.list(app.id) };
  });
  route(
    "POST",
    "/apps/:appId/snapshots",
    ({ params, input }) => {
      const app = core.apps.get(params.appId!);
      const record = asRecord(input);
      const environment =
        record.environment === undefined
          ? "production"
          : parseEnvironment(record.environment as string);
      try {
        const snapshot = core.snapshots.create(app.id, {
          reason: "manual",
          environment,
        });
        return { snapshot };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(500, "SNAPSHOT_FAILED", errorMessage(error));
      }
    },
    { status: 201 },
  );
  route(
    "POST",
    "/apps/:appId/snapshots/:snapshotId/restore",
    async ({ params }) => {
      const app = core.apps.get(params.appId!);
      const snapshot = core.snapshots.get(app.id, params.snapshotId!);
      assertNoActiveDeploy(core, app.id, snapshot.environment);
      try {
        return await core.restoreSnapshot(app.id, params.snapshotId!);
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
  route("POST", "/apps/:appId/snapshots/:snapshotId/drill", ({ params }) => {
    const app = core.apps.get(params.appId!);
    return { drill: core.snapshots.drill(app.id, params.snapshotId!) };
  });
  route(
    "POST",
    "/apps/:appId/snapshots/:snapshotId/upload",
    async ({ params }) => {
      const app = core.apps.get(params.appId!);
      return {
        upload: await core.snapshots.upload(app.id, params.snapshotId!),
      };
    },
    { status: 202 },
  );

  route(
    "DELETE",
    "/domains/:domainId",
    async ({ params }) => {
      await core.cloudflare.removeCustomDomain(params.domainId!);
    },
    { status: 204 },
  );
  route("DELETE", "/deploy-tokens/:tokenId", ({ params }) => ({
    deployToken: core.tokens.revoke(params.tokenId!),
  }));

  route("GET", "/deployments", () => ({
    deployments: core.queue.listDeployments(),
  }));
  route("GET", "/deployments/:deploymentId", ({ params }) => ({
    deployment: getDeploymentOrThrow(core, params.deploymentId!),
  }));
  route("GET", "/deployments/:deploymentId/logs", ({ params }) => ({
    lines: core.logs.list(getDeploymentOrThrow(core, params.deploymentId!).id),
  }));
  route(
    "GET",
    "/deployments/:deploymentId/logs/stream",
    ({ request, params }) => {
      const deployment = getDeploymentOrThrow(core, params.deploymentId!);
      const lastEventId = request.headers.get("last-event-id") ?? undefined;
      return sseResponse(
        streamDeploymentLogs(core, deployment.id, request.signal, lastEventId),
      );
    },
  );

  route("GET", "/cloudflare", () => ({
    cloudflare: core.cloudflare.status(),
  }));
  route("POST", "/cloudflare/connect", async ({ input }) => {
    const cloudflare = await core.cloudflare.connect(requireInput(input));
    await core.github.trySync();
    return { cloudflare };
  });
  route("POST", "/cloudflare/sync", async () => {
    await core.cloudflare.trySync();
    await core.github.trySync();
    return { cloudflare: core.cloudflare.status() };
  });
  route("DELETE", "/cloudflare", async () => ({
    cloudflare: await core.cloudflare.disconnect(),
  }));

  route("GET", "/github", () => ({ github: core.github.status() }));
  route("POST", "/github/connect", async ({ input }) => ({
    github: await core.github.connect(requireInput(input)),
  }));
  route("POST", "/github/sync", async () => {
    await core.github.trySync();
    return { github: core.github.status() };
  });
  route("DELETE", "/github", async () => ({
    github: await core.github.disconnect(),
  }));

  route("GET", "/agent-backups", () => ({ backups: core.backups.list() }));
  route(
    "POST",
    "/agent-backups",
    () => ({ backup: core.backups.create({ reason: "manual" }) }),
    { status: 201 },
  );
  route(
    "DELETE",
    "/agent-backups/:backupId",
    ({ params }) => {
      core.backups.remove(params.backupId!);
    },
    { status: 204 },
  );

  route("GET", "/notifications", () => ({
    notifications: core.notifications.status(),
  }));
  route("PUT", "/notifications", ({ input }) => ({
    notifications: core.notifications.configure(input),
  }));
  route("POST", "/notifications/test", async () => {
    return core.notifications.test();
  });

  route("GET", "/runtimes", () => ({ runtimes: core.runtimes.list() }));
  route(
    "POST",
    "/runtimes",
    async ({ input }) => ({ runtime: await core.runtimes.install(input) }),
    { status: 201 },
  );
  route(
    "POST",
    "/runtimes/:version/rebuild",
    ({ params }) => ({
      deployments: core.rebuildOnRuntime(params.version!),
    }),
    { status: 202 },
  );
  route(
    "DELETE",
    "/runtimes/:version",
    ({ params }) => {
      core.runtimes.remove(params.version!);
    },
    { status: 204 },
  );

  return router;
}

export function buildDeployApi(core: AgentCore): Router {
  const router = new Router();

  router.add(
    "POST",
    `${API_PREFIX}/deploy`,
    async ({ request, input }) => {
      const token = core.tokens.verify(requireBearer(request.headers));
      const record = asRecord(requireInput(input));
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
      return { deployment };
    },
    { status: 202 },
  );
  router.add(
    "GET",
    `${API_PREFIX}/deployments/:deploymentId`,
    ({ request, params }) => {
      const token = core.tokens.verify(requireBearer(request.headers));
      const deployment = core.queue.getDeployment(params.deploymentId!);
      if (
        !deployment ||
        deployment.appId !== token.appId ||
        deployment.environment !== "staging"
      ) {
        throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
      }
      return { deployment };
    },
  );

  return router;
}

async function* streamDeploymentLogs(
  core: AgentCore,
  deploymentId: string,
  signal: AbortSignal | undefined,
  lastEventId: string | undefined,
): AsyncGenerator<{ id: number; line: string }> {
  const after = parseLastEventId(lastEventId);
  const pending: LogEntry[] = [];
  let wake: (() => void) | null = null;
  const wakeUp = (): void => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const unsubscribe = core.logs.subscribe(deploymentId, (entry) => {
    pending.push(entry);
    wakeUp();
  });
  signal?.addEventListener("abort", wakeUp, { once: true });

  try {
    let cursor = 0;
    const initial =
      after === null
        ? core.logs.listEntries(deploymentId)
        : core.logs.listEntries(deploymentId, { after });
    for (const entry of initial) {
      if (entry.id <= cursor) continue;
      cursor = entry.id;
      yield { id: entry.id, line: entry.line };
    }

    for (;;) {
      let emitted = false;
      while (pending.length > 0) {
        const entry = pending.shift()!;
        if (entry.id <= cursor) continue;
        cursor = entry.id;
        emitted = true;
        yield { id: entry.id, line: entry.line };
      }
      if (signal?.aborted) break;

      const current = core.queue.getDeployment(deploymentId);
      if (current === null || isTerminalDeploymentStatus(current.status)) {
        if (pending.length === 0) break;
        continue;
      }
      if (emitted) continue;

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, 250);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", wakeUp);
  }
}

function parseLastEventId(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const id = Number(trimmed);
  return Number.isSafeInteger(id) ? id : null;
}

function requireInput<T>(input: T | undefined): T {
  if (input === undefined) {
    throw new HttpError(400, "EMPTY_BODY", "Request body is required");
  }
  return input;
}

function assertNoActiveDeploy(
  core: AgentCore,
  appId: string,
  environment: EnvironmentName,
): void {
  const active = core.queue
    .listDeployments({ appId, environment })
    .find((deployment) => !isTerminalDeploymentStatus(deployment.status));
  if (!active) return;
  throw new HttpError(
    409,
    "DEPLOY_IN_PROGRESS",
    `A ${active.environment} deploy is ${active.status} for this app. Wait for it to finish before changing env vars or restoring data.`,
  );
}

function getDeploymentOrThrow(
  core: AgentCore,
  deploymentId: string,
): Deployment {
  const deployment = core.queue.getDeployment(deploymentId);
  if (!deployment) {
    throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
  }
  return deployment;
}
