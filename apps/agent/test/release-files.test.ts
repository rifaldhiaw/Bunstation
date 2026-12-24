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
  test("copies runtime folders and files and skips source, dependencies and build inputs", () => {
    const buildRoot = makeDir();
    const releaseDir = makeDir();
    const lines: string[] = [];
    touch(buildRoot, "drizzle/meta/_journal.json");
    touch(buildRoot, "templates/greeting.txt");
    touch(buildRoot, "data/seed.txt");
    touch(buildRoot, "config.json");
    touch(buildRoot, "templates/plain.txt");
    touch(buildRoot, "src/index.ts");
    touch(buildRoot, "public/index.html");
    touch(buildRoot, "docs/readme.md");
    touch(buildRoot, "node_modules/pkg/index.js");
    touch(buildRoot, ".github/workflows/ci.yml");
    touch(buildRoot, "dist/app.js");
    touch(buildRoot, "client/app.js");
    touch(buildRoot, "package.json");
    touch(buildRoot, "bun.lock");
    touch(buildRoot, "bunfig.toml");
    touch(buildRoot, "tsconfig.json");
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
    expect(existsSync(join(releaseDir, "config.json"))).toBe(true);
    for (const skipped of [
      "src",
      "public",
      "docs",
      "node_modules",
      ".github",
      "dist",
      "client",
      "package.json",
      "bun.lock",
      "bunfig.toml",
      "tsconfig.json",
    ]) {
      expect(existsSync(join(releaseDir, skipped))).toBe(false);
    }
    expect(lines.sort()).toEqual([
      "copied config.json into the release",
      "copied data/ into the release",
      "copied drizzle/ into the release",
      "copied templates/ into the release",
    ]);
  });
});
