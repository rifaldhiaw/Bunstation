import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { AppService } from "../src/services/apps.ts";
import { openDatabase } from "../src/lib/db.ts";
import { DeployQueue } from "../src/services/deploy-queue.ts";
import { LogService } from "../src/services/logs.ts";

describe("LogService", () => {
  let db: Database;

  afterEach(() => {
    db.close();
  });

  function setup() {
    db = openDatabase(":memory:");
    const apps = new AppService(db);
    const app = apps.create({
      name: "api",
      repoUrl: "https://github.com/acme/api",
    });
    const queue = new DeployQueue(db, {
      run: async () => ({ releaseId: null }),
    });
    const deployment = queue.enqueue({
      appId: app.id,
      environment: "staging",
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      trigger: "api",
    });
    return { deployment, logs: new LogService(db) };
  }

  test("keeps only the newest 2000 lines per deployment", () => {
    const { deployment, logs } = setup();
    for (let index = 0; index < 2005; index++) {
      logs.append(deployment.id, `line-${index}`);
    }

    const lines = logs.list(deployment.id);
    expect(lines).toHaveLength(2000);
    expect(lines[0]).toBe("line-5");
    expect(lines.at(-1)).toBe("line-2004");
  });

  test("resumes after a line id and notifies subscribers", () => {
    const { deployment, logs } = setup();
    logs.append(deployment.id, "one");
    logs.append(deployment.id, "two");

    const seen: string[] = [];
    const unsubscribe = logs.subscribe(deployment.id, (entry) => {
      seen.push(entry.line);
    });
    logs.append(deployment.id, "three");
    unsubscribe();
    logs.append(deployment.id, "four");

    expect(seen).toEqual(["three"]);
    const entries = logs.listEntries(deployment.id);
    const afterFirst = logs.listEntries(deployment.id, {
      after: entries[0]!.id,
    });
    expect(afterFirst.map((entry) => entry.line)).toEqual([
      "two",
      "three",
      "four",
    ]);
  });
});
