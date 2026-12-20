import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveEntry,
  resolveReleasePlan,
} from "../src/deploy/build-config.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-build-config-"));
  dirs.push(dir);
  return dir;
}

describe("resolveEntry", () => {
  test("detects entries and handles static output directories", () => {
    const root = makeRoot();
    writeFileSync(join(root, "server.ts"), "console.log('hi');\n");
    expect(resolveEntry(root, null)).toBe("server.ts");
    expect(resolveEntry(root, "server.ts", "dist")).toBe("server.ts");

    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "bin", "main.ts"), "console.log('hi');\n");
    expect(resolveEntry(root, "bin/main.ts")).toBe("bin/main.ts");
    expect(() => resolveEntry(root, "bin/missing.ts")).toThrow(
      "Entry 'bin/missing.ts' was not found",
    );

    const staticRoot = makeRoot();
    writeFileSync(join(staticRoot, "index.html"), "<!doctype html>\n");
    expect(resolveEntry(staticRoot, null, "dist")).toBeNull();

    const empty = makeRoot();
    writeFileSync(
      join(empty, "package.json"),
      JSON.stringify({ name: "site", scripts: { build: "vite build" } }),
    );
    expect(resolveEntry(empty, null, "dist")).toBeNull();
    expect(() => resolveEntry(empty, null)).toThrow(
      'Set "entry" or "outputDirectory" on the app',
    );
  });
});

describe("resolveReleasePlan", () => {
  test("prefers an explicit entry, then Nitro output, then a static folder", () => {
    const root = makeRoot();
    mkdirSync(join(root, ".output", "server"), { recursive: true });
    writeFileSync(join(root, ".output", "server", "index.mjs"), "export {};\n");
    writeFileSync(join(root, "server.ts"), "console.log('hi');\n");

    expect(
      resolveReleasePlan(root, { entry: null, outputDirectory: null }),
    ).toEqual({
      kind: "server",
      entry: ".output/server/index.mjs",
      outputDirectory: null,
    });
    expect(
      resolveReleasePlan(root, { entry: "server.ts", outputDirectory: "dist" }),
    ).toEqual({ kind: "server", entry: "server.ts", outputDirectory: "dist" });
    expect(
      resolveReleasePlan(root, { entry: null, outputDirectory: "dist" }),
    ).toEqual({
      kind: "server",
      entry: ".output/server/index.mjs",
      outputDirectory: "dist",
    });

    const staticRoot = makeRoot();
    writeFileSync(join(staticRoot, "index.html"), "<!doctype html>\n");
    expect(
      resolveReleasePlan(staticRoot, {
        entry: null,
        outputDirectory: "dist",
      }),
    ).toEqual({ kind: "static", outputDirectory: "dist" });

    const plain = makeRoot();
    writeFileSync(join(plain, "server.ts"), "console.log('hi');\n");
    expect(
      resolveReleasePlan(plain, { entry: null, outputDirectory: null }),
    ).toEqual({ kind: "server", entry: "server.ts", outputDirectory: null });
  });
});
