import type { Database } from "bun:sqlite";
import {
  hooksHostnameFor,
  isCommitSha,
  type AppWithEnvironments,
  type Deployment,
  type EnvironmentName,
  type SnapshotRestoreResult,
} from "@bunstation/shared";
import { rmSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppService } from "./services/apps.ts";
import {
  BackupsService,
  type BackupsServiceOptions,
} from "./services/backups.ts";
import {
  CloudflareService,
  type CloudflareServiceOptions,
} from "./integrations/cloudflare.ts";
import type { AgentConfig } from "./lib/config.ts";
import { DeployQueue, type DeployRunner } from "./services/deploy-queue.ts";
import { DeployTokenService } from "./services/deploy-tokens.ts";
import { EnvVarsService } from "./services/env-vars.ts";
import {
  EnvTemplateService,
  type EnvTemplateServiceOptions,
} from "./services/env-templates.ts";
import { HttpError } from "./lib/errors.ts";
import {
  GitHubService,
  type GitHubServiceOptions,
} from "./integrations/github.ts";
import {
  NotificationsService,
  type NotificationsServiceOptions,
} from "./services/notifications.ts";
import { errorResponse, jsonResponse } from "./lib/http.ts";
import { LogService } from "./services/logs.ts";
import { ReleaseService } from "./services/releases.ts";
import {
  RuntimeLogService,
  type RuntimeLogServiceOptions,
} from "./services/runtime-logs.ts";
import {
  rebuildAppsOnRuntime,
  RuntimesService,
  type RuntimesServiceOptions,
} from "./services/runtimes.ts";
import { buildDeployApi, buildManagementApi } from "./api.ts";
import { SecretBox } from "./lib/secrets.ts";
import { SnapshotsService } from "./services/snapshots.ts";
import {
  StorageService,
  type StorageServiceOptions,
} from "./services/storage.ts";
import {
  SystemHealthService,
  type SystemHealthServiceOptions,
} from "./services/system-health.ts";
import {
  UpdatesService,
  type UpdatesServiceOptions,
} from "./services/updates.ts";
import { appPaths } from "./lib/paths.ts";
import { asRecord, getString, isRecord } from "./lib/validation.ts";
import uiIndex from "../../ui/src/index.html";

export interface AgentCore {
  apps: AppService;
  releases: ReleaseService;
  tokens: DeployTokenService;
  logs: LogService;
  runtimeLogs: RuntimeLogService;
  envs: EnvVarsService;
  envTemplates: EnvTemplateService;
  snapshots: SnapshotsService;
  cloudflare: CloudflareService;
  github: GitHubService;
  notifications: NotificationsService;
  runtimes: RuntimesService;
  backups: BackupsService;
  systemHealth: SystemHealthService;
  updates: UpdatesService;
  queue: DeployQueue;
  rebuildOnRuntime: (version: string) => Deployment[];
  cleanupApp: ((app: AppWithEnvironments) => Promise<void>) | null;
  applyEnvChange: (
    appId: string,
    environment: EnvironmentName,
  ) => Promise<boolean>;
  restoreSnapshot: (
    appId: string,
    snapshotId: string,
  ) => Promise<SnapshotRestoreResult>;
  removeAppFiles: (app: AppWithEnvironments) => Promise<void>;
  afterAppDeleted: (app: AppWithEnvironments) => Promise<void>;
  restoreFrontDoors: () => void;
}

