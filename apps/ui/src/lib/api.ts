import type {
  ApiContractClient,
  CreateAppInput,
  CreateDeployTokenInput,
} from "@bunstation/api";
import { contract, parseApiErrorBody } from "@bunstation/api";
import type { EnvironmentName, EnvVar } from "@bunstation/shared";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";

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

const client: JsonifiedClient<ApiContractClient> = createORPCClient(
  new OpenAPILink(contract, {
    url: "/api/v1",
    fetch: async (url, init) => {
      try {
        return await fetch(url, init);
      } catch {
        throw new ApiError(
          "Can't reach the Bunstation agent. Check that it is running and that this page is open through the management port.",
          0,
          "NETWORK_ERROR",
        );
      }
    },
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
      throw new ApiError(error.message, errorStatus(error), error.code);
    }
    throw error;
  }
}

function errorStatus(error: ORPCError<string, unknown>): number {
  const cause = error.cause as { response?: { status?: unknown } } | undefined;
  const status = cause?.response?.status;
  return typeof status === "number" ? status : 0;
}

export const api = {
  meta: () => call(() => client.meta()),

  apps: () => call(() => client.apps.list()),

  createApp: (input: CreateAppInput) => call(() => client.apps.create(input)),

  deleteApp: (appId: string) => call(() => client.apps.delete({ appId })),

  deployments: (appId: string, environment?: EnvironmentName) =>
    call(() =>
      environment === undefined
        ? client.apps.deployments.list({ appId })
        : client.apps.deployments.list({ appId, environment }),
    ),

  deployment: (deploymentId: string) =>
    call(() => client.deployments.get({ deploymentId })),

  deploy: (
    appId: string,
    environment: EnvironmentName,
    ref: string,
    sha: string,
  ) =>
    call(() =>
      client.apps.deployments.create({
        appId,
        env: environment,
        ref,
        sha,
      }),
    ),

  logs: (deploymentId: string) =>
    call(() => client.deployments.logs({ deploymentId })),

  logsStream: (deploymentId: string, options: { signal?: AbortSignal } = {}) =>
    call(() =>
      client.deployments.streamLogs(
        { deploymentId },
        { signal: options.signal },
      ),
    ),

  versions: (appId: string) => call(() => client.apps.versions({ appId })),

  promote: (appId: string, releaseId: string) =>
    call(() => client.apps.promote({ appId, releaseId })),

  activity: () => call(() => client.deployments.list()),

  cloudflare: () => call(() => client.cloudflare.status()),

  systemHealth: () => call(() => client.system.health()),

  github: () => call(() => client.github.status()),

  connectGitHub: (token: string) =>
    call(() => client.github.connect({ token })),

  syncGitHub: () => call(() => client.github.sync()),

  disconnectGitHub: () => call(() => client.github.disconnect()),

  env: (appId: string) => call(() => client.apps.env.get({ appId })),

  saveEnv: (appId: string, environment: EnvironmentName, vars: EnvVar[]) =>
    call(() => client.apps.env.replace({ appId, env: environment, vars })),

  snapshots: (appId: string) =>
    call(() => client.apps.snapshots.list({ appId })),

  createSnapshot: (appId: string, environment: EnvironmentName) =>
    call(() => client.apps.snapshots.create({ appId, environment })),

  restoreSnapshot: (appId: string, snapshotId: string) =>
    call(() => client.apps.snapshots.restore({ appId, snapshotId })),

  drillSnapshot: (appId: string, snapshotId: string) =>
    call(() => client.apps.snapshots.drill({ appId, snapshotId })),

  uploadSnapshot: (appId: string, snapshotId: string) =>
    call(() => client.apps.snapshots.upload({ appId, snapshotId })),

  connectCloudflare: (apiToken: string, zoneName: string) =>
    call(() => client.cloudflare.connect({ mode: "api", apiToken, zoneName })),

  connectCloudflareToken: (tunnelToken: string) =>
    call(() => client.cloudflare.connect({ mode: "token", tunnelToken })),

  syncCloudflare: () => call(() => client.cloudflare.sync()),

  disconnectCloudflare: () => call(() => client.cloudflare.disconnect()),

  customDomains: (appId: string) =>
    call(() => client.apps.domains.list({ appId })),

  addCustomDomain: (
    appId: string,
    environment: EnvironmentName,
    hostname: string,
  ) => call(() => client.apps.domains.add({ appId, environment, hostname })),

  removeCustomDomain: (domainId: string) =>
    call(() => client.domains.remove({ domainId })),

  notifications: () => call(() => client.notifications.status()),

  configureNotifications: (webhookUrl: string | null) =>
    call(() => client.notifications.configure({ webhookUrl })),

  testNotification: () => call(() => client.notifications.test()),

  runtimes: () => call(() => client.runtimes.list()),

  installRuntime: (version: string) =>
    call(() => client.runtimes.install({ version })),

  rebuildOnRuntime: (version: string) =>
    call(() => client.runtimes.rebuild({ version })),

  removeRuntime: (version: string) =>
    call(() => client.runtimes.remove({ version })),

  tokens: (appId: string) =>
    call(() => client.apps.deployTokens.list({ appId })),

  createToken: (appId: string, input: CreateDeployTokenInput) =>
    call(() => client.apps.deployTokens.create({ appId, ...input })),

  revokeToken: (tokenId: string) =>
    call(() => client.deployTokens.revoke({ tokenId })),
};
