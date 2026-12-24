import {
  isTerminalDeploymentStatus,
  type AppWithEnvironments,
  type ColorSlot,
  type DeployRoutes,
  type Deployment,
  type Environment,
  type EnvironmentName,
  type ManagementRoutes,
} from "@bunstation/shared";
import type { AgentConfig } from "./lib/config.ts";
import { badRequest, errorMessage, HttpError, notFound } from "./lib/errors.ts";
import {
  createRouter,
  requireBearer,
  sseResponse,
  type Router,
} from "./lib/http.ts";
import {
  asRecord,
  getString,
  parseEnvironment,
  parseRefAndSha,
} from "./lib/validation.ts";
import { AGENT_NAME, AGENT_VERSION } from "./lib/version.ts";
import type { LogEntry } from "./services/logs.ts";
import type { RuntimeLogTarget } from "./services/runtime-logs.ts";
import type { AgentCore } from "./server.ts";

export function buildManagementApi(
  config: AgentConfig,
  core: AgentCore,
): Router {
  return createRouter<ManagementRoutes>({
    "GET /health": () => ({
      ok: true,
      name: AGENT_NAME,
      version: AGENT_VERSION,
    }),
    "GET /meta": () => ({
      name: AGENT_NAME,
      version: AGENT_VERSION,
      bunVersion: process.versions.bun,
      execPath: process.execPath,
      dataDir: config.dataDir,
      managementPort: config.managementPort,
      deployPort: config.publicPort,
      upgradeSupported: core.updates.supportsUpgrade(),
    }),
    "GET /system/update": async () => ({
      update: await core.updates.status(),
    }),
    "POST /system/update/check": async () => ({
      update: await core.updates.status(true),
    }),
    "POST /system/upgrade": {
      status: 202,
      handler: ({ input }) => ({
        upgrade: core.updates.start(input),
      }),
    },
    "GET /system/health": () => ({
      health: core.systemHealth.sample(),
    }),
    "GET /apps": () => ({ apps: core.apps.list() }),
    "POST /apps": {
      status: 201,
      handler: async ({ input }) => {
        const body = requireInput(input);
        const record = asRecord(body);
        const envInput = parseCreateEnv(record.env);
        const app = core.apps.create(body);
        try {
          for (const [environment, vars] of envInput) {
            core.envs.replace(app.id, environment, { vars });
          }
        } catch (error) {
          core.apps.delete(app.id);
          throw error;
        }
        await core.cloudflare.trySync();
        await core.github.trySync();
        return { app };
      },
    },
    "POST /apps/env-template/scan": async ({ input }) => {
      const record = asRecord(requireInput(input));
      const repoUrl = getString(record, "repoUrl", { required: true })!.trim();
      const rootDirectory = getString(record, "rootDirectory");
      return core.envTemplates.scanRepo({
        repoUrl,
        rootDirectory:
          rootDirectory === null || rootDirectory.trim() === ""
            ? null
            : rootDirectory.trim(),
      });
    },
    "POST /apps/inspect-repo": async ({ input }) => {
      const record = asRecord(requireInput(input));
      const repoUrl = getString(record, "repoUrl", { required: true })!.trim();
      const rootDirectory = getString(record, "rootDirectory");
      return core.envTemplates.inspectRepo({
        repoUrl,
        rootDirectory:
          rootDirectory === null || rootDirectory.trim() === ""
            ? null
            : rootDirectory.trim(),
      });
    },
    "GET /apps/:appId": ({ params }) => ({
      app: core.apps.get(params.appId),
    }),
    "PUT /apps/:appId": async ({ params, input }) => {
      const before = core.apps.get(params.appId);
      const app = core.apps.update(params.appId, input);
      if (app.deployMode !== before.deployMode) {
        await core.github.trySync();
      }
      return { app };
    },
    "DELETE /apps/:appId": {
      status: 204,
      handler: async ({ params }) => {
        const app = core.apps.get(params.appId);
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
        core.runtimeLogs.clearApp(app.id);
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
    },
    "GET /apps/:appId/versions": ({ params }) => {
      const app = core.apps.get(params.appId);
      return { versions: core.releases.listWithLiveState(app.id) };
    },
    "POST /apps/:appId/promote": {
      status: 202,
      handler: ({ params, input }) => {
        const app = core.apps.get(params.appId);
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
    },
    "GET /apps/:appId/env": ({ params }) => ({
      env: core.envs.getAll(params.appId),
    }),
    "GET /apps/:appId/env-template": ({ params }) => {
      const app = core.apps.get(params.appId);
      return { template: core.envTemplates.get(app.id) };
    },
    "PUT /apps/:appId/environments/:env/env": async ({ params, input }) => {
      const environment = parseEnvironment(params.env);
      const app = core.apps.get(params.appId);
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
    "PUT /apps/:appId/environments/:env/subdomain": async ({
      params,
      input,
    }) => {
      const environment = parseEnvironment(params.env);
      return {
        environment: await core.cloudflare.setSubdomain(
          params.appId,
          environment,
          input,
        ),
      };
    },
    "GET /apps/:appId/deployments": ({ params, input }) => {
      core.apps.get(params.appId);
      const environmentField = getString(asRecord(input), "environment");
      const environment =
        environmentField === null
          ? undefined
          : parseEnvironment(environmentField);
      return {
        deployments: core.queue.listDeployments({
          appId: params.appId,
          environment,
        }),
      };
    },
    "POST /apps/:appId/environments/:env/deployments": {
      status: 202,
      handler: ({ params, input }) => {
        const environment = parseEnvironment(params.env);
        const app = core.apps.get(params.appId);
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
    },
    "GET /apps/:appId/environments/:env/logs": ({ params }) => {
      const environment = parseEnvironment(params.env);
      const app = core.apps.get(params.appId);
      const record = requireEnvironment(app, environment);
      return { lines: core.runtimeLogs.list(runtimeLogTarget(app, record)) };
    },
    "GET /apps/:appId/environments/:env/logs/stream": ({ request, params }) => {
      const environment = parseEnvironment(params.env);
      const app = core.apps.get(params.appId);
      const record = requireEnvironment(app, environment);
      const lastEventId = request.headers.get("last-event-id") ?? undefined;
      return sseResponse(
        streamRuntimeLogs(core, app, record, request.signal, lastEventId),
      );
    },
    "GET /apps/:appId/deploy-tokens": ({ params }) => ({
      deployTokens: core.tokens.list(params.appId),
    }),
    "POST /apps/:appId/deploy-tokens": {
      status: 201,
      handler: ({ params, input }) => core.tokens.create(params.appId, input),
    },
    "GET /apps/:appId/domains": ({ params }) => ({
      domains: core.cloudflare.listCustomDomains(params.appId),
    }),
    "POST /apps/:appId/domains": {
      status: 201,
      handler: async ({ params, input }) => ({
        domain: await core.cloudflare.addCustomDomain(params.appId, input),
      }),
    },
    "GET /apps/:appId/snapshots": ({ params }) => {
      const app = core.apps.get(params.appId);
      return { snapshots: core.snapshots.list(app.id) };
    },
    "POST /apps/:appId/snapshots": {
      status: 201,
      handler: ({ params, input }) => {
        const app = core.apps.get(params.appId);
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
    },
    "POST /apps/:appId/snapshots/:snapshotId/restore": async ({ params }) => {
      const app = core.apps.get(params.appId);
      const snapshot = core.snapshots.get(app.id, params.snapshotId);
      assertNoActiveDeploy(core, app.id, snapshot.environment);
      try {
        return await core.restoreSnapshot(app.id, params.snapshotId);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          500,
          "SNAPSHOT_RESTORE_FAILED",
          errorMessage(error),
        );
      }
    },
    "POST /apps/:appId/snapshots/:snapshotId/drill": ({ params }) => {
      const app = core.apps.get(params.appId);
      return { drill: core.snapshots.drill(app.id, params.snapshotId) };
    },
    "POST /apps/:appId/snapshots/:snapshotId/upload": {
      status: 202,
      handler: async ({ params }) => {
        const app = core.apps.get(params.appId);
        return {
          upload: await core.snapshots.upload(app.id, params.snapshotId),
        };
      },
    },
    "DELETE /domains/:domainId": {
      status: 204,
      handler: async ({ params }) => {
        await core.cloudflare.removeCustomDomain(params.domainId);
      },
    },
    "DELETE /deploy-tokens/:tokenId": ({ params }) => ({
      deployToken: core.tokens.revoke(params.tokenId),
    }),
    "GET /deployments": () => ({
      deployments: core.queue.listDeployments(),
    }),
    "GET /deployments/:deploymentId": ({ params }) => ({
      deployment: getDeploymentOrThrow(core, params.deploymentId),
    }),
    "GET /deployments/:deploymentId/logs": ({ params }) => ({
      lines: core.logs.list(getDeploymentOrThrow(core, params.deploymentId).id),
    }),
    "GET /deployments/:deploymentId/logs/stream": ({ request, params }) => {
      const deployment = getDeploymentOrThrow(core, params.deploymentId);
      const lastEventId = request.headers.get("last-event-id") ?? undefined;
      return sseResponse(
        streamDeploymentLogs(core, deployment.id, request.signal, lastEventId),
      );
    },
    "GET /cloudflare": () => ({
      cloudflare: core.cloudflare.status(),
    }),
    "POST /cloudflare/connect": async ({ input }) => {
      const cloudflare = await core.cloudflare.connect(requireInput(input));
      await core.github.trySync();
      return { cloudflare };
    },
    "POST /cloudflare/sync": async () => {
      await core.cloudflare.trySync();
      await core.github.trySync();
      return { cloudflare: core.cloudflare.status() };
    },
    "PUT /cloudflare/dashboard-access": async ({ input }) => ({
      cloudflare: await core.cloudflare.setDashboardAccess(requireInput(input)),
    }),
    "PUT /cloudflare/dashboard-access/subdomain": async ({ input }) => ({
      cloudflare: await core.cloudflare.setDashboardSubdomain(
        requireInput(input),
      ),
    }),
    "DELETE /cloudflare": async () => ({
      cloudflare: await core.cloudflare.disconnect(),
    }),
    "GET /github": () => ({ github: core.github.status() }),
    "POST /github/connect": async ({ input }) => ({
      github: await core.github.connect(requireInput(input)),
    }),
    "POST /github/sync": async () => {
      await core.github.trySync();
      return { github: core.github.status() };
    },
    "DELETE /github": async () => ({
      github: await core.github.disconnect(),
    }),
    "GET /agent-backups": () => ({ backups: core.backups.list() }),
    "POST /agent-backups": {
      status: 201,
      handler: () => ({ backup: core.backups.create({ reason: "manual" }) }),
    },
    "DELETE /agent-backups/:backupId": {
      status: 204,
      handler: ({ params }) => {
        core.backups.remove(params.backupId);
      },
    },
    "GET /notifications": () => ({
      notifications: core.notifications.status(),
    }),
    "PUT /notifications": ({ input }) => ({
      notifications: core.notifications.configure(input),
    }),
    "POST /notifications/test": async () => {
      return core.notifications.test();
    },
    "GET /runtimes": () => ({ runtimes: core.runtimes.list() }),
    "POST /runtimes": {
      status: 201,
      handler: async ({ input }) => ({
        runtime: await core.runtimes.install(input),
      }),
    },
    "POST /runtimes/:version/rebuild": {
      status: 202,
      handler: ({ params }) => ({
        deployments: core.rebuildOnRuntime(params.version),
      }),
    },
    "DELETE /runtimes/:version": {
      status: 204,
      handler: ({ params }) => {
        core.runtimes.remove(params.version);
      },
    },
  });
}

export function buildDeployApi(core: AgentCore): Router {
  return createRouter<DeployRoutes>({
    "POST /deploy": {
      status: 202,
      handler: async ({ request, input }) => {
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
    },
    "GET /deployments/:deploymentId": ({ request, params }) => {
      const token = core.tokens.verify(requireBearer(request.headers));
      const deployment = core.queue.getDeployment(params.deploymentId);
      if (
        !deployment ||
        deployment.appId !== token.appId ||
        deployment.environment !== "staging"
      ) {
        throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
      }
      return { deployment };
    },
  });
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

async function* streamRuntimeLogs(
  core: AgentCore,
  app: Pick<AppWithEnvironments, "id" | "name">,
  environment: Environment,
  signal: AbortSignal | undefined,
  lastEventId: string | undefined,
): AsyncGenerator<{ id?: string | number; line: string }> {
  const pending: LogEntry[] = [];
  let wake: (() => void) | null = null;
  const wakeUp = (): void => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const epoch = core.runtimeLogs.epoch;
  let cursor = parseRuntimeEventId(epoch, lastEventId);
  let slot =
    environment.name === "production" ? environment.activeColor : undefined;

  const targetFor = (candidate: ColorSlot | undefined): RuntimeLogTarget => ({
    appId: app.id,
    appName: app.name,
    environment: environment.name,
    slot: candidate,
  });
  const subscribeTo = (
    candidate: ColorSlot | undefined,
  ): { target: RuntimeLogTarget; unsubscribe: () => void } => {
    const target = targetFor(candidate);
    const unsubscribe = core.runtimeLogs.subscribe(target, (entry) => {
      pending.push(entry);
      wakeUp();
    });
    return { target, unsubscribe };
  };

  let subscription = subscribeTo(slot);
  let target = subscription.target;
  signal?.addEventListener("abort", wakeUp, { once: true });

  try {
    for (const entry of core.runtimeLogs.listEntries(target, {
      after: cursor,
    })) {
      if (entry.id <= cursor) continue;
      cursor = entry.id;
      yield { id: `${epoch}:${entry.id}`, line: entry.line };
    }

    for (;;) {
      let emitted = false;
      while (pending.length > 0) {
        const entry = pending.shift()!;
        if (entry.id <= cursor) continue;
        cursor = entry.id;
        emitted = true;
        yield { id: `${epoch}:${entry.id}`, line: entry.line };
      }
      if (signal?.aborted) break;
      if (core.apps.findById(app.id) === null) break;

      if (environment.name === "production") {
        const current = core.apps.findEnvironment(app.id, "production");
        if (current === null) break;
        if (current.activeColor !== slot) {
          subscription.unsubscribe();
          slot = current.activeColor;
          subscription = subscribeTo(slot);
          target = subscription.target;
          yield { line: `--- switched production to ${slot} ---` };
          for (const entry of core.runtimeLogs.listEntries(target, {
            after: cursor,
          })) {
            if (entry.id <= cursor) continue;
            cursor = entry.id;
            yield { id: `${epoch}:${entry.id}`, line: entry.line };
          }
          continue;
        }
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
    subscription.unsubscribe();
    signal?.removeEventListener("abort", wakeUp);
  }
}

function parseRuntimeEventId(epoch: string, value: string | undefined): number {
  if (value === undefined) return 0;
  const prefix = `${epoch}:`;
  if (!value.startsWith(prefix)) return 0;
  const suffix = value.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return 0;
  const id = Number(suffix);
  return Number.isSafeInteger(id) ? id : 0;
}

function parseLastEventId(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const id = Number(trimmed);
  return Number.isSafeInteger(id) ? id : null;
}

function parseCreateEnv(value: unknown): Array<[EnvironmentName, unknown]> {
  if (value === undefined || value === null) return [];
  const record = asRecord(value);
  const entries: Array<[EnvironmentName, unknown]> = [];
  for (const environment of ["staging", "production"] as const) {
    const vars = record[environment];
    if (vars === undefined) continue;
    if (!Array.isArray(vars)) {
      throw badRequest(
        `${environment} env must be a list of { key, value }`,
        "INVALID_ENV_VARS",
      );
    }
    entries.push([environment, vars]);
  }
  return entries;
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

function requireEnvironment(
  app: AppWithEnvironments,
  environment: EnvironmentName,
): Environment {
  const record = app.environments.find((item) => item.name === environment);
  if (!record) {
    throw notFound("Environment not found", "ENVIRONMENT_NOT_FOUND");
  }
  return record;
}

function runtimeLogTarget(
  app: Pick<AppWithEnvironments, "id" | "name">,
  environment: Environment,
): RuntimeLogTarget {
  return {
    appId: app.id,
    appName: app.name,
    environment: environment.name,
    slot:
      environment.name === "production" ? environment.activeColor : undefined,
  };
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
