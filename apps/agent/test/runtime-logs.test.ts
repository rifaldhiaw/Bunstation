import { describe, expect, test } from "bun:test";
import {
  RuntimeLogService,
  runtimeLogKey,
  type RuntimeLogTarget,
} from "../src/services/runtime-logs.ts";

const staging: RuntimeLogTarget = {
  appId: "app-1",
  appName: "api",
  environment: "staging",
};

describe("RuntimeLogService", () => {
  test("keeps only the newest 500 lines per target and separates production slots", () => {
    const logs = new RuntimeLogService();
    for (let index = 0; index < 505; index++) {
      logs.append(staging, `line-${index}`);
    }
    logs.append(staging, "x".repeat(9000));
    logs.append(
      { ...staging, environment: "production", slot: "green" },
      "green line",
    );

    const lines = logs.list(staging);
    expect(lines).toHaveLength(500);
    expect(lines[0]).toBe("line-6");
    expect(lines.at(-2)).toBe("line-504");
    expect(lines.at(-1)).toBe("x".repeat(8000));
    expect(logs.list({ ...staging, environment: "production" })).toEqual([]);
    expect(
      logs.list({ ...staging, environment: "production", slot: "green" }),
    ).toEqual(["green line"]);
    expect(runtimeLogKey(staging)).toBe("app-1:staging");
    expect(
      runtimeLogKey({ ...staging, environment: "production", slot: "blue" }),
    ).toBe("app-1:production:blue");
  });

  test("notifies subscribers, hands out ordered ids and filters after an id", () => {
    const logs = new RuntimeLogService();
    logs.append(staging, "one");
    logs.append(staging, "two");

    const seen: string[] = [];
    const unsubscribe = logs.subscribe(staging, (entry) => {
      seen.push(entry.line);
    });
    logs.append(staging, "three");
    unsubscribe();
    logs.append(staging, "four");

    expect(seen).toEqual(["three"]);
    const entries = logs.listEntries(staging);
    expect(entries.map((entry) => entry.line)).toEqual([
      "one",
      "two",
      "three",
      "four",
    ]);
    expect(
      logs.listEntries(staging, { after: entries[1]!.id }).map((e) => e.line),
    ).toEqual(["three", "four"]);

    const production = { ...staging, environment: "production" as const };
    logs.append(production, "other");
    const [productionEntry] = logs.listEntries(production);
    expect(productionEntry!.id).toBeGreaterThan(entries.at(-1)!.id);
  });

  test("reset clears a target's buffered lines but keeps listeners", () => {
    const logs = new RuntimeLogService();
    const production = { ...staging, environment: "production" as const };
    logs.append(staging, "old line");
    logs.append(production, "production line");
    const seen: string[] = [];
    const unsubscribe = logs.subscribe(staging, (entry) => {
      seen.push(entry.line);
    });
    logs.reset(staging);
    expect(logs.list(staging)).toEqual([]);
    expect(logs.list(production)).toEqual(["production line"]);
    logs.reset(staging);
    logs.append(staging, "new line");
    expect(seen).toEqual(["new line"]);
    expect(logs.list(staging)).toEqual(["new line"]);
    unsubscribe();
  });

  test("starts the follow source on the first subscriber and stops it on the last", () => {
    const started: RuntimeLogTarget[] = [];
    const source: { emit: ((line: string) => void) | null } = { emit: null };
    let stopCalls = 0;
    const logs = new RuntimeLogService({
      follow: (target, onLine) => {
        started.push(target);
        source.emit = onLine;
        return () => {
          stopCalls += 1;
        };
      },
    });
    logs.append(staging, "stale line");

    const seen: string[] = [];
    const first = logs.subscribe(staging, (entry) => {
      seen.push(entry.line);
    });
    expect(started).toEqual([staging]);
    expect(logs.list(staging)).toEqual([]);
    source.emit?.("journal line");
    expect(seen).toEqual(["journal line"]);

    const second = logs.subscribe(staging, (entry) => {
      seen.push(`second:${entry.line}`);
    });
    expect(started).toHaveLength(1);
    source.emit?.("next line");
    expect(seen).toEqual(["journal line", "next line", "second:next line"]);

    first();
    expect(stopCalls).toBe(0);
    second();
    expect(stopCalls).toBe(1);
    expect(logs.list(staging)).toEqual(["journal line", "next line"]);
  });

  test("clears app buffers and stops followers on delete and shutdown", () => {
    let stopCalls = 0;
    const logs = new RuntimeLogService({
      follow: () => () => {
        stopCalls += 1;
      },
    });
    const other = { ...staging, appId: "app-2" };
    logs.subscribe(staging, () => {});
    logs.subscribe(other, () => {});
    logs.append(staging, "one");
    logs.append(other, "other");

    logs.clearApp("app-1");
    expect(stopCalls).toBe(1);
    expect(logs.list(staging)).toEqual([]);
    expect(logs.list(other)).toEqual(["other"]);

    logs.shutdown();
    expect(stopCalls).toBe(2);
  });
});
