import type {
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  CreateAppInput,
  CreateDeployTokenInput,
  CustomDomainInfo,
  Deployment,
  DeployTokenMeta,
  EnvironmentName,
  EnvVar,
  GitHubStatus,
  NotificationStatus,
  RuntimeInfo,
  SnapshotDrillResult,
  SnapshotInfo,
  SnapshotRestoreResult,
  SnapshotUploadResult,
  SystemHealthStatus,
  VersionInfo,
} from "@bunstation/shared";

export type { CreateAppInput, CreateDeployTokenInput };

export interface Meta {
  name: string;
  version: string;
  bunVersion: string;
  execPath: string;
  dataDir: string;
  managementPort: number;
  deployPort: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const NETWORK_ERROR_MESSAGE =
  "Can't reach the Bunstation agent. Check that it is running and that this page is open through the management port.";

function seg(value: string): string {
  return encodeURIComponent(value);
}

function parseErrorBody(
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

function errorFromText(status: number, text: string): ApiError {
  let body: unknown = null;
  if (text !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  const parsed = parseErrorBody(body);
  return new ApiError(
    parsed?.message ?? `Request failed with status ${status}.`,
    status,
    parsed?.code ?? "ERROR",
  );
}

async function request<T>(
  method: string,
  path: string,
  options: { body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers:
        options.body === undefined
          ? undefined
          : { "content-type": "application/json" },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch {
    throw new ApiError(NETWORK_ERROR_MESSAGE, 0, "NETWORK_ERROR");
  }
  const text = await response.text();
  if (!response.ok) throw errorFromText(response.status, text);
  if (text === "") return null as T;
  return JSON.parse(text) as T;
}

async function openLogStream(
  deploymentId: string,
  signal?: AbortSignal,
): Promise<AsyncGenerator<{ line: string }, void, void>> {
  let response: Response;
  try {
    response = await fetch(
      `/api/v1/deployments/${seg(deploymentId)}/logs/stream`,
      { headers: { accept: "text/event-stream" }, signal },
    );
  } catch {
    throw new ApiError(NETWORK_ERROR_MESSAGE, 0, "NETWORK_ERROR");
  }
  if (!response.ok) {
    throw errorFromText(response.status, await response.text());
  }

  return (async function* () {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "") continue;
            try {
              const event = JSON.parse(data) as { line?: unknown };
              if (typeof event.line === "string") yield { line: event.line };
            } catch {
              // ignore a malformed event
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  })();
}

export const api = {
  meta: () => request<Meta>("GET", "/meta"),

  apps: () => request<{ apps: AppWithEnvironments[] }>("GET", "/apps"),

  createApp: (input: CreateAppInput) =>
    request<{ app: AppWithEnvironments }>("POST", "/apps", { body: input }),

  deleteApp: (appId: string) => request<null>("DELETE", `/apps/${seg(appId)}`),

  deployments: (appId: string, environment?: EnvironmentName) =>
    request<{ deployments: Deployment[] }>(
      "GET",
      `/apps/${seg(appId)}/deployments${
        environment === undefined ? "" : `?environment=${seg(environment)}`
      }`,
    ),

  deployment: (deploymentId: string) =>
    request<{ deployment: Deployment }>(
      "GET",
      `/deployments/${seg(deploymentId)}`,
    ),

  deploy: (
    appId: string,
    environment: EnvironmentName,
    ref: string,
    sha: string,
  ) =>
    request<{ deployment: Deployment }>(
      "POST",
      `/apps/${seg(appId)}/environments/${seg(environment)}/deployments`,
      { body: { ref, sha } },
    ),

  logs: (deploymentId: string) =>
    request<{ lines: string[] }>(
      "GET",
      `/deployments/${seg(deploymentId)}/logs`,
    ),

  logsStream: (deploymentId: string, options: { signal?: AbortSignal } = {}) =>
    openLogStream(deploymentId, options.signal),

  versions: (appId: string) =>
    request<{ versions: VersionInfo[] }>("GET", `/apps/${seg(appId)}/versions`),

  promote: (appId: string, releaseId: string) =>
    request<{ deployment: Deployment }>("POST", `/apps/${seg(appId)}/promote`, {
      body: { releaseId },
    }),

  activity: () => request<{ deployments: Deployment[] }>("GET", "/deployments"),

  cloudflare: () =>
    request<{ cloudflare: CloudflareStatus }>("GET", "/cloudflare"),

  systemHealth: () =>
    request<{ health: SystemHealthStatus }>("GET", "/system/health"),

  github: () => request<{ github: GitHubStatus }>("GET", "/github"),

  connectGitHub: (token: string) =>
    request<{ github: GitHubStatus }>("POST", "/github/connect", {
      body: { token },
    }),

  syncGitHub: () => request<{ github: GitHubStatus }>("POST", "/github/sync"),

  disconnectGitHub: () =>
    request<{ github: GitHubStatus }>("DELETE", "/github"),

  env: (appId: string) =>
    request<{ env: AppEnv }>("GET", `/apps/${seg(appId)}/env`),

  saveEnv: (appId: string, environment: EnvironmentName, vars: EnvVar[]) =>
    request<{ vars: EnvVar[]; applied: boolean }>(
      "PUT",
      `/apps/${seg(appId)}/environments/${seg(environment)}/env`,
      { body: { vars } },
    ),

  snapshots: (appId: string) =>
    request<{ snapshots: SnapshotInfo[] }>(
      "GET",
      `/apps/${seg(appId)}/snapshots`,
    ),

  createSnapshot: (appId: string, environment: EnvironmentName) =>
    request<{ snapshot: SnapshotInfo }>(
      "POST",
      `/apps/${seg(appId)}/snapshots`,
      { body: { environment } },
    ),

  restoreSnapshot: (appId: string, snapshotId: string) =>
    request<SnapshotRestoreResult>(
      "POST",
      `/apps/${seg(appId)}/snapshots/${seg(snapshotId)}/restore`,
    ),

  drillSnapshot: (appId: string, snapshotId: string) =>
    request<{ drill: SnapshotDrillResult }>(
      "POST",
      `/apps/${seg(appId)}/snapshots/${seg(snapshotId)}/drill`,
    ),

  uploadSnapshot: (appId: string, snapshotId: string) =>
    request<{ upload: SnapshotUploadResult }>(
      "POST",
      `/apps/${seg(appId)}/snapshots/${seg(snapshotId)}/upload`,
    ),

  connectCloudflare: (apiToken: string, zoneName: string) =>
    request<{ cloudflare: CloudflareStatus }>("POST", "/cloudflare/connect", {
      body: { mode: "api", apiToken, zoneName },
    }),

  connectCloudflareToken: (tunnelToken: string) =>
    request<{ cloudflare: CloudflareStatus }>("POST", "/cloudflare/connect", {
      body: { mode: "token", tunnelToken },
    }),

  syncCloudflare: () =>
    request<{ cloudflare: CloudflareStatus }>("POST", "/cloudflare/sync"),

  disconnectCloudflare: () =>
    request<{ cloudflare: CloudflareStatus }>("DELETE", "/cloudflare"),

  customDomains: (appId: string) =>
    request<{ domains: CustomDomainInfo[] }>(
      "GET",
      `/apps/${seg(appId)}/domains`,
    ),

  addCustomDomain: (
    appId: string,
    environment: EnvironmentName,
    hostname: string,
  ) =>
    request<{ domain: CustomDomainInfo }>(
      "POST",
      `/apps/${seg(appId)}/domains`,
      { body: { environment, hostname } },
    ),

  removeCustomDomain: (domainId: string) =>
    request<null>("DELETE", `/domains/${seg(domainId)}`),

  notifications: () =>
    request<{ notifications: NotificationStatus }>("GET", "/notifications"),

  configureNotifications: (webhookUrl: string | null) =>
    request<{ notifications: NotificationStatus }>("PUT", "/notifications", {
      body: { webhookUrl },
    }),

  testNotification: () =>
    request<{ ok: boolean }>("POST", "/notifications/test"),

  runtimes: () => request<{ runtimes: RuntimeInfo[] }>("GET", "/runtimes"),

  installRuntime: (version: string) =>
    request<{ runtime: RuntimeInfo }>("POST", "/runtimes", {
      body: { version },
    }),

  rebuildOnRuntime: (version: string) =>
    request<{ deployments: Deployment[] }>(
      "POST",
      `/runtimes/${seg(version)}/rebuild`,
    ),

  removeRuntime: (version: string) =>
    request<null>("DELETE", `/runtimes/${seg(version)}`),

  tokens: (appId: string) =>
    request<{ deployTokens: DeployTokenMeta[] }>(
      "GET",
      `/apps/${seg(appId)}/deploy-tokens`,
    ),

  createToken: (appId: string, input: CreateDeployTokenInput) =>
    request<{ token: string; deployToken: DeployTokenMeta }>(
      "POST",
      `/apps/${seg(appId)}/deploy-tokens`,
      { body: input },
    ),

  revokeToken: (tokenId: string) =>
    request<{ deployToken: DeployTokenMeta }>(
      "DELETE",
      `/deploy-tokens/${seg(tokenId)}`,
    ),
};
