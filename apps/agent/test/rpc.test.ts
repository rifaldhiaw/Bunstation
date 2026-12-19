import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  contract,
  deployContract,
  parseApiErrorBody,
  type ApiContractClient,
  type DeployContractClient,
} from "@bunstation/api";
import type { EnvVar } from "@bunstation/shared";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";
import { openDatabase } from "../src/db.ts";
import {
  createCore,
  createServers,
  type AgentCore,
  type AgentServers,
} from "../src/server.ts";

let db: Database;
let core: AgentCore;
let servers: AgentServers;
let base: string;
let deployBase: string;

beforeAll(() => {
  db = openDatabase(":memory:");
  core = createCore(db, () => ({
    async run() {
      return { releaseId: null };
    },
    async restoreSnapshot(appId, snapshotId) {
      return {
        snapshot: core.snapshots.get(appId, snapshotId),
        preRestoreSnapshot: null,
        restarted: [],
      };
    },
  }));
  servers = createServers(
    {
      hostname: "127.0.0.1",
      managementPort: 0,
      publicPort: 0,
      dataDir: ":memory:",
      dbPath: ":memory:",
    },
    core,
  );
  base = `http://127.0.0.1:${servers.management.port}`;
  deployBase = `http://127.0.0.1:${servers.deploy.port}`;
});

afterAll(async () => {
  await servers.stop();
  db.close();
});

const decoder = (
  body: unknown,
  _response: unknown,
  defaultError: () => Error,
): Error => {
  const parsed = parseApiErrorBody(body);
  if (parsed !== null) {
    return new ORPCError(parsed.code, { message: parsed.message });
  }
  return defaultError();
};

function createClient(origin = base): JsonifiedClient<ApiContractClient> {
  return createORPCClient(
    new OpenAPILink(contract, {
      origin,
      url: "/api/v1",
      errorResponseBodyDecoder: decoder,
    }),
  );
}

function createDeployClient(
  headers: Record<string, string> = {},
): JsonifiedClient<DeployContractClient> {
  return createORPCClient(
    new OpenAPILink(deployContract, {
      origin: deployBase,
      url: "/api/v1",
      headers,
      errorResponseBodyDecoder: decoder,
    }),
  );
}

async function expectError(
  fn: () => Promise<unknown>,
): Promise<ORPCError<string, unknown>> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ORPCError);
    return error as ORPCError<string, unknown>;
  }
  throw new Error("Expected an ORPCError");
}

