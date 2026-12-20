import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../src/lib/config.ts";
import { openDatabase } from "../src/lib/db.ts";
import { HttpError } from "../src/lib/errors.ts";
import {
  createCore,
  createServers,
  type AgentCore,
  type AgentServers,
} from "../src/server.ts";

type CoreOptions = NonNullable<Parameters<typeof createCore>[2]>;

export interface TestStation {
  core: AgentCore;
  servers: AgentServers;
  managementBase: string;
  deployBase: string;
  dataDir: string;
  close(): Promise<void>;
}

export async function startTestStation(
  options: {
    core?: Omit<Partial<CoreOptions>, "dataDir">;
    config?: Partial<AgentConfig>;
  } = {},
): Promise<TestStation> {
  const dataDir = mkdtempSync(join(tmpdir(), "bunstation-test-"));
  const db = openDatabase(":memory:");
  const core = createCore(
    db,
    (services) => ({
      async run(deployment) {
        return { releaseId: deployment.releaseId };
      },
      async restoreSnapshot(appId, snapshotId) {
        return {
          snapshot: services.snapshots.get(appId, snapshotId),
          preRestoreSnapshot: null,
          restarted: [],
        };
      },
    }),
    { ...options.core, dataDir },
  );
  const servers = createServers(
    {
      hostname: "127.0.0.1",
      managementPort: 0,
      publicPort: 0,
      dataDir: ":memory:",
      dbPath: ":memory:",
      ...options.config,
    },
    core,
  );
  return {
    core,
    servers,
    managementBase: `http://127.0.0.1:${servers.management.port}`,
    deployBase: `http://127.0.0.1:${servers.deploy.port}`,
    dataDir,
    async close(): Promise<void> {
      await servers.stop();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export function expectHttpError(
  fn: () => unknown,
  status: number,
  code: string,
): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    if (error instanceof HttpError) {
      expect(error.status).toBe(status);
      expect(error.code).toBe(code);
    }
    return;
  }
  throw new Error(
    `Expected HttpError ${status} ${code}, but no error was thrown`,
  );
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(5);
  }
}
