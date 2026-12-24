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
      resolveReleasePlan(root, {
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toEqual({
      kind: "server",
      entry: ".output/server/index.mjs",
      outputDirectory: null,
      startScript: false,
    });
    expect(
      resolveReleasePlan(root, {
        entry: "server.ts",
        outputDirectory: "dist",
        startScript: false,
      }),
    ).toEqual({
      kind: "server",
      entry: "server.ts",
      outputDirectory: "dist",
      startScript: false,
    });
    expect(
      resolveReleasePlan(root, {
        entry: null,
        outputDirectory: "dist",
        startScript: false,
      }),
    ).toEqual({
      kind: "server",
      entry: ".output/server/index.mjs",
      outputDirectory: "dist",
      startScript: false,
    });

    const staticRoot = makeRoot();
    writeFileSync(join(staticRoot, "index.html"), "<!doctype html>\n");
    expect(
      resolveReleasePlan(staticRoot, {
        entry: null,
        outputDirectory: "dist",
        startScript: false,
      }),
    ).toEqual({ kind: "static", outputDirectory: "dist" });

    const plain = makeRoot();
    writeFileSync(join(plain, "server.ts"), "console.log('hi');\n");
    expect(
      resolveReleasePlan(plain, {
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toEqual({
      kind: "server",
      entry: "server.ts",
      outputDirectory: null,
      startScript: false,
    });
  });

  test("runs a configured start script and requires scripts.start", () => {
    const root = makeRoot();
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        scripts: { start: "react-router-serve ./build/server/index.js" },
      }),
    );
    expect(
      resolveReleasePlan(root, {
        entry: null,
        outputDirectory: null,
        startScript: true,
      }),
    ).toEqual({
      kind: "server",
      entry: null,
      outputDirectory: null,
      startScript: true,
    });

    const missing = makeRoot();
    expect(() =>
      resolveReleasePlan(missing, {
        entry: null,
        outputDirectory: null,
        startScript: true,
      }),
    ).toThrow("no start script");
  });

  test("detects React Router server and static builds from real outputs", () => {
    const server = makeRoot();
    mkdirSync(join(server, "build", "server"), { recursive: true });
    mkdirSync(join(server, "build", "client"), { recursive: true });
    writeFileSync(join(server, "build", "server", "index.js"), "export {};\n");
    writeFileSync(join(server, "build", "client", "index.html"), "<html>");
    writeFileSync(
      join(server, "package.json"),
      JSON.stringify({
        scripts: { start: "react-router-serve ./build/server/index.js" },
      }),
    );
    expect(
      resolveReleasePlan(server, {
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toEqual({
      kind: "server",
      entry: "build/server/index.js",
      outputDirectory: null,
      startScript: true,
    });

    const spa = makeRoot();
    mkdirSync(join(spa, "build", "client"), { recursive: true });
    writeFileSync(join(spa, "build", "client", "index.html"), "<html>");
    expect(
      resolveReleasePlan(spa, {
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toEqual({ kind: "static", outputDirectory: "build/client" });

    const vite = makeRoot();
    mkdirSync(join(vite, "dist"), { recursive: true });
    writeFileSync(join(vite, "dist", "index.html"), "<html>");
    writeFileSync(join(vite, "index.html"), "<html>");
    expect(
      resolveReleasePlan(vite, {
        entry: null,
        outputDirectory: null,
        startScript: false,
      }),
    ).toEqual({ kind: "static", outputDirectory: "dist" });
  });
});
