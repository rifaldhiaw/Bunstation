import {
  asyncIteratorObject,
  oc,
  type as orpcType,
  type RouterContractClient,
} from "@orpc/contract";
import { openapi } from "@orpc/openapi";
import type {
  AgentBackupInfo,
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  CreateAppInput,
  CustomDomainInfo,
  CreateDeployTokenInput,
  Deployment,
  DeployTokenMeta,
  EnvironmentName,
  EnvVar,
  GitHubStatus,
  NotificationStatus,
  RuntimeInfo,
  SnapshotInfo,
  SnapshotDrillResult,
  SnapshotRestoreResult,
  SnapshotUploadResult,
  SystemHealthStatus,
  VersionInfo,
} from "@bunstation/shared";

export type {
  CreateAppInput,
  CreateDeployTokenInput,
} from "@bunstation/shared";

interface HealthOutput {
  ok: boolean;
  name: string;
  version: string;
}

interface MetaOutput {
  name: string;
  version: string;
  bunVersion: string;
  execPath: string;
  dataDir: string;
  managementPort: number;
  deployPort: number;
}

interface SystemHealthOutput {
  health: SystemHealthStatus;
}

interface AppInput {
  appId: string;
}

interface SnapshotCreateInput {
  appId: string;
  environment?: EnvironmentName;
}

interface AddCustomDomainInput {
  appId: string;
  environment: EnvironmentName;
  hostname: string;
}

interface CustomDomainOutput {
  domain: CustomDomainInfo;
}

interface CustomDomainsOutput {
  domains: CustomDomainInfo[];
}

interface CustomDomainIdInput {
  domainId: string;
}

interface AppOutput {
  app: AppWithEnvironments;
}

interface AgentBackupOutput {
  backup: AgentBackupInfo;
}

interface AgentBackupsOutput {
  backups: AgentBackupInfo[];
}

interface AgentBackupInput {
  backupId: string;
}

interface SnapshotDrillOutput {
  drill: SnapshotDrillResult;
}

interface SnapshotUploadOutput {
  upload: SnapshotUploadResult;
}

interface NotificationOutput {
  notifications: NotificationStatus;
}

interface UpdateNotificationsInput {
  webhookUrl: string | null;
}

interface NotificationTestOutput {
  ok: boolean;
}

interface RuntimeOutput {
  runtime: RuntimeInfo;
}

interface RuntimesOutput {
  runtimes: RuntimeInfo[];
}

interface InstallRuntimeInput {
  version: string;
}

interface RuntimeVersionInput {
  version: string;
}

interface RebuildRuntimeOutput {
  deployments: Deployment[];
}

interface AppsOutput {
  apps: AppWithEnvironments[];
}

interface VersionsOutput {
  versions: VersionInfo[];
}

interface PromoteInput {
  appId: string;
  releaseId?: string | null;
}

interface ReplaceEnvInput {
  appId: string;
  env: EnvironmentName;
  vars: EnvVar[];
}

interface EnvOutput {
  env: AppEnv;
}

interface EnvSavedOutput {
  vars: EnvVar[];
  applied: boolean;
}

interface ListAppDeploymentsInput {
  appId: string;
  environment?: EnvironmentName;
}

interface CreateDeploymentInput {
  appId: string;
  env: EnvironmentName;
  ref: string;
  sha: string;
}

interface DeploymentOutput {
  deployment: Deployment;
}

interface DeploymentsOutput {
  deployments: Deployment[];
}

interface LogsOutput {
  lines: string[];
}

interface LogStreamEvent {
  line: string;
}

interface DeploymentInput {
  deploymentId: string;
}

interface CreateDeployTokenRequest extends CreateDeployTokenInput {
  appId: string;
}

interface TokenCreatedOutput {
  token: string;
  deployToken: DeployTokenMeta;
}

interface TokensOutput {
  deployTokens: DeployTokenMeta[];
}

interface TokenInput {
  tokenId: string;
}

interface TokenOutput {
  deployToken: DeployTokenMeta;
}

interface SnapshotInput {
  appId: string;
  snapshotId: string;
}

interface SnapshotsOutput {
  snapshots: SnapshotInfo[];
}

interface SnapshotOutput {
  snapshot: SnapshotInfo;
}

interface CloudflareOutput {
  cloudflare: CloudflareStatus;
}

interface ConnectCloudflareInput {
  mode?: "api" | "token";
  apiToken?: string;
  zoneName?: string;
  tunnelToken?: string;
}

interface GitHubOutput {
  github: GitHubStatus;
}

interface ConnectGitHubInput {
  token: string;
}

interface DeployApiInput {
  app: string;
  ref: string;
  sha: string;
  environment?: unknown;
}

