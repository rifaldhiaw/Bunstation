import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  RESERVED_ENV_KEYS,
  type ArtifactMode,
  type EnvTemplate,
  type EnvTemplateKey,
} from "@bunstation/shared";
import { nowIso } from "./ids.ts";

export const ENV_TEMPLATE_FILES = [
  ".env.example",
  ".env.sample",
  ".env.template",
] as const;

const MAX_TEMPLATE_BYTES = 64 * 1024;
const MAX_TEMPLATE_KEYS = 100;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_SET = new Set(RESERVED_ENV_KEYS);

export function parseEnvTemplate(
  content: string,
  file: string,
  gitSha: string | null,
  detectedAt: string = nowIso(),
): EnvTemplate {
  const keys: EnvTemplateKey[] = [];
  const byKey = new Map<string, EnvTemplateKey>();
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === "") continue;
    let optional = false;
    if (line.startsWith("#")) {
      optional = true;
      line = line.slice(1).trim();
    }
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key) || RESERVED_SET.has(key)) continue;
    const defaultValue = parseDefaultValue(line.slice(eq + 1));
    const existing = byKey.get(key);
    if (existing !== undefined) {
      if (!optional) existing.optional = false;
      if (existing.defaultValue === null && defaultValue !== null) {
        existing.defaultValue = defaultValue;
      }
      continue;
    }
    if (keys.length >= MAX_TEMPLATE_KEYS) continue;
    const entry: EnvTemplateKey = { key, defaultValue, optional };
    byKey.set(key, entry);
    keys.push(entry);
  }
  return { file, keys, detectedAt, gitSha };
}

export function detectEnvTemplate(
  buildRoot: string,
  gitSha: string | null,
): EnvTemplate | null {
  for (const file of ENV_TEMPLATE_FILES) {
    const path = join(buildRoot, file);
    let content: string;
    try {
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      content = readFileSync(path, "utf8").slice(0, MAX_TEMPLATE_BYTES);
    } catch {
      continue;
    }
    return parseEnvTemplate(content, file, gitSha);
  }
  return null;
}

export function missingTemplateKeys(
  template: EnvTemplate,
  values: Record<string, string>,
): EnvTemplateKey[] {
  return template.keys.filter(
    (item) =>
      !item.optional &&
      (values[item.key] === undefined || values[item.key] === ""),
  );
}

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

function parseDefaultValue(raw: string): string | null {
  let value = raw.trim();
  if (value === "") return null;
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  } else {
    const comment = value.search(/\s#/);
    if (comment !== -1) value = value.slice(0, comment).trim();
  }
  return value === "" ? null : value;
}
