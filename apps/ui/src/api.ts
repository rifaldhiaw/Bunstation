import type { ApiContractClient, CreateAppInput } from "@bunstation/api";
import { contract, parseApiErrorBody } from "@bunstation/api";
import type {
  AppEnv,
  AppWithEnvironments,
  CloudflareStatus,
  Deployment,
  DeployTokenMeta,
  EnvironmentName,
  EnvVar,
  SnapshotInfo,
  SnapshotRestoreResult,
  VersionInfo,
} from "@bunstation/shared";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";

export interface Meta {
  name: string;
  version: string;
  bunVersion: string;
  execPath: string;
  dataDir: string;
  managementPort: number;
  deployPort: number;
}

export interface AppsResponse {
  apps: AppWithEnvironments[];
}

export interface AppResponse {
  app: AppWithEnvironments;
}

export interface DeploymentsResponse {
  deployments: Deployment[];
}

export interface DeploymentResponse {
  deployment: Deployment;
}

export interface LogsResponse {
  lines: string[];
}

export interface VersionsResponse {
  versions: VersionInfo[];
}

export interface CloudflareResponse {
  cloudflare: CloudflareStatus;
}

export interface EnvResponse {
  env: AppEnv;
}

export interface EnvSavedResponse {
  vars: EnvVar[];
  applied: boolean;
}

export interface SnapshotsResponse {
  snapshots: SnapshotInfo[];
}

export interface SnapshotResponse {
  snapshot: SnapshotInfo;
}

export interface TokenCreatedResponse {
  token: string;
  deployToken: DeployTokenMeta;
}

export interface TokensResponse {
  deployTokens: DeployTokenMeta[];
}

interface ErrorShape {
  error?: { code?: string; message?: string };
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

const client: JsonifiedClient<ApiContractClient> = createORPCClient(
  new OpenAPILink(contract, {
    url: "/api/v1",
    errorResponseBodyDecoder: (body, _response, defaultError) => {
      const parsed = parseApiErrorBody(body);
      if (parsed !== null) {
        return new ORPCError(parsed.code, { message: parsed.message });
      }
      return defaultError();
    },
  }),
);

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ORPCError) {
      throw new ApiError(error.message, 0, error.code);
    }
    throw error;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers });
  } catch {
    throw new ApiError(
      "Can't reach the Bunstation agent. Check that it is running and that this page is open through the management port.",
      0,
      "NETWORK_ERROR",
    );
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(
        "The agent returned a response that isn't JSON.",
        response.status,
        "INVALID_RESPONSE",
      );
    }
  }

  if (!response.ok) {
    const shape = parsed as ErrorShape | null;
    throw new ApiError(
      shape?.error?.message ?? `Request failed with status ${response.status}.`,
      response.status,
      shape?.error?.code ?? "REQUEST_FAILED",
    );
  }

  return parsed as T;
}

export const api = {
  meta: () => request<Meta>("/api/v1/meta"),

  apps: () => call(() => client.apps.list()),

  createApp: (input: CreateAppInput) => call(() => client.apps.create(input)),

  deleteApp: (appId: string) =>
    request<void>(`/api/v1/apps/${encodeURIComponent(appId)}`, {
      method: "DELETE",
    }),

  deployments: (appId: string, environment?: EnvironmentName) =>
    request<DeploymentsResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deployments${
        environment ? `?environment=${environment}` : ""
      }`,
    ),

  deployment: (deploymentId: string) =>
    request<DeploymentResponse>(
      `/api/v1/deployments/${encodeURIComponent(deploymentId)}`,
    ),

  deploy: (
    appId: string,
    environment: EnvironmentName,
    ref: string,
    sha: string,
  ) =>
    request<DeploymentResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/environments/${environment}/deployments`,
      {
        method: "POST",
        body: JSON.stringify({ ref, sha }),
      },
    ),

  logs: (deploymentId: string) =>
    request<LogsResponse>(
      `/api/v1/deployments/${encodeURIComponent(deploymentId)}/logs`,
    ),

  versions: (appId: string) =>
    request<VersionsResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/versions`,
    ),

  promote: (appId: string, releaseId: string) =>
    request<DeploymentResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ releaseId }),
      },
    ),

  activity: () => request<DeploymentsResponse>("/api/v1/deployments"),

  cloudflare: () => request<CloudflareResponse>("/api/v1/cloudflare"),

  env: (appId: string) =>
    request<EnvResponse>(`/api/v1/apps/${encodeURIComponent(appId)}/env`),

  saveEnv: (appId: string, environment: EnvironmentName, vars: EnvVar[]) =>
    request<EnvSavedResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/environments/${environment}/env`,
      {
        method: "PUT",
        body: JSON.stringify({ vars }),
      },
    ),

  snapshots: (appId: string) =>
    request<SnapshotsResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/snapshots`,
    ),

  createSnapshot: (appId: string) =>
    request<SnapshotResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/snapshots`,
      { method: "POST" },
    ),

  restoreSnapshot: (appId: string, snapshotId: string) =>
    request<SnapshotRestoreResult>(
      `/api/v1/apps/${encodeURIComponent(appId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      { method: "POST" },
    ),

  connectCloudflare: (apiToken: string, zoneName: string) =>
    request<CloudflareResponse>("/api/v1/cloudflare/connect", {
      method: "POST",
      body: JSON.stringify({ apiToken, zoneName }),
    }),

  syncCloudflare: () =>
    request<CloudflareResponse>("/api/v1/cloudflare/sync", {
      method: "POST",
    }),

  disconnectCloudflare: () =>
    request<CloudflareResponse>("/api/v1/cloudflare", {
      method: "DELETE",
    }),

  tokens: (appId: string) =>
    request<TokensResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deploy-tokens`,
    ),

  createToken: (appId: string, input: Record<string, unknown>) =>
    request<TokenCreatedResponse>(
      `/api/v1/apps/${encodeURIComponent(appId)}/deploy-tokens`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    ),

  revokeToken: (tokenId: string) =>
    request<{ deployToken: DeployTokenMeta }>(
      `/api/v1/deploy-tokens/${encodeURIComponent(tokenId)}`,
      { method: "DELETE" },
    ),
};
