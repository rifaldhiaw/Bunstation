import { cpSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// Bundle and AOT releases copy the app's runtime folders beside the entry so
// cwd-relative lookups (migrations, templates, data seeds) keep working like a
// source release. Source trees, dependencies and build output stay out.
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
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    if (NON_RUNTIME_DIRS.has(entry.name)) continue;
    const source = join(buildRoot, entry.name);
    if (outputRoot !== null && resolve(source) === outputRoot) continue;
    cpSync(source, join(releaseDir, entry.name), { recursive: true });
    log(`copied ${entry.name}/ into the release`);
  }
}
