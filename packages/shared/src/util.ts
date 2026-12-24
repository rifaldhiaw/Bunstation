import type { EnvironmentName } from "./types.ts";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  if (bytes < 1024 * 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  }
  return `${(bytes / 1024 / 1024 / 1024 / 1024).toFixed(1)} TB`;
}

export const APEX_SUBDOMAIN = "@";

/** Env names Bunstation injects; apps cannot set them in Env vars. */
export const RESERVED_ENV_KEYS: readonly string[] = [
  "PORT",
  "HOST",
  "DATA_DIR",
  "APP_NAME",
  "APP_ENV",
  "GIT_SHA",
  "RELEASE_ID",
  "NODE_ENV",
  "HOME",
  "PATH",
];

export function subdomainLabelFor(
  appName: string,
  environment: EnvironmentName,
  subdomain: string | null = null,
): string {
  if (subdomain !== null) return subdomain;
  return environment === "staging" ? `${appName}-staging` : appName;
}

export function hostnameFor(
  appName: string,
  environment: EnvironmentName,
  zoneName: string,
  subdomain: string | null = null,
): string {
  if (subdomain === APEX_SUBDOMAIN) return zoneName;
  return `${subdomainLabelFor(appName, environment, subdomain)}.${zoneName}`;
}

export function hooksHostnameFor(zoneName: string): string {
  return `hooks.${zoneName}`;
}

/** Default label for the dashboard hostname; reserved for it. */
export const DASHBOARD_LABEL = "bunstation";

export function dashboardHostnameFor(
  zoneName: string,
  subdomain: string | null = null,
): string {
  if (subdomain === APEX_SUBDOMAIN) return zoneName;
  return `${subdomain ?? DASHBOARD_LABEL}.${zoneName}`;
}

export function parseGitHubRepoUrl(
  repoUrl: string,
): { owner: string; repo: string; url: string } | null {
  const raw = repoUrl.trim().replace(/\/+$/, "");
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      raw,
    );
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  return { owner, repo, url: `https://github.com/${owner}/${repo}` };
}

export function isFullGitRef(ref: string): boolean {
  return /^refs\/(heads|tags)\/.+$/.test(ref);
}

export function isCommitSha(sha: string): boolean {
  return /^[0-9a-f]{40}$/i.test(sha);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
