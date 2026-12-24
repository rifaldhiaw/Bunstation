import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isRecord } from "../lib/validation.ts";

const SERVER_ENTRIES = [
  "src/index.ts",
  "src/index.tsx",
  "src/server.ts",
  "src/server.tsx",
  "server.ts",
  "server.tsx",
  "index.ts",
  "index.tsx",
];
const HTML_ENTRIES = ["src/index.html", "index.html"];
const DEFAULT_ENTRIES = [...SERVER_ENTRIES, ...HTML_ENTRIES];
const NITRO_ENTRIES = [".output/server/index.mjs", ".output/server/index.js"];
const STATIC_OUTPUT_DIRS = ["build/client", "dist"];
const REACT_ROUTER_SERVER_ENTRY = "build/server/index.js";

export type ReleasePlan =
  | { kind: "static"; outputDirectory: string }
  | {
      kind: "server";
      entry: string | null;
      outputDirectory: string | null;
      startScript: boolean;
    };

export function resolveReleasePlan(
  buildRoot: string,
  app: {
    entry: string | null;
    outputDirectory: string | null;
    startScript: boolean;
  },
): ReleasePlan {
  const root = resolve(buildRoot);
  if (app.entry !== null) {
    const entry = resolveEntry(buildRoot, app.entry, app.outputDirectory);
    if (entry === null) {
      throw new Error(`Entry '${app.entry}' was not found`);
    }
    return {
      kind: "server",
      entry,
      outputDirectory: app.outputDirectory,
      startScript: false,
    };
  }

  if (app.startScript) {
    if (packageStartScript(root) === null) {
      throw new Error(
        "This app is set to run package.json scripts.start, but package.json has no start script.",
      );
    }
    return {
      kind: "server",
      entry: null,
      outputDirectory: null,
      startScript: true,
    };
  }

  // A Nitro build writes its server entry to .output/server and its client
  // assets to .output/public; run the server and let it serve its own output.
  for (const candidate of NITRO_ENTRIES) {
    if (isFile(join(root, candidate))) {
      return {
        kind: "server",
        entry: candidate,
        outputDirectory: app.outputDirectory,
        startScript: false,
      };
    }
  }

  // An output directory without an explicit entry is a static site served
  // directly by the agent; package files such as a Vite index.html are build
  // inputs, not Bun entries.
  if (app.outputDirectory !== null) {
    return { kind: "static", outputDirectory: app.outputDirectory };
  }

  // React Router fullstack builds write build/server/index.js and rely on the
  // package start script (react-router-serve) to listen.
  if (
    isFile(join(root, REACT_ROUTER_SERVER_ENTRY)) &&
    packageStartScript(root) !== null
  ) {
    return {
      kind: "server",
      entry: REACT_ROUTER_SERVER_ENTRY,
      outputDirectory: null,
      startScript: true,
    };
  }

  const fromPackage = entryFromPackageJson(root);
  if (fromPackage !== null) {
    return {
      kind: "server",
      entry: fromPackage,
      outputDirectory: null,
      startScript: false,
    };
  }

  const serverEntry = firstFile(root, SERVER_ENTRIES);
  if (serverEntry !== null) {
    return {
      kind: "server",
      entry: serverEntry,
      outputDirectory: null,
      startScript: false,
    };
  }

  // Framework static output is detected from the built files only after the
  // build, so Vite and React Router SPA apps work with no output setting.
  for (const dir of STATIC_OUTPUT_DIRS) {
    if (isFile(join(root, dir, "index.html"))) {
      return { kind: "static", outputDirectory: dir };
    }
  }

  const htmlEntry = firstFile(root, HTML_ENTRIES);
  if (htmlEntry !== null) {
    return {
      kind: "server",
      entry: htmlEntry,
      outputDirectory: null,
      startScript: false,
    };
  }
  throw new Error(
    `No entry point found (no Nitro .output, server build, static dist/ or build/client/ folder, package.json bin/module/main, or ${DEFAULT_ENTRIES.join(", ")}). Set "entry" or "outputDirectory" on the app.`,
  );
}

function firstFile(root: string, candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (isFile(join(root, candidate))) return candidate;
  }
  return null;
}

function packageStartScript(root: string): string | null {
  const parsed = readPackageJson(root);
  if (parsed === null) return null;
  const scripts = parsed.scripts;
  if (!isRecord(scripts) || typeof scripts.start !== "string") return null;
  const script = scripts.start.trim();
  return script === "" ? null : script;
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
  const parsed = readPackageJson(root);
  if (parsed === null) return null;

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

function readPackageJson(root: string): Record<string, unknown> | null {
  const packagePath = join(root, "package.json");
  if (!isFile(packagePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf8")) as unknown;
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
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
