import { contract, deployContract } from "@bunstation/api";
import {
  isTerminalDeploymentStatus,
  type Deployment,
  type EnvironmentName,
} from "@bunstation/shared";
import { getOpenAPIMeta } from "@orpc/openapi";
import {
  OpenAPIHandler,
  type OpenAPIHandlerOptions,
} from "@orpc/openapi/fetch";
import {
  COMMON_ERROR_STATUSES,
  implement,
  ORPCError,
  walkProcedureContractsSync,
  withEventMeta,
} from "@orpc/server";
import type {
  StandardHandlerInterceptor,
  StandardHandlerRoutingInterceptor,
} from "@orpc/server/standard";
import type { AgentConfig } from "./lib/config.ts";
import { errorMessage, HttpError, notFound } from "./lib/errors.ts";
import { requireBearer } from "./lib/http.ts";
import type { LogEntry } from "./services/logs.ts";
import type { AgentCore } from "./server.ts";
import {
  asRecord,
  getString,
  parseEnvironment,
  parseRefAndSha,
} from "./lib/validation.ts";
import { AGENT_NAME, AGENT_VERSION } from "./lib/version.ts";

export const API_PREFIX = "/api/v1";

const API_ERROR_STATUSES: Record<string, number> = {
  ...COMMON_ERROR_STATUSES,
  AGENT_BACKUP_NOT_FOUND: 404,
  APP_EXISTS: 409,
  APP_NAME_RESERVED: 400,
  APP_NOT_FOUND: 404,
  CLOUDFLARE_API_MODE_REQUIRED: 409,
  CUSTOM_DOMAIN_EXISTS: 409,
  CUSTOM_DOMAIN_NOT_FOUND: 404,
  CUSTOM_DOMAIN_ZONE_NOT_FOUND: 400,
  CLOUDFLARE_ACCOUNT_NOT_FOUND: 400,
  CLOUDFLARE_API_ERROR: 502,
  CLOUDFLARE_BAD_RESPONSE: 502,
  CLOUDFLARE_NOT_CONNECTED: 409,
  CLOUDFLARE_TOKEN_INVALID: 400,
  CLOUDFLARE_TUNNEL_FAILED: 502,
  CLOUDFLARE_TUNNEL_TOKEN_MISSING: 502,
  CLOUDFLARE_UNREACHABLE: 502,
  CLOUDFLARE_ZONE_NOT_FOUND: 400,
  DEPLOY_IN_PROGRESS: 409,
  DEPLOYMENT_NOT_FOUND: 404,
  DUPLICATE_ENV_KEY: 400,
  EMPTY_BODY: 400,
  ENVIRONMENT_NOT_FOUND: 404,
  ENV_APPLY_FAILED: 502,
  ENV_VALUE_TOO_LONG: 400,
  GITHUB_API_ERROR: 502,
  GITHUB_BAD_RESPONSE: 502,
  GITHUB_NOT_CONNECTED: 409,
  GITHUB_TOKEN_INVALID: 400,
  GITHUB_UNREACHABLE: 502,
  INTERNAL_ERROR: 500,
  INVALID_GITHUB_TOKEN: 400,
  INVALID_API_TOKEN: 400,
  INVALID_APP_NAME: 400,
  INVALID_BODY: 400,
  INVALID_CLOUDFLARE_MODE: 400,
  INVALID_CUSTOM_DOMAIN: 400,
  INVALID_TUNNEL_TOKEN: 400,
  INVALID_ENTRY: 400,
  INVALID_ENV_KEY: 400,
  INVALID_ENV_VALUE: 400,
  INVALID_ENV_VAR: 400,
  INVALID_ENV_VARS: 400,
  INVALID_ENVIRONMENT: 400,
  INVALID_HEALTH_PATH: 400,
  INVALID_INPUT: 400,
  INVALID_JSON: 400,
  INVALID_LABEL: 400,
  INVALID_PATH: 400,
  INVALID_REF: 400,
  INVALID_REF_PREFIX: 400,
  INVALID_REPO_URL: 400,
  INVALID_ROOT_DIRECTORY: 400,
  INVALID_SHA: 400,
  INVALID_SIGNATURE: 401,
  INVALID_STAGING_BRANCH: 400,
  INVALID_TOKEN: 401,
  INVALID_WEBHOOK_PAYLOAD: 400,
  INVALID_ZONE_NAME: 400,
  METHOD_NOT_ALLOWED: 405,
  NO_PORTS_AVAILABLE: 503,
  INVALID_BUN_VERSION: 400,
  INVALID_NOTIFICATION_URL: 400,
  NOTIFICATIONS_NOT_CONFIGURED: 409,
  NOTIFICATION_FAILED: 502,
  RUNTIME_DOWNLOAD_FAILED: 502,
  RUNTIME_IN_USE: 409,
  RUNTIME_INSTALL_FAILED: 502,
  RUNTIME_NOT_DEFAULT: 409,
  RUNTIME_NOT_FOUND: 404,
  UNSUPPORTED_PLATFORM: 400,
  NOTHING_TO_PROMOTE: 409,
  RELEASE_ALREADY_LIVE: 409,
  RELEASE_NOT_FOUND: 404,
  RELEASE_NOT_VERIFIED: 409,
  RESERVED_ENV_KEY: 400,
  RESTORE_RELEASE_MISMATCH: 409,
  RESTORE_UNAVAILABLE: 503,
  SNAPSHOT_DRILL_FAILED: 422,
  SNAPSHOT_FAILED: 500,
  SNAPSHOT_NOT_FOUND: 404,
  SNAPSHOT_RESTORE_FAILED: 500,
  SNAPSHOT_UPLOAD_FAILED: 502,
  STORAGE_NOT_CONFIGURED: 409,
  TOKEN_NOT_FOUND: 404,
  TOKEN_REF_FORBIDDEN: 403,
  TOKEN_SCOPE_MISMATCH: 403,
  TOKEN_STAGING_ONLY: 400,
  TOO_MANY_ENV_VARS: 400,
  UNAUTHORIZED: 401,
  WEBHOOK_NOT_CONFIGURED: 503,
  WEBHOOK_URL_UNAVAILABLE: 409,
};

