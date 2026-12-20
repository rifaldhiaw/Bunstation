import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEntry } from "../src/deploy/build-config.ts";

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
  test("detects a common entry or an explicit one", () => {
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
  });

  test("returns null for an output directory when no entry file exists", () => {
    const root = makeRoot();
    writeFileSync(join(root, "index.html"), "<!doctype html>\n");
    expect(resolveEntry(root, null, "dist")).toBeNull();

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
