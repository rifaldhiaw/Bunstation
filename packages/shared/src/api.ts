import type {
  AgentBackupInfo,
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  CreateAppInput,
  CreateDeployTokenInput,
  CustomDomainInfo,
  Deployment,
  DeployTokenMeta,
  Environment,
  EnvironmentName,
  EnvTemplate,
  EnvTemplateScanResult,
  EnvVar,
  GitHubStatus,
  NotificationStatus,
  RepoInspectResult,
  RuntimeInfo,
  SnapshotDrillResult,
  SnapshotInfo,
  SnapshotRestoreResult,
  SnapshotUploadResult,
  SystemHealthStatus,
  UpdateAppInput,
  UpdateStatus,
  UpgradeStart,
  VersionInfo,
} from "./types.ts";

export const API_PREFIX = "/api/v1";

export interface ApiRouteSpec {
  params?: object;
  query?: object;
  body?: unknown;
  response: unknown;
  status?: 201 | 202 | 204;
}

export type RoutePath<Key extends string> =
  Key extends `${string} ${infer Path}` ? Path : never;

export type PathParams<Path extends string> =
  Path extends `${infer Head}/${infer Tail}`
    ? Head extends `:${infer Name}`
      ? Name | PathParams<Tail>
      : PathParams<Tail>
    : Path extends `:${infer Name}`
      ? Name
      : never;

export type ParamsOf<Path extends string> = {
  [Name in PathParams<Path>]: string;
};

