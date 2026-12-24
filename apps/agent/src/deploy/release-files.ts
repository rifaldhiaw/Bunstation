import { cpSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Bundle and AOT releases copy the app's runtime tree beside the entry so
// cwd-relative lookups (migrations, templates, config files, data seeds) keep
// working like a source release. Source trees, dependencies, build output and
// build metadata stay out.
const NON_RUNTIME_DIRS = new Set([
  "node_modules",
  "src",
  "dist",
  "build",
  "out",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "docs",
  "public",
]);

const NON_RUNTIME_FILES = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "bunfig.toml",
  "tsconfig.json",
]);

export interface CopyRuntimeAppFoldersOptions {
  buildRoot: string;
  releaseDir: string;
  outputDirectory: string | null;
  log: (line: string) => void;
}

export function copyRuntimeAppFolders(
  options: CopyRuntimeAppFoldersOptions,
): void {
  const { buildRoot, releaseDir, outputDirectory, log } = options;
  const outputRoot =
    outputDirectory === null ? null : resolve(buildRoot, outputDirectory);
  for (const entry of readdirSync(buildRoot, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      if (NON_RUNTIME_DIRS.has(entry.name)) continue;
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (NON_RUNTIME_FILES.has(entry.name)) continue;
    } else {
      continue;
    }
    const source = join(buildRoot, entry.name);
    if (outputRoot !== null && resolve(source) === outputRoot) continue;
    cpSync(source, join(releaseDir, entry.name), { recursive: true });
    log(
      `copied ${entry.name}${entry.isDirectory() ? "/" : ""} into the release`,
    );
  }
}