interface CoreServices {
  apps: AppService;
  releases: ReleaseService;
  tokens: DeployTokenService;
  logs: LogService;
  runtimeLogs: RuntimeLogService;
  envs: EnvVarsService;
  envTemplates: EnvTemplateService;
  snapshots: SnapshotsService;
  runtimes: RuntimesService;
  github: GitHubService;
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
    github?: GitHubServiceOptions;
    envTemplates?: EnvTemplateServiceOptions;
    notifications?: NotificationsServiceOptions;
    cleanupApp?: (app: AppWithEnvironments) => Promise<void>;
    dataDir?: string;
    snapshotRetention?: number;
    backupRetention?: number;
    backups?: BackupsServiceOptions;
    runtimes?: RuntimesServiceOptions;
    storage?: StorageServiceOptions;
    systemHealth?: SystemHealthServiceOptions;
    runtimeLogs?: RuntimeLogServiceOptions;
    updates?: UpdatesServiceOptions;
  } = {},
): AgentCore {
  const apps = new AppService(db);
  const releases = new ReleaseService(db);
  const tokens = new DeployTokenService(db, apps);
  const logs = new LogService(db);
  const runtimeLogs = new RuntimeLogService(options.runtimeLogs);
  const secrets = options.secrets ?? SecretBox.ephemeral();
  const envs = new EnvVarsService(db, apps, secrets);
  const storage = new StorageService(options.storage);
  const snapshots = new SnapshotsService(db, apps, options.dataDir ?? ".data", {
    retention: options.snapshotRetention,
    storage,
  });
  const runtimes = new RuntimesService(db, apps, releases, options.runtimes);
  const notifications = new NotificationsService(db, {
    ...options.notifications,
    appName:
      options.notifications?.appName ??
      ((appId) => apps.findById(appId)?.name ?? null),
  });
  const backups = new BackupsService(db, apps, options.dataDir ?? ".data", {
    retention: options.backupRetention ?? options.backups?.retention,
    log: options.backups?.log,
  });
  const systemHealth = new SystemHealthService(
    apps,
    options.dataDir ?? ".data",
    options.systemHealth,
  );
  const cloudflare = new CloudflareService(
    db,
    secrets,
    apps,
    options.cloudflare,
  );
  const github = new GitHubService(db, apps, secrets, {
    ...options.github,
    webhookUrl:
      options.github?.webhookUrl ??
      (() => {
        const status = cloudflare.status();
        if (!status.connected || status.zoneName === null) return null;
        return `https://${hooksHostnameFor(status.zoneName)}/github`;
      }),
  });
  const envTemplates = new EnvTemplateService(db, apps, {
    ...options.envTemplates,
    token: options.envTemplates?.token ?? (() => github.accessToken()),
  });
  const updates = new UpdatesService({
    ...options.updates,
    dataDir: options.updates?.dataDir ?? options.dataDir ?? ".data",
    token: options.updates?.token ?? (() => github.accessToken()),
  });
  const runner = createRunner({
    apps,
    releases,
    tokens,
    logs,
    runtimeLogs,
    envs,
    envTemplates,
    snapshots,
    runtimes,
    github,
  });
  runner.restoreFrontDoors?.();
  const queue = new DeployQueue(db, runner, {
    onLog: (deploymentId, line) => {
      try {
        logs.append(deploymentId, line);
      } catch (error) {
        console.error("[agent] failed to store deploy log", error);
      }
      options.onLog?.(deploymentId, line);
    },
    onFailed: (deployment) => {
      void notifications.notifyDeployFailed(deployment);
    },
  });
  return {
    apps,
    releases,
    tokens,
    logs,
    runtimeLogs,
    envs,
    envTemplates,
    snapshots,
    cloudflare,
    github,
    notifications,
    runtimes,
    backups,
    systemHealth,
    updates,
    queue,
    rebuildOnRuntime: (version) =>
      rebuildAppsOnRuntime(runtimes, apps, releases, queue, version),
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
    removeAppFiles: async (app) => {
      rmSync(appPaths(options.dataDir ?? ".data", app.name).appDir, {
        recursive: true,
        force: true,
      });
    },
    afterAppDeleted: async (app) => {
      if (runner.afterAppDeleted) await runner.afterAppDeleted(app);
    },
    restoreFrontDoors: () => {
      runner.restoreFrontDoors?.();
    },
  };
}

export function createServers(
  config: AgentConfig,
  core: AgentCore,
): AgentServers {
  const managementApi = buildManagementApi(config, core);
  const deployApi = buildDeployApi(core);
  const handleWebhook = buildWebhookHandler(core, config);
  const development =
    config.uiDev === true ? { hmr: true, console: true } : false;

  const management = Bun.serve({
    hostname: config.hostname,
    port: config.managementPort,
    development,
    maxRequestBodySize: 1024 * 1024,
    routes: {
      "/api/*": async (request, server) => {
        if (new URL(request.url).pathname.endsWith("/logs/stream")) {
          server.timeout(request, 0);
        }
        return managementApi.handle(request);
      },
      "/*": uiIndex,
    },
    fetch: () => notFoundResponse(),
  });

  const deploy = Bun.serve({
    hostname: config.hostname,
    port: config.publicPort,
    development: false,
    maxRequestBodySize: 1024 * 1024,
    fetch: async (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        return deployApi.handle(request);
      }
      return handleWebhook(request);
    },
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

function notFoundResponse(): Response {
  return jsonResponse(
    { error: { code: "NOT_FOUND", message: "Not found" } },
    404,
  );
}

function buildWebhookHandler(
  core: AgentCore,
  config: AgentConfig,
): (request: Request) => Promise<Response> {
  return async (request) => {
    let url: URL;
    let segments: string[];
    try {
      url = new URL(request.url);
      segments = url.pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .map(decodeURIComponent);
    } catch {
      return jsonResponse(
        { error: { code: "INVALID_PATH", message: "Invalid request path" } },
        400,
      );
    }

    if (segments.length !== 1 || segments[0] !== "github") {
      return notFoundResponse();
    }
    if (request.method !== "POST") {
      return jsonResponse(
        {
          error: {
            code: "METHOD_NOT_ALLOWED",
            message: `${request.method} is not allowed for ${url.pathname}`,
          },
        },
        405,
      );
    }

    try {
      return await handleGitHubWebhook(request, core, config);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

async function handleGitHubWebhook(
  request: Request,
  core: AgentCore,
  config: AgentConfig,
): Promise<Response> {
  const secrets = [
    core.github.webhookSecret(),
    config.webhookSecret ?? null,
  ].filter((secret): secret is string => secret !== null && secret !== "");
  if (secrets.length === 0) {
    throw new HttpError(
      503,
      "WEBHOOK_NOT_CONFIGURED",
      "Connect GitHub in the dashboard or set BUNSTATION_WEBHOOK_SECRET on the agent to accept GitHub webhooks.",
    );
  }

  const body = await request.text();
  const signature = request.headers.get("x-hub-signature-256");
  if (
    signature === null ||
    !secrets.some((secret) => verifyGitHubSignature(secret, body, signature))
  ) {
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

  if (record.deleted === true || !isCommitSha(after) || /^0+$/.test(after)) {
    return jsonResponse({ ok: true, queued: [], ignored: true }, 202);
  }

  const repoUrl = `https://github.com/${fullName}`;
  const queued: Array<{ app: string; deploymentId: string }> = [];
  for (const app of core.apps.list()) {
    if (app.repoUrl !== repoUrl) continue;
    if (app.deployMode !== "push") continue;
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