export const contract = {
  health: oc
    .meta(openapi({ method: "GET", path: "/health" }))
    .output(orpcType<HealthOutput>()),
  meta: oc
    .meta(openapi({ method: "GET", path: "/meta" }))
    .output(orpcType<MetaOutput>()),
  system: {
    health: oc
      .meta(openapi({ method: "GET", path: "/system/health" }))
      .output(orpcType<SystemHealthOutput>()),
  },
  apps: {
    list: oc
      .meta(openapi({ method: "GET", path: "/apps" }))
      .output(orpcType<AppsOutput>()),
    create: oc
      .meta(openapi({ method: "POST", path: "/apps", successStatus: 201 }))
      .input(orpcType<CreateAppInput>())
      .output(orpcType<AppOutput>()),
    get: oc
      .meta(openapi({ method: "GET", path: "/apps/{appId}" }))
      .input(orpcType<AppInput>())
      .output(orpcType<AppOutput>()),
    delete: oc
      .meta(
        openapi({
          method: "DELETE",
          path: "/apps/{appId}",
          successStatus: 204,
        }),
      )
      .input(orpcType<AppInput>())
      .output(orpcType<void>()),
    versions: oc
      .meta(openapi({ method: "GET", path: "/apps/{appId}/versions" }))
      .input(orpcType<AppInput>())
      .output(orpcType<VersionsOutput>()),
    promote: oc
      .meta(
        openapi({
          method: "POST",
          path: "/apps/{appId}/promote",
          successStatus: 202,
        }),
      )
      .input(orpcType<PromoteInput>())
      .output(orpcType<DeploymentOutput>()),
    env: {
      get: oc
        .meta(openapi({ method: "GET", path: "/apps/{appId}/env" }))
        .input(orpcType<AppInput>())
        .output(orpcType<EnvOutput>()),
      replace: oc
        .meta(
          openapi({
            method: "PUT",
            path: "/apps/{appId}/environments/{env}/env",
          }),
        )
        .input(orpcType<ReplaceEnvInput>())
        .output(orpcType<EnvSavedOutput>()),
    },
    deployments: {
      list: oc
        .meta(openapi({ method: "GET", path: "/apps/{appId}/deployments" }))
        .input(orpcType<ListAppDeploymentsInput>())
        .output(orpcType<DeploymentsOutput>()),
      create: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/environments/{env}/deployments",
            successStatus: 202,
          }),
        )
        .input(orpcType<CreateDeploymentInput>())
        .output(orpcType<DeploymentOutput>()),
    },
    deployTokens: {
      list: oc
        .meta(openapi({ method: "GET", path: "/apps/{appId}/deploy-tokens" }))
        .input(orpcType<AppInput>())
        .output(orpcType<TokensOutput>()),
      create: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/deploy-tokens",
            successStatus: 201,
          }),
        )
        .input(orpcType<CreateDeployTokenRequest>())
        .output(orpcType<TokenCreatedOutput>()),
    },
    domains: {
      list: oc
        .meta(openapi({ method: "GET", path: "/apps/{appId}/domains" }))
        .input(orpcType<AppInput>())
        .output(orpcType<CustomDomainsOutput>()),
      add: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/domains",
            successStatus: 201,
          }),
        )
        .input(orpcType<AddCustomDomainInput>())
        .output(orpcType<CustomDomainOutput>()),
    },
    snapshots: {
      list: oc
        .meta(openapi({ method: "GET", path: "/apps/{appId}/snapshots" }))
        .input(orpcType<AppInput>())
        .output(orpcType<SnapshotsOutput>()),
      create: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/snapshots",
            successStatus: 201,
          }),
        )
        .input(orpcType<SnapshotCreateInput>())
        .output(orpcType<SnapshotOutput>()),
      restore: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/snapshots/{snapshotId}/restore",
          }),
        )
        .input(orpcType<SnapshotInput>())
        .output(orpcType<SnapshotRestoreResult>()),
      drill: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/snapshots/{snapshotId}/drill",
          }),
        )
        .input(orpcType<SnapshotInput>())
        .output(orpcType<SnapshotDrillOutput>()),
      upload: oc
        .meta(
          openapi({
            method: "POST",
            path: "/apps/{appId}/snapshots/{snapshotId}/upload",
            successStatus: 202,
          }),
        )
        .input(orpcType<SnapshotInput>())
        .output(orpcType<SnapshotUploadOutput>()),
    },
  },
  domains: {
    remove: oc
      .meta(
        openapi({
          method: "DELETE",
          path: "/domains/{domainId}",
          successStatus: 204,
        }),
      )
      .input(orpcType<CustomDomainIdInput>())
      .output(orpcType<void>()),
  },
  deployTokens: {
    revoke: oc
      .meta(openapi({ method: "DELETE", path: "/deploy-tokens/{tokenId}" }))
      .input(orpcType<TokenInput>())
      .output(orpcType<TokenOutput>()),
  },
  deployments: {
    list: oc
      .meta(openapi({ method: "GET", path: "/deployments" }))
      .output(orpcType<DeploymentsOutput>()),
    get: oc
      .meta(openapi({ method: "GET", path: "/deployments/{deploymentId}" }))
      .input(orpcType<DeploymentInput>())
      .output(orpcType<DeploymentOutput>()),
    logs: oc
      .meta(
        openapi({ method: "GET", path: "/deployments/{deploymentId}/logs" }),
      )
      .input(orpcType<DeploymentInput>())
      .output(orpcType<LogsOutput>()),
    streamLogs: oc
      .meta(
        openapi({
          method: "GET",
          path: "/deployments/{deploymentId}/logs/stream",
          responseBodyHint: "event-stream",
        }),
      )
      .input(orpcType<DeploymentInput>())
      .output(asyncIteratorObject(orpcType<LogStreamEvent>())),
  },
  cloudflare: {
    status: oc
      .meta(openapi({ method: "GET", path: "/cloudflare" }))
      .output(orpcType<CloudflareOutput>()),
    connect: oc
      .meta(openapi({ method: "POST", path: "/cloudflare/connect" }))
      .input(orpcType<ConnectCloudflareInput>())
      .output(orpcType<CloudflareOutput>()),
    sync: oc
      .meta(openapi({ method: "POST", path: "/cloudflare/sync" }))
      .output(orpcType<CloudflareOutput>()),
    disconnect: oc
      .meta(openapi({ method: "DELETE", path: "/cloudflare" }))
      .output(orpcType<CloudflareOutput>()),
  },
  github: {
    status: oc
      .meta(openapi({ method: "GET", path: "/github" }))
      .output(orpcType<GitHubOutput>()),
    connect: oc
      .meta(openapi({ method: "POST", path: "/github/connect" }))
      .input(orpcType<ConnectGitHubInput>())
      .output(orpcType<GitHubOutput>()),
    sync: oc
      .meta(openapi({ method: "POST", path: "/github/sync" }))
      .output(orpcType<GitHubOutput>()),
    disconnect: oc
      .meta(openapi({ method: "DELETE", path: "/github" }))
      .output(orpcType<GitHubOutput>()),
  },
  agentBackups: {
    list: oc
      .meta(openapi({ method: "GET", path: "/agent-backups" }))
      .output(orpcType<AgentBackupsOutput>()),
    create: oc
      .meta(
        openapi({
          method: "POST",
          path: "/agent-backups",
          successStatus: 201,
        }),
      )
      .output(orpcType<AgentBackupOutput>()),
    remove: oc
      .meta(
        openapi({
          method: "DELETE",
          path: "/agent-backups/{backupId}",
          successStatus: 204,
        }),
      )
      .input(orpcType<AgentBackupInput>())
      .output(orpcType<void>()),
  },
  notifications: {
    status: oc
      .meta(openapi({ method: "GET", path: "/notifications" }))
      .output(orpcType<NotificationOutput>()),
    configure: oc
      .meta(openapi({ method: "PUT", path: "/notifications" }))
      .input(orpcType<UpdateNotificationsInput>())
      .output(orpcType<NotificationOutput>()),
    test: oc
      .meta(openapi({ method: "POST", path: "/notifications/test" }))
      .output(orpcType<NotificationTestOutput>()),
  },
  runtimes: {
    list: oc
      .meta(openapi({ method: "GET", path: "/runtimes" }))
      .output(orpcType<RuntimesOutput>()),
    install: oc
      .meta(
        openapi({
          method: "POST",
          path: "/runtimes",
          successStatus: 201,
        }),
      )
      .input(orpcType<InstallRuntimeInput>())
      .output(orpcType<RuntimeOutput>()),
    rebuild: oc
      .meta(
        openapi({
          method: "POST",
          path: "/runtimes/{version}/rebuild",
          successStatus: 202,
        }),
      )
      .input(orpcType<RuntimeVersionInput>())
      .output(orpcType<RebuildRuntimeOutput>()),
    remove: oc
      .meta(
        openapi({
          method: "DELETE",
          path: "/runtimes/{version}",
          successStatus: 204,
        }),
      )
      .input(orpcType<RuntimeVersionInput>())
      .output(orpcType<void>()),
  },
};

export const deployContract = {
  deploy: oc
    .meta(openapi({ method: "POST", path: "/deploy", successStatus: 202 }))
    .input(orpcType<DeployApiInput>())
    .output(orpcType<DeploymentOutput>()),
  getDeployment: oc
    .meta(openapi({ method: "GET", path: "/deployments/{deploymentId}" }))
    .input(orpcType<DeploymentInput>())
    .output(orpcType<DeploymentOutput>()),
};

export type ApiContractClient = RouterContractClient<typeof contract>;
export type DeployContractClient = RouterContractClient<typeof deployContract>;

export function parseApiErrorBody(
  body: unknown,
): { code: string; message: string } | null {
  if (typeof body !== "object" || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code !== "string" || typeof record.message !== "string") {
    return null;
  }
  return { code: record.code, message: record.message };
}