interface ApiRoute {
  method: string;
  pattern: RegExp;
}

interface DeployContext {
  headers: Headers;
}

export function buildManagementApiHandler(
  config: AgentConfig,
  core: AgentCore,
): OpenAPIHandler<object> {
  const implementer = implement(contract);
  const router = implementer.router({
    health: implementer.health.handler(() => ({
      ok: true,
      name: AGENT_NAME,
      version: AGENT_VERSION,
    })),
    meta: implementer.meta.handler(() => ({
      name: AGENT_NAME,
      version: AGENT_VERSION,
      bunVersion: process.versions.bun,
      execPath: process.execPath,
      dataDir: config.dataDir,
      managementPort: config.managementPort,
      deployPort: config.publicPort,
    })),
    system: {
      health: implementer.system.health.handler(() => ({
        health: core.systemHealth.sample(),
      })),
    },
    apps: {
      list: implementer.apps.list.handler(() => ({ apps: core.apps.list() })),
      create: implementer.apps.create.handler(async ({ input }) => {
        const app = core.apps.create(requireInput(input));
        await core.cloudflare.trySync();
        await core.github.trySync();
        return { app };
      }),
      get: implementer.apps.get.handler(({ input }) => ({
        app: core.apps.get(input.appId),
      })),
      delete: implementer.apps.delete.handler(async ({ input }) => {
        const app = core.apps.get(input.appId);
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
      }),
      versions: implementer.apps.versions.handler(({ input }) => {
        const app = core.apps.get(input.appId);
        return { versions: core.releases.listWithLiveState(app.id) };
      }),
      promote: implementer.apps.promote.handler(({ input }) => {
        const app = core.apps.get(input.appId);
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
      }),
      env: {
        get: implementer.apps.env.get.handler(({ input }) => ({
          env: core.envs.getAll(input.appId),
        })),
        replace: implementer.apps.env.replace.handler(async ({ input }) => {
          const environment = parseEnvironment(input.env);
          const app = core.apps.get(input.appId);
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
        }),
      },
      deployments: {
        list: implementer.apps.deployments.list.handler(({ input }) => {
          core.apps.get(input.appId);
          const environment =
            input.environment === undefined
              ? undefined
              : parseEnvironment(input.environment);
          return {
            deployments: core.queue.listDeployments({
              appId: input.appId,
              environment,
            }),
          };
        }),
        create: implementer.apps.deployments.create.handler(({ input }) => {
          const environment = parseEnvironment(input.env);
          const app = core.apps.get(input.appId);
          const { ref, sha } = parseRefAndSha(asRecord(input));
          const deployment = core.queue.enqueue({
            appId: app.id,
            environment,
            ref,
            sha,
            trigger: "dashboard",
          });
          return { deployment };
        }),
      },
      deployTokens: {
        list: implementer.apps.deployTokens.list.handler(({ input }) => ({
          deployTokens: core.tokens.list(input.appId),
        })),
        create: implementer.apps.deployTokens.create.handler(({ input }) => {
          return core.tokens.create(input.appId, input);
        }),
      },
      domains: {
        list: implementer.apps.domains.list.handler(({ input }) => ({
          domains: core.cloudflare.listCustomDomains(input.appId),
        })),
        add: implementer.apps.domains.add.handler(async ({ input }) => ({
          domain: await core.cloudflare.addCustomDomain(input.appId, input),
        })),
      },
      snapshots: {
        list: implementer.apps.snapshots.list.handler(({ input }) => {
          const app = core.apps.get(input.appId);
          return { snapshots: core.snapshots.list(app.id) };
        }),
        create: implementer.apps.snapshots.create.handler(({ input }) => {
          const app = core.apps.get(input.appId);
          const environment =
            input.environment === undefined
              ? "production"
              : parseEnvironment(input.environment);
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
        }),
        drill: implementer.apps.snapshots.drill.handler(({ input }) => {
          const app = core.apps.get(input.appId);
          return { drill: core.snapshots.drill(app.id, input.snapshotId) };
        }),
        upload: implementer.apps.snapshots.upload.handler(async ({ input }) => {
          const app = core.apps.get(input.appId);
          return {
            upload: await core.snapshots.upload(app.id, input.snapshotId),
          };
        }),
        restore: implementer.apps.snapshots.restore.handler(
          async ({ input }) => {
            const app = core.apps.get(input.appId);
            const snapshot = core.snapshots.get(app.id, input.snapshotId);
            assertNoActiveDeploy(core, app.id, snapshot.environment);
            try {
              return await core.restoreSnapshot(app.id, input.snapshotId);
            } catch (error) {
              if (error instanceof HttpError) throw error;
              throw new HttpError(
                500,
                "SNAPSHOT_RESTORE_FAILED",
                errorMessage(error),
              );
            }
          },
        ),
      },
    },
    domains: {
      remove: implementer.domains.remove.handler(async ({ input }) => {
        await core.cloudflare.removeCustomDomain(input.domainId);
      }),
    },
    deployTokens: {
      revoke: implementer.deployTokens.revoke.handler(({ input }) => ({
        deployToken: core.tokens.revoke(input.tokenId),
      })),
    },
    deployments: {
      list: implementer.deployments.list.handler(() => ({
        deployments: core.queue.listDeployments(),
      })),
      get: implementer.deployments.get.handler(({ input }) => ({
        deployment: getDeploymentOrThrow(core, input.deploymentId),
      })),
      logs: implementer.deployments.logs.handler(({ input }) => ({
        lines: core.logs.list(
          getDeploymentOrThrow(core, input.deploymentId).id,
        ),
      })),
      streamLogs: implementer.deployments.streamLogs.handler(
        ({ input, signal, lastEventId }) => {
          const deployment = getDeploymentOrThrow(core, input.deploymentId);
          return streamDeploymentLogs(core, deployment.id, signal, lastEventId);
        },
      ),
    },
    cloudflare: {
      status: implementer.cloudflare.status.handler(() => ({
        cloudflare: core.cloudflare.status(),
      })),
      connect: implementer.cloudflare.connect.handler(async ({ input }) => {
        const cloudflare = await core.cloudflare.connect(requireInput(input));
        await core.github.trySync();
        return { cloudflare };
      }),
      sync: implementer.cloudflare.sync.handler(async () => {
        await core.cloudflare.trySync();
        await core.github.trySync();
        return { cloudflare: core.cloudflare.status() };
      }),
      disconnect: implementer.cloudflare.disconnect.handler(async () => ({
        cloudflare: await core.cloudflare.disconnect(),
      })),
    },
    agentBackups: {
      list: implementer.agentBackups.list.handler(() => ({
        backups: core.backups.list(),
      })),
      create: implementer.agentBackups.create.handler(() => ({
        backup: core.backups.create({ reason: "manual" }),
      })),
      remove: implementer.agentBackups.remove.handler(({ input }) => {
        core.backups.remove(input.backupId);
      }),
    },
    notifications: {
      status: implementer.notifications.status.handler(() => ({
        notifications: core.notifications.status(),
      })),
      configure: implementer.notifications.configure.handler(({ input }) => ({
        notifications: core.notifications.configure(input),
      })),
      test: implementer.notifications.test.handler(async () => {
        return core.notifications.test();
      }),
    },
    runtimes: {
      list: implementer.runtimes.list.handler(() => ({
        runtimes: core.runtimes.list(),
      })),
      install: implementer.runtimes.install.handler(async ({ input }) => ({
        runtime: await core.runtimes.install(input),
      })),
      rebuild: implementer.runtimes.rebuild.handler(({ input }) => ({
        deployments: core.rebuildOnRuntime(input.version),
      })),
      remove: implementer.runtimes.remove.handler(({ input }) => {
        core.runtimes.remove(input.version);
      }),
    },
    github: {
      status: implementer.github.status.handler(() => ({
        github: core.github.status(),
      })),
      connect: implementer.github.connect.handler(async ({ input }) => ({
        github: await core.github.connect(requireInput(input)),
      })),
      sync: implementer.github.sync.handler(async () => {
        await core.github.trySync();
        return { github: core.github.status() };
      }),
      disconnect: implementer.github.disconnect.handler(async () => ({
        github: await core.github.disconnect(),
      })),
    },
  });

  return new OpenAPIHandler(
    router,
    apiHandlerOptions<object>(buildApiRoutes(contract)),
  );
}

