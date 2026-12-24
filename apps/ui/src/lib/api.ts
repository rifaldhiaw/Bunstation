import {
  API_PREFIX,
  type ApiRoutes,
  type CreateAppInput,
  type CreateDeployTokenInput,
  type EnvironmentName,
  type EnvVar,
  type ParamsOf,
  type PathParams,
  type RoutePath,
  type UpdateAppInput,
} from "@bunstation/shared";

export type { CreateAppInput, CreateDeployTokenInput, UpdateAppInput };

type RouteKey = keyof ApiRoutes & string;

type ResponseOf<E> = E extends { response: infer R } ? R : never;

type RouteParams<K extends RouteKey> = ApiRoutes[K] extends {
  params: infer P;
}
  ? P
  : ParamsOf<RoutePath<K>>;

type HasPathParams<K extends RouteKey> = [PathParams<RoutePath<K>>] extends [
  never,
]
  ? false
  : true;

type ClientOptions<K extends RouteKey> = (HasPathParams<K> extends true
  ? { params: RouteParams<K> }
  : { params?: undefined }) &
  (ApiRoutes[K] extends { query: infer Q }
    ? { query?: Q }
    : { query?: undefined }) &
  (ApiRoutes[K] extends { body: infer B } ? { body: B } : { body?: undefined });

export type Meta = ResponseOf<ApiRoutes["GET /meta"]>;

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

const LOG_STREAM_KEY =
  "GET /deployments/:deploymentId/logs/stream" satisfies RouteKey;
const APP_LOGS_STREAM_KEY =
  "GET /apps/:appId/environments/:env/logs/stream" satisfies RouteKey;

function pathFor<K extends RouteKey>(key: K, params?: RouteParams<K>): string {
  const path = key.slice(key.indexOf(" ") + 1);
  const values = params as Record<string, string> | undefined;
  const filled = path
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) return segment;
      const name = segment.slice(1);
      const value = values?.[name];
      if (value === undefined) {
        throw new Error(`Missing path parameter: ${name}`);
      }
      return encodeURIComponent(value);
    })
    .join("/");
  return `${API_PREFIX}${filled}`;
}

