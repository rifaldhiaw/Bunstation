import type { ArtifactMode } from "@bunstation/shared";

/**
 * Turns common startup failures into one-line hints for the deploy log and
 * dashboard. Keep hints about keys only; never include env values.
 */
export function diagnoseDeploymentFailure(
  lines: string[],
  errorText: string,
  artifactMode: ArtifactMode = "source",
): string[] {
  // Info lines that merely list template/env keys are not error evidence:
  // matching them made every BETTER_AUTH_* app get env hints on any failure.
  const evidence = lines.filter(
    (line) =>
      !line.startsWith("env template:") && !line.startsWith("env check:"),
  );
  const text = [errorText, ...evidence].join("\n");
  const hints: string[] = [];
  if (
    /(EROFS|read-only file system)/i.test(text) &&
    /releases[\\/]/i.test(text)
  ) {
    hints.push(
      "The app writes beside its code in the read-only release. Write to DATA_DIR, or keep it in data/ beside the code, which maps to DATA_DIR.",
    );
  }
  if (
    /Can't find meta\/_journal\.json|Can't find migration folder|migrations folder/i.test(
      text,
    )
  ) {
    hints.push(
      artifactMode === "source"
        ? "The migrations folder wasn't found. Resolve runtime app files from import.meta.dir, and write runtime files to DATA_DIR."
        : "The migrations folder wasn't found. Bundle and AOT releases copy top-level app folders only: keep migrations folders at the app root, not under src/, and write runtime files to DATA_DIR.",
    );
  }
  if (/default secret|missing secret|secret is required/i.test(text)) {
    hints.push(
      "Set BETTER_AUTH_SECRET in Env vars (use Generate for a random secret).",
    );
  }
  if (
    /Invalid origin|trusted origin/i.test(text) ||
    /BETTER_AUTH_URL[^\n]*(invalid|missing|required)/i.test(text)
  ) {
    hints.push(
      "Set BETTER_AUTH_URL in Env vars to this environment's public URL.",
    );
  }
  return hints;
}
