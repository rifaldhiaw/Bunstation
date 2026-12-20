import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isRecord } from "../lib/validation.ts";

const DEFAULT_ENTRIES = [
  "src/index.ts",
  "src/index.tsx",
  "src/server.ts",
  "src/server.tsx",
  "server.ts",
  "server.tsx",
  "index.ts",
  "index.tsx",
  "src/index.html",
  "index.html",
];

export function resolveEntry(
  buildRoot: string,
  configuredEntry: string | null,
  outputDirectory: string | null = null,
): string | null {
  const root = resolve(buildRoot);

  if (configuredEntry !== null) {
    const resolved = inside(root, configuredEntry);
    if (resolved === null) {
      throw new Error(`Entry '${configuredEntry}' is outside the build root`);
    }
    if (!isFile(resolved)) {
      throw new Error(`Entry '${configuredEntry}' was not found`);
    }
    return normalize(relative(root, resolved));
  }

  // An output directory without an explicit entry is a static build served by
  // the built-in static server compiled at deploy time; package files such as
  // a Vite index.html are build inputs, not Bun entries.
  if (outputDirectory !== null) return null;

  const fromPackage = entryFromPackageJson(root);
  if (fromPackage !== null) return fromPackage;

  for (const candidate of DEFAULT_ENTRIES) {
    if (isFile(join(root, candidate))) return candidate;
  }

  throw new Error(
    `No entry point found (tried package.json bin/module/main, then ${DEFAULT_ENTRIES.join(", ")}). Set "entry" or "outputDirectory" on the app.`,
  );
}

function entryFromPackageJson(root: string): string | null {
  const packagePath = join(root, "package.json");
  if (!isFile(packagePath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const candidates: string[] = [];
  if (typeof parsed.module === "string") candidates.push(parsed.module);
  if (typeof parsed.main === "string") candidates.push(parsed.main);
  if (typeof parsed.bin === "string") {
    candidates.push(parsed.bin);
  } else if (isRecord(parsed.bin)) {
    for (const value of Object.values(parsed.bin)) {
      if (typeof value === "string") candidates.push(value);
    }
  }

  for (const candidate of candidates) {
    const resolved = inside(root, candidate);
    if (resolved !== null && isFile(resolved)) {
      return normalize(relative(root, resolved));
    }
  }
  return null;
}

function inside(root: string, candidate: string): string | null {
  const resolved = resolve(root, candidate);
  if (resolved === root) return resolved;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return resolved.startsWith(prefix) ? resolved : null;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function normalize(path: string): string {
  return path.split(sep).join("/");
}