function queryString(query: unknown): string {
  if (typeof query !== "object" || query === null) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  return search === "" ? "" : `?${search}`;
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

async function request<K extends RouteKey>(
  key: K,
  options: ClientOptions<K>,
): Promise<ResponseOf<ApiRoutes[K]>> {
  const opts = options as {
    params?: RouteParams<K>;
    query?: unknown;
    body?: unknown;
  };
  let response: Response;
  try {
    response = await fetch(
      `${pathFor(key, opts.params)}${queryString(opts.query)}`,
      {
        method: key.slice(0, key.indexOf(" ")),
        headers:
          opts.body === undefined
            ? undefined
            : { "content-type": "application/json" },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      },
    );
  } catch {
    throw new ApiError(NETWORK_ERROR_MESSAGE, 0, "NETWORK_ERROR");
  }
  const text = await response.text();
  if (!response.ok) throw errorFromText(response.status, text);
  if (text === "") return undefined as ResponseOf<ApiRoutes[K]>;
  return JSON.parse(text) as ResponseOf<ApiRoutes[K]>;
}

async function openEventStream(
  path: string,
  signal?: AbortSignal,
): Promise<AsyncGenerator<{ line: string }, void, void>> {
  let response: Response;
  try {
    response = await fetch(path, {
      headers: { accept: "text/event-stream" },
      signal,
    });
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
  health: () => request("GET /health", {}),

  meta: () => request("GET /meta", {}),

  updateStatus: () => request("GET /system/update", {}),

  checkUpdate: () => request("POST /system/update/check", {}),

  upgrade: (release: string | null = null) =>
    request("POST /system/upgrade", { body: { release } }),

  apps: () => request("GET /apps", {}),

  createApp: (input: CreateAppInput) => request("POST /apps", { body: input }),

  updateApp: (appId: string, input: UpdateAppInput) =>
    request("PUT /apps/:appId", { params: { appId }, body: input }),

  deleteApp: (appId: string) =>
    request("DELETE /apps/:appId", { params: { appId } }),

  deployments: (appId: string, environment?: EnvironmentName) =>
    request("GET /apps/:appId/deployments", {
      params: { appId },
      query: environment === undefined ? undefined : { environment },
    }),

  deployment: (deploymentId: string) =>
    request("GET /deployments/:deploymentId", { params: { deploymentId } }),

  deploy: (
    appId: string,
    environment: EnvironmentName,
    ref: string,
    sha: string,
  ) =>
    request("POST /apps/:appId/environments/:env/deployments", {
      params: { appId, env: environment },
      body: { ref, sha },
    }),

  logs: (deploymentId: string) =>
    request("GET /deployments/:deploymentId/logs", {
      params: { deploymentId },
    }),

  logsStream: (deploymentId: string, options: { signal?: AbortSignal } = {}) =>
    openEventStream(pathFor(LOG_STREAM_KEY, { deploymentId }), options.signal),

  appLogs: (appId: string, environment: EnvironmentName) =>
    request("GET /apps/:appId/environments/:env/logs", {
      params: { appId, env: environment },
    }),

  appLogsStream: (
    appId: string,
    environment: EnvironmentName,
    options: { signal?: AbortSignal } = {},
  ) =>
    openEventStream(
      pathFor(APP_LOGS_STREAM_KEY, { appId, env: environment }),
      options.signal,
    ),

  versions: (appId: string) =>
    request("GET /apps/:appId/versions", { params: { appId } }),

  promote: (appId: string, releaseId: string) =>
    request("POST /apps/:appId/promote", {
      params: { appId },
      body: { releaseId },
    }),

  activity: () => request("GET /deployments", {}),

  cloudflare: () => request("GET /cloudflare", {}),

  systemHealth: () => request("GET /system/health", {}),

  github: () => request("GET /github", {}),

  connectGitHub: (token: string) =>
    request("POST /github/connect", { body: { token } }),

  syncGitHub: () => request("POST /github/sync", {}),

  disconnectGitHub: () => request("DELETE /github", {}),

  env: (appId: string) =>
    request("GET /apps/:appId/env", { params: { appId } }),

  envTemplate: (appId: string) =>
    request("GET /apps/:appId/env-template", { params: { appId } }),

  scanEnvTemplate: (repoUrl: string, rootDirectory: string | null = null) =>
    request("POST /apps/env-template/scan", {
      body: { repoUrl, rootDirectory },
    }),

  inspectRepo: (repoUrl: string, rootDirectory: string | null = null) =>
    request("POST /apps/inspect-repo", {
      body: { repoUrl, rootDirectory },
    }),

  saveEnv: (appId: string, environment: EnvironmentName, vars: EnvVar[]) =>
    request("PUT /apps/:appId/environments/:env/env", {
      params: { appId, env: environment },
      body: { vars },
    }),

  setSubdomain: (
    appId: string,
    environment: EnvironmentName,
    subdomain: string | null,
  ) =>
    request("PUT /apps/:appId/environments/:env/subdomain", {
      params: { appId, env: environment },
      body: { subdomain },
    }),

  snapshots: (appId: string) =>
    request("GET /apps/:appId/snapshots", { params: { appId } }),

  createSnapshot: (appId: string, environment: EnvironmentName) =>
    request("POST /apps/:appId/snapshots", {
      params: { appId },
      body: { environment },
    }),

  restoreSnapshot: (appId: string, snapshotId: string) =>
    request("POST /apps/:appId/snapshots/:snapshotId/restore", {
      params: { appId, snapshotId },
    }),

  drillSnapshot: (appId: string, snapshotId: string) =>
    request("POST /apps/:appId/snapshots/:snapshotId/drill", {
      params: { appId, snapshotId },
    }),

  uploadSnapshot: (appId: string, snapshotId: string) =>
    request("POST /apps/:appId/snapshots/:snapshotId/upload", {
      params: { appId, snapshotId },
    }),

  connectCloudflare: (apiToken: string, zoneName: string) =>
    request("POST /cloudflare/connect", {
      body: { mode: "api", apiToken, zoneName },
    }),

  connectCloudflareToken: (tunnelToken: string) =>
    request("POST /cloudflare/connect", {
      body: { mode: "token", tunnelToken },
    }),

  syncCloudflare: () => request("POST /cloudflare/sync", {}),

  setCloudflareDashboardAccess: (enabled: boolean) =>
    request("PUT /cloudflare/dashboard-access", { body: { enabled } }),

  setCloudflareDashboardSubdomain: (subdomain: string | null) =>
    request("PUT /cloudflare/dashboard-access/subdomain", {
      body: { subdomain },
    }),

  disconnectCloudflare: () => request("DELETE /cloudflare", {}),

  customDomains: (appId: string) =>
    request("GET /apps/:appId/domains", { params: { appId } }),

  addCustomDomain: (
    appId: string,
    environment: EnvironmentName,
    hostname: string,
  ) =>
    request("POST /apps/:appId/domains", {
      params: { appId },
      body: { environment, hostname },
    }),

  removeCustomDomain: (domainId: string) =>
    request("DELETE /domains/:domainId", { params: { domainId } }),

  notifications: () => request("GET /notifications", {}),

  configureNotifications: (webhookUrl: string | null) =>
    request("PUT /notifications", { body: { webhookUrl } }),

  testNotification: () => request("POST /notifications/test", {}),

  runtimes: () => request("GET /runtimes", {}),

  installRuntime: (version: string) =>
    request("POST /runtimes", { body: { version } }),

  rebuildOnRuntime: (version: string) =>
    request("POST /runtimes/:version/rebuild", { params: { version } }),

  removeRuntime: (version: string) =>
    request("DELETE /runtimes/:version", { params: { version } }),

  tokens: (appId: string) =>
    request("GET /apps/:appId/deploy-tokens", { params: { appId } }),

  createToken: (appId: string, input: CreateDeployTokenInput) =>
    request("POST /apps/:appId/deploy-tokens", {
      params: { appId },
      body: input,
    }),

  revokeToken: (tokenId: string) =>
    request("DELETE /deploy-tokens/:tokenId", { params: { tokenId } }),
};