export function buildDeployApiHandler(
  core: AgentCore,
): OpenAPIHandler<DeployContext> {
  const implementer = implement(deployContract).$context<DeployContext>();
  const router = implementer.router({
    deploy: implementer.deploy.handler(async ({ input, context }) => {
      const token = core.tokens.verify(requireBearer(context.headers));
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
    }),
    getDeployment: implementer.getDeployment.handler(({ input, context }) => {
      const token = core.tokens.verify(requireBearer(context.headers));
      const deployment = core.queue.getDeployment(input.deploymentId);
      if (
        !deployment ||
        deployment.appId !== token.appId ||
        deployment.environment !== "staging"
      ) {
        throw notFound("Deployment not found", "DEPLOYMENT_NOT_FOUND");
      }
      return { deployment };
    }),
  });

  return new OpenAPIHandler(
    router,
    apiHandlerOptions<DeployContext>(buildApiRoutes(deployContract)),
  );
}

function apiHandlerOptions<T extends object>(
  routes: ApiRoute[],
): OpenAPIHandlerOptions<T> {
  return {
    errorStatuses: API_ERROR_STATUSES,
    errorResponseBodyEncoder: (error: { code: string; message: string }) => ({
      error: { code: error.code, message: error.message },
    }),
    interceptors: [mapApiErrors<T>()],
    routingInterceptors: [methodNotAllowed<T>(routes)],
  };
}

