import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyRuntimeAppFolders } from "../src/deploy/release-files.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bunstation-release-files-"));
  dirs.push(dir);
  return dir;
}

function touch(root: string, path: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, path);
}

describe("copyRuntimeAppFolders", () => {
  test("copies runtime folders and skips source, dependencies and build output", () => {
    const buildRoot = makeDir();
    const releaseDir = makeDir();
    const lines: string[] = [];
    touch(buildRoot, "drizzle/meta/_journal.json");
    touch(buildRoot, "templates/greeting.txt");
    touch(buildRoot, "data/seed.txt");
    touch(buildRoot, "src/index.ts");
    touch(buildRoot, "public/index.html");
    touch(buildRoot, "docs/readme.md");
    touch(buildRoot, "node_modules/pkg/index.js");
    touch(buildRoot, ".github/workflows/ci.yml");
    touch(buildRoot, "dist/app.js");
    touch(buildRoot, "client/app.js");
    touch(buildRoot, "package.json");
    copyRuntimeAppFolders({
      buildRoot,
      releaseDir,
      outputDirectory: "client",
      log: (line) => lines.push(line),
    });
    expect(
      existsSync(join(releaseDir, "drizzle", "meta", "_journal.json")),
    ).toBe(true);
    expect(existsSync(join(releaseDir, "templates", "greeting.txt"))).toBe(
      true,
    );
    expect(existsSync(join(releaseDir, "data", "seed.txt"))).toBe(true);
    for (const skipped of [
      "src",
      "public",
      "docs",
      "node_modules",
      ".github",
      "dist",
      "client",
      "package.json",
    ]) {
      expect(existsSync(join(releaseDir, skipped))).toBe(false);
    }
    expect(lines.sort()).toEqual([
      "copied data/ into the release",
      "copied drizzle/ into the release",
      "copied templates/ into the release",
    ]);
  });
});