export interface ManagementRoutes {
  "GET /health": {
    response: { ok: boolean; name: string; version: string };
  };
  "GET /meta": {
    response: {
      name: string;
      version: string;
      bunVersion: string;
      execPath: string;
      dataDir: string;
      managementPort: number;
      deployPort: number;
      upgradeSupported: boolean;
    };
  };
  "GET /system/update": {
    response: { update: UpdateStatus };
  };
  "POST /system/update/check": {
    response: { update: UpdateStatus };
  };
  "POST /system/upgrade": {
    body: { release?: string | null };
    response: { upgrade: UpgradeStart };
    status: 202;
  };
  "GET /system/health": {
    response: { health: SystemHealthStatus };
  };
  "GET /apps": {
    response: { apps: AppWithEnvironments[] };
  };
  "POST /apps": {
    body: CreateAppInput;
    response: { app: AppWithEnvironments };
    status: 201;
  };
  "GET /apps/:appId": {
    params: { appId: string };
    response: { app: AppWithEnvironments };
  };
  "PUT /apps/:appId": {
    params: { appId: string };
    body: UpdateAppInput;
    response: { app: AppWithEnvironments };
  };
  "DELETE /apps/:appId": {
    params: { appId: string };
    response: void;
    status: 204;
  };
  "GET /apps/:appId/versions": {
    params: { appId: string };
    response: { versions: VersionInfo[] };
  };
  "POST /apps/:appId/promote": {
    params: { appId: string };
    body: { releaseId?: string };
    response: { deployment: Deployment };
    status: 202;
  };
  "GET /apps/:appId/env": {
    params: { appId: string };
    response: { env: AppEnv };
  };
  "GET /apps/:appId/env-template": {
    params: { appId: string };
    response: { template: EnvTemplate | null };
  };
  "POST /apps/env-template/scan": {
    body: { repoUrl: string; rootDirectory?: string | null };
    response: EnvTemplateScanResult;
  };
  "POST /apps/inspect-repo": {
    body: { repoUrl: string; rootDirectory?: string | null };
    response: RepoInspectResult;
  };
  "PUT /apps/:appId/environments/:env/env": {
    params: { appId: string; env: EnvironmentName };
    body: { vars: EnvVar[] };
    response: { vars: EnvVar[]; applied: boolean };
  };
  "PUT /apps/:appId/environments/:env/subdomain": {
    params: { appId: string; env: EnvironmentName };
    body: { subdomain: string | null };
    response: { environment: Environment };
  };
  "GET /apps/:appId/deployments": {
    params: { appId: string };
    query: { environment?: EnvironmentName };
    response: { deployments: Deployment[] };
  };
  "POST /apps/:appId/environments/:env/deployments": {
    params: { appId: string; env: EnvironmentName };
    body: { ref: string; sha: string };
    response: { deployment: Deployment };
    status: 202;
  };
  "GET /apps/:appId/environments/:env/logs": {
    params: { appId: string; env: EnvironmentName };
    response: { lines: string[] };
  };
  "GET /apps/:appId/environments/:env/logs/stream": {
    params: { appId: string; env: EnvironmentName };
    response: void;
  };
  "GET /apps/:appId/deploy-tokens": {
    params: { appId: string };
    response: { deployTokens: DeployTokenMeta[] };
  };
  "POST /apps/:appId/deploy-tokens": {
    params: { appId: string };
    body: CreateDeployTokenInput;
    response: { token: string; deployToken: DeployTokenMeta };
    status: 201;
  };
  "GET /apps/:appId/domains": {
    params: { appId: string };
    response: { domains: CustomDomainInfo[] };
  };
  "POST /apps/:appId/domains": {
    params: { appId: string };
    body: { environment: EnvironmentName; hostname: string };
    response: { domain: CustomDomainInfo };
    status: 201;
  };
  "GET /apps/:appId/snapshots": {
    params: { appId: string };
    response: { snapshots: SnapshotInfo[] };
  };
  "POST /apps/:appId/snapshots": {
    params: { appId: string };
    body: { environment?: EnvironmentName };
    response: { snapshot: SnapshotInfo };
    status: 201;
  };
  "POST /apps/:appId/snapshots/:snapshotId/restore": {
    params: { appId: string; snapshotId: string };
    response: SnapshotRestoreResult;
  };
  "POST /apps/:appId/snapshots/:snapshotId/drill": {
    params: { appId: string; snapshotId: string };
    response: { drill: SnapshotDrillResult };
  };
  "POST /apps/:appId/snapshots/:snapshotId/upload": {
    params: { appId: string; snapshotId: string };
    response: { upload: SnapshotUploadResult };
    status: 202;
  };
  "DELETE /domains/:domainId": {
    params: { domainId: string };
    response: void;
    status: 204;
  };
  "DELETE /deploy-tokens/:tokenId": {
    params: { tokenId: string };
    response: { deployToken: DeployTokenMeta };
  };
  "GET /deployments": {
    response: { deployments: Deployment[] };
  };
  "GET /deployments/:deploymentId": {
    params: { deploymentId: string };
    response: { deployment: Deployment };
  };
  "GET /deployments/:deploymentId/logs": {
    params: { deploymentId: string };
    response: { lines: string[] };
  };
  "GET /deployments/:deploymentId/logs/stream": {
    params: { deploymentId: string };
    response: void;
  };
  "GET /cloudflare": {
    response: { cloudflare: CloudflareStatus };
  };
  "POST /cloudflare/connect": {
    body: {
      mode?: "api" | "token";
      apiToken?: string;
      zoneName?: string;
      tunnelToken?: string;
    };
    response: { cloudflare: CloudflareStatus };
  };
  "POST /cloudflare/sync": {
    response: { cloudflare: CloudflareStatus };
  };
  "PUT /cloudflare/dashboard-access": {
    body: { enabled: boolean };
    response: { cloudflare: CloudflareStatus };
  };
  "PUT /cloudflare/dashboard-access/subdomain": {
    body: { subdomain: string | null };
    response: { cloudflare: CloudflareStatus };
  };
  "DELETE /cloudflare": {
    response: { cloudflare: CloudflareStatus };
  };
  "GET /github": {
    response: { github: GitHubStatus };
  };
  "POST /github/connect": {
    body: { token: string };
    response: { github: GitHubStatus };
  };
  "POST /github/sync": {
    response: { github: GitHubStatus };
  };
  "DELETE /github": {
    response: { github: GitHubStatus };
  };
  "GET /agent-backups": {
    response: { backups: AgentBackupInfo[] };
  };
  "POST /agent-backups": {
    response: { backup: AgentBackupInfo };
    status: 201;
  };
  "DELETE /agent-backups/:backupId": {
    params: { backupId: string };
    response: void;
    status: 204;
  };
  "GET /notifications": {
    response: { notifications: NotificationStatus };
  };
  "PUT /notifications": {
    body: { webhookUrl: string | null };
    response: { notifications: NotificationStatus };
  };
  "POST /notifications/test": {
    response: { ok: boolean };
  };
  "GET /runtimes": {
    response: { runtimes: RuntimeInfo[] };
  };
  "POST /runtimes": {
    body: { version: string };
    response: { runtime: RuntimeInfo };
    status: 201;
  };
  "POST /runtimes/:version/rebuild": {
    params: { version: string };
    response: { deployments: Deployment[] };
    status: 202;
  };
  "DELETE /runtimes/:version": {
    params: { version: string };
    response: void;
    status: 204;
  };
}

export interface DeployRoutes {
  "POST /deploy": {
    body: { app: string; ref: string; sha: string; environment?: unknown };
    response: { deployment: Deployment };
    status: 202;
  };
  "GET /deployments/:deploymentId": {
    params: { deploymentId: string };
    response: { deployment: Deployment };
  };
}

export type ApiRoutes = ManagementRoutes & DeployRoutes;
