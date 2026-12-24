import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReleaseKind } from "@bunstation/shared";

export function isReleaseKind(value: unknown): value is ReleaseKind {
  return (
    value === "static" ||
    value === "source" ||
    value === "bundle" ||
    value === "aot"
  );
}

/**
 * Infers the release kind for rows created before releases stored it: prefer
 * the release manifest written at build time, then fall back to the old path
 * conventions so existing releases keep working after an upgrade.
 */
export function inferReleaseKind(artifactPath: string): ReleaseKind {
  const fromManifest = manifestKind(artifactPath);
  if (fromManifest !== null) return fromManifest;
  try {
    if (statSync(artifactPath).isDirectory()) return "static";
  } catch {
    // release files missing; fall through to path conventions
  }
  if (artifactPath.endsWith(".aot")) return "aot";
  return "source";
}

function manifestKind(artifactPath: string): ReleaseKind | null {
  for (const dir of [dirname(artifactPath), dirname(dirname(artifactPath))]) {
    const path = join(dir, "manifest.json");
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) continue;
      const artifact = (parsed as { artifact?: unknown }).artifact;
      if (artifact === "public") return "static";
      if (artifact === "entry") return "source";
      if (artifact === "bundle") return "bundle";
      if (artifact === "app.aot") return "aot";
    } catch {
      // unreadable manifest; try the next folder
    }
  }
  return null;
}
