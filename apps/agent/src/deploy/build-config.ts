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

const NITRO_ENTRIES = [".output/server/index.mjs", ".output/server/index.js"];

export type ReleasePlan =
  | { kind: "static"; outputDirectory: string }
  | { kind: "server"; entry: string; outputDirectory: string | null };

export function resolveReleasePlan(
  buildRoot: string,
  app: { entry: string | null; outputDirectory: string | null },
): ReleasePlan {
  if (app.entry !== null) {
    const entry = resolveEntry(buildRoot, app.entry, app.outputDirectory);
    if (entry === null) {
      throw new Error(`Entry '${app.entry}' was not found`);
    }
    return { kind: "server", entry, outputDirectory: app.outputDirectory };
  }

  // A Nitro build writes its server entry to .output/server and its client
  // assets to .output/public; run the server and let it serve its own output.
  for (const candidate of NITRO_ENTRIES) {
    if (isFile(join(resolve(buildRoot), candidate))) {
      return {
        kind: "server",
        entry: candidate,
        outputDirectory: app.outputDirectory,
      };
    }
  }

  // An output directory without an explicit entry is a static site served
  // directly by the agent; package files such as a Vite index.html are build
  // inputs, not Bun entries.
  if (app.outputDirectory !== null) {
    return { kind: "static", outputDirectory: app.outputDirectory };
  }

  const entry = resolveEntry(buildRoot, null, null);
  if (entry === null) throw new Error("No entry point found");
  return { kind: "server", entry, outputDirectory: null };
}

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

  // An output directory without an explicit entry may be a static site; the
  // pipeline resolves the final plan after the build (Nitro output included).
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