function mapApiErrors<T extends object>(): StandardHandlerInterceptor<T> {
  return async ({ next }) => {
    try {
      return await next();
    } catch (error) {
      throw mapApiError(error);
    }
  };
}

function methodNotAllowed<T extends object>(
  routes: ApiRoute[],
): StandardHandlerRoutingInterceptor<T> {
  return async ({ next, request }) => {
    const result = await next();
    if (result.matched) return result;
    const pathname = request.url.split(/[?#]/)[0] ?? "/";
    if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
      return result;
    }
    const relative = pathname.slice(API_PREFIX.length) || "/";
    const matches = routes.filter((route) => route.pattern.test(relative));
    if (
      matches.length === 0 ||
      matches.some((route) => route.method === request.method)
    ) {
      return result;
    }
    return {
      matched: true,
      response: {
        status: 405,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: `${request.method} is not allowed for ${pathname}`,
          },
        },
      },
    };
  };
}

function buildApiRoutes(
  router: Parameters<typeof walkProcedureContractsSync>[0],
): ApiRoute[] {
  const routes: ApiRoute[] = [];
  walkProcedureContractsSync(router, (procedure) => {
    const meta = getOpenAPIMeta(procedure);
    routes.push({
      method: meta?.method ?? "POST",
      pattern: pathPattern(meta?.path ?? "/"),
    });
  });
  return routes;
}

function pathPattern(path: string): RegExp {
  const source = path
    .split(/(\{\+[A-Za-z0-9_-]+\}|\{[A-Za-z0-9_-]+\})/g)
    .map((part) => {
      if (/^\{\+[A-Za-z0-9_-]+\}$/.test(part)) return ".+";
      if (/^\{[A-Za-z0-9_-]+\}$/.test(part)) return "[^/]+";
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`);
}

function mapApiError(error: unknown): unknown {
  if (error instanceof HttpError) {
    return new ORPCError(error.code, { message: error.message });
  }
  if (error instanceof ORPCError) {
    if (error.code === "BAD_REQUEST") {
      const cause = error.cause;
      if (cause instanceof SyntaxError) {
        return new ORPCError("INVALID_JSON", {
          message: "Request body must be valid JSON",
        });
      }
      if (isValidationError(cause) && cause.invalidData === undefined) {
        return new ORPCError("EMPTY_BODY", {
          message: "Request body is required",
        });
      }
    }
    return error;
  }
  console.error("[agent] unhandled request error", error);
  return new ORPCError("INTERNAL_ERROR", { message: "Internal server error" });
}

async function* streamDeploymentLogs(
  core: AgentCore,
  deploymentId: string,
  signal: AbortSignal | undefined,
  lastEventId: string | undefined,
): AsyncGenerator<{ line: string }> {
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
      yield withEventMeta({ line: entry.line }, { id: String(entry.id) });
    }

    for (;;) {
      let emitted = false;
      while (pending.length > 0) {
        const entry = pending.shift()!;
        if (entry.id <= cursor) continue;
        cursor = entry.id;
        emitted = true;
        yield withEventMeta({ line: entry.line }, { id: String(entry.id) });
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

function isValidationError(value: unknown): value is { invalidData: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { name?: unknown }).name === "ValidationError" &&
    "invalidData" in value
  );
}
