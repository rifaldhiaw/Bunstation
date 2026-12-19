import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { contract, parseApiErrorBody } from "@bunstation/api";
import { createORPCClient, ORPCError } from "@orpc/client";
import type { JsonifiedClient } from "@orpc/openapi";
import { OpenAPILink } from "@orpc/openapi/fetch";
import type { ApiContractClient } from "@bunstation/api";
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

beforeAll(() => {
  db = openDatabase(":memory:");
  core = createCore(db, () => ({
    async run() {
      return { releaseId: null };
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
});

afterAll(async () => {
  await servers.stop();
  db.close();
});

function createClient(origin = base): JsonifiedClient<ApiContractClient> {
  return createORPCClient(
    new OpenAPILink(contract, {
      origin,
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

    let duplicate: unknown;
    try {
      await client.apps.create({
        name: "rpc-app",
        repoUrl: "https://github.com/acme/other",
      });
    } catch (error) {
      duplicate = error;
    }
    expect(duplicate).toBeInstanceOf(ORPCError);
    expect((duplicate as ORPCError<string, unknown>).code).toBe("APP_EXISTS");
    expect((duplicate as ORPCError<string, unknown>).message).toContain(
      "rpc-app",
    );

    let invalid = "";
    try {
      await client.apps.create({
        name: "Bad Name",
        repoUrl: "https://github.com/acme/other",
      });
    } catch (error) {
      invalid = (error as ORPCError<string, unknown>).code;
    }
    expect(invalid).toBe("INVALID_APP_NAME");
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
      expect((await ui.api.apps()).apps.length).toBeGreaterThan(0);
      const { app } = await ui.api.createApp({
        name: "ui-rpc-app",
        repoUrl: "https://github.com/acme/ui-rpc",
      });
      expect(app.name).toBe("ui-rpc-app");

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
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
