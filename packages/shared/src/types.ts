export type EnvironmentName = "staging" | "production";

export const ENVIRONMENT_NAMES: readonly EnvironmentName[] = [
  "staging",
  "production",
];

export function isEnvironmentName(value: unknown): value is EnvironmentName {
  return value === "staging" || value === "production";
}

export type ArtifactMode = "source" | "bundle" | "aot";

export const ARTIFACT_MODES: readonly ArtifactMode[] = [
  "source",
  "bundle",
  "aot",
];

export function isArtifactMode(value: unknown): value is ArtifactMode {
  return value === "source" || value === "bundle" || value === "aot";
}

export type DeployMode = "push" | "ci";

export const DEPLOY_MODES: readonly DeployMode[] = ["push", "ci"];

export function isDeployMode(value: unknown): value is DeployMode {
  return value === "push" || value === "ci";
}

export interface App {
  id: string;
  name: string;
  repoUrl: string;
  rootDirectory: string | null;
  entry: string | null;
  outputDirectory: string | null;
  healthPath: string;
  stagingBranch: string;
  artifactMode: ArtifactMode;
  deployMode: DeployMode;
  startScript: boolean;
  createdAt: string;
}

export type ColorSlot = "blue" | "green";

export interface Environment {
  id: string;
  appId: string;
  name: EnvironmentName;
  port: number;
  subdomain: string | null;
  releaseId: string | null;
  activeColor: ColorSlot;
  blueReleaseId: string | null;
  greenReleaseId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppWithEnvironments extends App {
  environments: Environment[];
}

export type ReleaseKind = "static" | "source" | "bundle" | "aot";

export interface Release {
  id: string;
  appId: string;
  gitSha: string;
  gitRef: string;
  bunVersion: string;
  artifactPath: string;
  artifactKind: ReleaseKind;
  startScript: boolean;
  artifactBytes: number;
  createdAt: string;
}

export interface VersionInfo extends Release {
  stagingLive: boolean;
  productionLive: boolean;
  stagingCurrent: boolean;
  productionCurrent: boolean;
}

export type SnapshotReason =
  "manual" | "pre-production" | "pre-staging" | "pre-restore" | "scheduled";

export interface SnapshotFile {
  path: string;
  bytes: number;
}

export interface SnapshotDrillFile {
  path: string;
  bytes: number;
  tables: number;
}

export interface SnapshotDrillResult {
  snapshot: SnapshotInfo;
  files: SnapshotDrillFile[];
}

export interface SnapshotUploadResult {
  snapshotId: string;
  bucket: string;
  keys: string[];
}

export interface SnapshotInfo {
  id: string;
  appId: string;
  environment: EnvironmentName;
  reason: SnapshotReason;
  releaseId: string | null;
  files: SnapshotFile[];
  totalBytes: number;
  createdAt: string;
}

export interface SnapshotRestoreResult {
  snapshot: SnapshotInfo;
  preRestoreSnapshot: SnapshotInfo | null;
  restarted: EnvironmentName[];
}

export type DeploymentStatus =
  "queued" | "building" | "activating" | "live" | "failed" | "superseded";

export type DeploymentTrigger =
  | "webhook"
  | "api"
  | "dashboard"
  | "manual"
  | "promote"
  | "rollback"
  | "rebuild";

export const TERMINAL_DEPLOYMENT_STATUSES: readonly DeploymentStatus[] = [
  "live",
  "failed",
  "superseded",
];

export function isTerminalDeploymentStatus(status: DeploymentStatus): boolean {
  return TERMINAL_DEPLOYMENT_STATUSES.includes(status);
}

export interface Deployment {
  id: string;
  appId: string;
  environment: EnvironmentName;
  ref: string;
  sha: string;
  trigger: DeploymentTrigger;
  status: DeploymentStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  releaseId: string | null;
}

export interface DeployTokenMeta {
  id: string;
  appId: string;
  label: string;
  refPrefix: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface CloudflareHostname {
  appId: string;
  appName: string;
  environment: EnvironmentName;
  hostname: string;
  url: string;
  target: string;
}

export interface EnvVar {
  key: string;
  value: string;
}

export interface AppEnv {
  staging: EnvVar[];
  production: EnvVar[];
}

export interface EnvTemplateKey {
  key: string;
  defaultValue: string | null;
  /** Came from a commented line such as `# DATABASE_PATH=...`. */
  optional: boolean;
}

export interface EnvTemplate {
  file: string;
  keys: EnvTemplateKey[];
  detectedAt: string;
  gitSha: string | null;
}

export interface EnvTemplateScanResult {
  template: EnvTemplate | null;
  reason: string | null;
}

export interface RepoInspectSignals {
  hasPackageJson: boolean;
  vite: boolean;
  nitro: boolean;
  reactRouter: boolean;
  startScript: boolean;
  entry: string | null;
}

export interface RepoInspectResult {
  repo: {
    owner: string;
    repo: string;
    url: string;
    defaultBranch: string;
  } | null;
  template: EnvTemplate | null;
  templateReason: string | null;
  signals: RepoInspectSignals | null;
  reason: string | null;
}

export interface CloudflareDashboardAccess {
  enabled: boolean;
  /** Saved hostname label; null means the default `bunstation`. */
  subdomain: string | null;
  hostname: string | null;
  url: string | null;
}

export interface CloudflareStatus {
  connected: boolean;
  mode: "api" | "token" | null;
  zoneName: string | null;
  zoneId: string | null;
  accountId: string | null;
  tunnelId: string | null;
  tunnelName: string | null;
  cloudflaredRunning: boolean;
  cloudflaredError: string | null;
  hostnames: CloudflareHostname[];
  dashboardAccess: CloudflareDashboardAccess;
  lastSyncAt: string | null;
  lastSyncError: string | null;
}

export type AgentBackupReason = "manual" | "pre-restore" | "scheduled";

export interface AgentBackupEnvFile {
  app: string;
  file: string;
  bytes: number;
}

export interface AgentBackupInfo {
  id: string;
  reason: AgentBackupReason;
  createdAt: string;
  dbBytes: number;
  envFiles: AgentBackupEnvFile[];
  totalBytes: number;
}

export type NotificationProvider = "json" | "slack" | "discord";

export interface NotificationStatus {
  webhookUrl: string | null;
  provider: NotificationProvider | null;
}

export interface RuntimeInfo {
  version: string;
  path: string;
  base: boolean;
  default: boolean;
  releaseCount: number;
  inUse: boolean;
}

export interface CustomDomainInfo {
  id: string;
  appId: string;
  appName: string;
  environment: EnvironmentName;
  hostname: string;
  url: string;
  zoneName: string;
}

export interface GitHubWebhookInfo {
  appId: string;
  appName: string;
  repo: string;
  hookId: number;
  url: string;
}

export interface GitHubStatus {
  connected: boolean;
  login: string | null;
  webhookUrl: string | null;
  webhooks: GitHubWebhookInfo[];
  lastSyncAt: string | null;
  lastSyncError: string | null;
}

export interface SystemCpuHealth {
  cores: number;
  usagePercent: number;
  load1: number;
  load5: number;
  load15: number;
}

export interface SystemMemoryHealth {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
}

export interface SystemDiskHealth {
  path: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
}

export interface AppUsageInfo {
  appId: string;
  appName: string;
  bytes: number;
  memoryBytes: number;
}

export interface SystemHealthSample {
  at: string;
  uptimeSeconds: number;
  cpu: SystemCpuHealth;
  memory: SystemMemoryHealth;
  disk: SystemDiskHealth;
  apps: AppUsageInfo[];
}

export interface SystemHealthPoint {
  at: string;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
}

export interface SystemHealthStatus {
  sample: SystemHealthSample;
  history: SystemHealthPoint[];
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface CreateAppInput {
  name: string;
  repoUrl: string;
  rootDirectory?: string | null;
  entry?: string | null;
  outputDirectory?: string | null;
  healthPath?: string;
  stagingBranch?: string;
  artifactMode?: ArtifactMode;
  deployMode?: DeployMode;
  startScript?: boolean;
  env?: {
    staging?: EnvVar[];
    production?: EnvVar[];
  };
}

export interface UpdateAppInput {
  rootDirectory?: string | null;
  entry?: string | null;
  outputDirectory?: string | null;
  healthPath?: string;
  stagingBranch?: string;
  artifactMode?: ArtifactMode;
  deployMode?: DeployMode;
  startScript?: boolean;
}

export interface CreateDeployTokenInput {
  label?: string;
  refPrefix?: string | null;
}

export interface UpdateStatus {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  error: string | null;
  upgrading: boolean;
  upgradeRelease: string | null;
}

export interface UpgradeStart {
  from: string;
  release: string | null;
}