describe("oRPC API", () => {
  test("serves health and apps through the typed OpenAPI client", async () => {
    const client = createClient();

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.name).toBe("bunstation");
    expect(health.version).not.toBe("");

    expect((await client.apps.list()).apps).toEqual([]);

    const created = await client.apps.create({
      name: "rpc-app",
      repoUrl: "https://github.com/acme/rpc",
    });
    expect(created.app.name).toBe("rpc-app");
    expect(created.app.environments.map((env) => env.name)).toEqual([
      "staging",
      "production",
    ]);
    expect((await client.apps.list()).apps.map((app) => app.id)).toContain(
      created.app.id,
    );

    const duplicate = await expectError(() =>
      client.apps.create({
        name: "rpc-app",
        repoUrl: "https://github.com/acme/other",
      }),
    );
    expect(duplicate.code).toBe("APP_EXISTS");
    expect(duplicate.message).toContain("rpc-app");

    const invalid = await expectError(() =>
      client.apps.create({
        name: "Bad Name",
        repoUrl: "https://github.com/acme/other",
      }),
    );
    expect(invalid.code).toBe("INVALID_APP_NAME");
  });

  test("covers the rest of the management API through the typed client", async () => {
    const client = createClient();

    const meta = await client.meta();
    expect(meta.dataDir).toBe(":memory:");
    expect(meta.managementPort).toBe(0);
    expect(meta.deployPort).toBe(0);

    const { app } = await client.apps.create({
      name: "rpc-full",
      repoUrl: "https://github.com/acme/full",
    });
    expect((await client.apps.get({ appId: app.id })).app.id).toBe(app.id);

    expect((await client.apps.env.get({ appId: app.id })).env).toEqual({
      staging: [],
      production: [],
    });
    expect(
      await client.apps.env.replace({
        appId: app.id,
        env: "staging",
        vars: [{ key: "CUSTOM_KEY", value: "one" }],
      }),
    ).toEqual({
      vars: [{ key: "CUSTOM_KEY", value: "one" }],
      applied: false,
    });
    expect((await client.apps.env.get({ appId: app.id })).env.staging).toEqual([
      { key: "CUSTOM_KEY", value: "one" },
    ]);
    const badEnv = await expectError(() =>
      client.apps.env.replace({
        appId: app.id,
        env: "staging",
        vars: "nope" as unknown as EnvVar[],
      }),
    );
    expect(badEnv.code).toBe("INVALID_ENV_VARS");

    expect((await client.apps.versions({ appId: app.id })).versions).toEqual(
      [],
    );
    const nothing = await expectError(() =>
      client.apps.promote({ appId: app.id }),
    );
    expect(nothing.code).toBe("NOTHING_TO_PROMOTE");

    const createdToken = await client.apps.deployTokens.create({
      appId: app.id,
      label: "CI",
    });
    expect(createdToken.token).toContain(".");
    expect(createdToken.deployToken.label).toBe("CI");
    expect(createdToken.deployToken.refPrefix).toBe("refs/heads/main");
    expect(
      (await client.apps.deployTokens.list({ appId: app.id })).deployTokens,
    ).toHaveLength(1);
    const revoked = await client.deployTokens.revoke({
      tokenId: createdToken.deployToken.id,
    });
    expect(revoked.deployToken.revokedAt).not.toBeNull();

    expect(
      (await client.apps.snapshots.list({ appId: app.id })).snapshots,
    ).toEqual([]);
    const { snapshot } = await client.apps.snapshots.create({
      appId: app.id,
    });
    expect(snapshot.files).toEqual([]);
    const restored = await client.apps.snapshots.restore({
      appId: app.id,
      snapshotId: snapshot.id,
    });
    expect(restored.snapshot.id).toBe(snapshot.id);

    expect(
      (await client.apps.deployments.list({ appId: app.id })).deployments,
    ).toEqual([]);
    expect(
      (
        await client.apps.deployments.list({
          appId: app.id,
          environment: "staging",
        })
      ).deployments,
    ).toEqual([]);
    const { deployment } = await client.apps.deployments.create({
      appId: app.id,
      env: "staging",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
    });
    expect(deployment.status).toBe("queued");
    expect(deployment.trigger).toBe("dashboard");
    expect(
      (await client.apps.deployments.list({ appId: app.id })).deployments.map(
        (item) => item.id,
      ),
    ).toEqual([deployment.id]);
    expect(
      (await client.deployments.get({ deploymentId: deployment.id })).deployment
        .id,
    ).toBe(deployment.id);
    expect(
      (await client.deployments.logs({ deploymentId: deployment.id })).lines,
    ).toEqual([]);
    expect(
      (await client.deployments.list()).deployments.map((item) => item.id),
    ).toContain(deployment.id);

    const missingDeployment = await expectError(() =>
      client.deployments.get({ deploymentId: "missing" }),
    );
    expect(missingDeployment.code).toBe("DEPLOYMENT_NOT_FOUND");

    expect((await client.cloudflare.status()).cloudflare.connected).toBe(false);

    expect(await client.apps.delete({ appId: app.id })).toBeUndefined();
    const deleted = await expectError(() => client.apps.get({ appId: app.id }));
    expect(deleted.code).toBe("APP_NOT_FOUND");
  });

  test("serves the deploy API through the typed client with bearer auth", async () => {
    const client = createClient();
    const { app } = await client.apps.create({
      name: "rpc-deploy",
      repoUrl: "https://github.com/acme/deploy",
    });
    const { token } = await client.apps.deployTokens.create({
      appId: app.id,
      label: "CI",
    });

    const deployClient = createDeployClient({
      authorization: `Bearer ${token}`,
    });
    const { deployment } = await deployClient.deploy({
      app: "rpc-deploy",
      ref: "refs/heads/main",
      sha: "b".repeat(40),
    });
    expect(deployment.appId).toBe(app.id);
    expect(deployment.environment).toBe("staging");
    expect(deployment.trigger).toBe("api");
    expect(deployment.status).toBe("queued");

    const fetched = await deployClient.getDeployment({
      deploymentId: deployment.id,
    });
    expect(fetched.deployment.id).toBe(deployment.id);

    const noAuth = createDeployClient();
    const unauthorized = await expectError(() =>
      noAuth.deploy({
        app: "rpc-deploy",
        ref: "refs/heads/main",
        sha: "b".repeat(40),
      }),
    );
    expect(unauthorized.code).toBe("UNAUTHORIZED");

    const wrongRef = await expectError(() =>
      deployClient.deploy({
        app: "rpc-deploy",
        ref: "refs/heads/feature",
        sha: "b".repeat(40),
      }),
    );
    expect(wrongRef.code).toBe("TOKEN_REF_FORBIDDEN");

    const unknownApp = await expectError(() =>
      deployClient.deploy({
        app: "rpc-missing",
        ref: "refs/heads/main",
        sha: "b".repeat(40),
      }),
    );
    expect(unknownApp.code).toBe("APP_NOT_FOUND");
  });

  test("the dashboard api client talks to the typed routes", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === "string" && input.startsWith("/")) {
        return originalFetch(`${base}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const ui = await import("../../ui/src/api.ts");
      const meta = await ui.api.meta();
      expect(meta.dataDir).toBe(":memory:");
      expect((await ui.api.apps()).apps.length).toBeGreaterThan(0);
      expect((await ui.api.cloudflare()).cloudflare.connected).toBe(false);

      const { app } = await ui.api.createApp({
        name: "ui-rpc-app",
        repoUrl: "https://github.com/acme/ui-rpc",
      });
      expect(app.name).toBe("ui-rpc-app");
      expect((await ui.api.versions(app.id)).versions).toEqual([]);
      expect((await ui.api.deployments(app.id)).deployments).toEqual([]);

      let caught: unknown;
      try {
        await ui.api.createApp({
          name: "ui-rpc-app",
          repoUrl: "https://github.com/acme/ui-rpc-2",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ui.ApiError);
      expect((caught as { code?: string }).code).toBe("APP_EXISTS");

      await ui.api.deleteApp(app.id);
      expect((await ui.api.apps()).apps.map((item) => item.id)).not.toContain(
        app.id,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
