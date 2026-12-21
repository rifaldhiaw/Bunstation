import type { Database } from "bun:sqlite";
import {
  parseGitHubRepoUrl,
  type EnvTemplate,
  type EnvTemplateKey,
  type EnvTemplateScanResult,
} from "@bunstation/shared";
import type { AppService } from "./apps.ts";
import {
  ENV_TEMPLATE_FILES,
  detectEnvTemplate,
  parseEnvTemplate,
} from "../lib/env-template.ts";
import { errorMessage } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";

export type EnvTemplateFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface EnvTemplateServiceOptions {
  fetch?: EnvTemplateFetch;
  baseUrl?: string;
  token?: () => string | null;
  log?: (line: string) => void;
}

interface EnvTemplateRow {
  file: string;
  keys_json: string;
  git_sha: string | null;
  detected_at: string;
}

const MAX_TEMPLATE_BYTES = 64 * 1024;

export class EnvTemplateService {
  private readonly fetchImpl: EnvTemplateFetch;
  private readonly baseUrl: string;
  private readonly token: () => string | null;
  private readonly log: (line: string) => void;

  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    options: EnvTemplateServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(
      /\/+$/,
      "",
    );
    this.token = options.token ?? (() => null);
    this.log = options.log ?? (() => {});
  }

  get(appId: string): EnvTemplate | null {
    const row = this.db
      .query(
        `SELECT file, keys_json, git_sha, detected_at FROM env_templates
         WHERE app_id = ?`,
      )
      .get(appId) as EnvTemplateRow | null;
    if (!row) return null;
    const keys = parseKeys(row.keys_json);
    if (keys === null) return null;
    return {
      file: row.file,
      keys,
      detectedAt: row.detected_at,
      gitSha: row.git_sha,
    };
  }

  record(appId: string, template: EnvTemplate | null): void {
    this.apps.get(appId);
    if (template === null) {
      this.db.query("DELETE FROM env_templates WHERE app_id = ?").run(appId);
      return;
    }
    this.db
      .query(
        `INSERT INTO env_templates (app_id, file, keys_json, git_sha, detected_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET
           file = excluded.file,
           keys_json = excluded.keys_json,
           git_sha = excluded.git_sha,
           detected_at = excluded.detected_at`,
      )
      .run(
        appId,
        template.file,
        JSON.stringify(template.keys),
        template.gitSha,
        template.detectedAt,
      );
  }

  detectAndRecord(
    appId: string,
    buildRoot: string,
    gitSha: string | null,
  ): EnvTemplate | null {
    const template = detectEnvTemplate(buildRoot, gitSha);
    this.record(appId, template);
    return template;
  }

  async scanRepo(input: {
    repoUrl: string;
    rootDirectory: string | null;
  }): Promise<EnvTemplateScanResult> {
    const repo = parseGitHubRepoUrl(input.repoUrl);
    if (repo === null) {
      return {
        template: null,
        reason: "Use a GitHub URL like https://github.com/owner/repo.",
      };
    }
    const root = normalizeRoot(input.rootDirectory);
    if (root === undefined) {
      return {
        template: null,
        reason: "Root directory must stay in the repo.",
      };
    }
    try {
      const meta = await this.getJson(
        `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
      );
      if (!meta.ok) {
        return { template: null, reason: meta.reason };
      }
      const branch = readDefaultBranch(meta.body);
      if (branch === null) {
        return {
          template: null,
          reason: "GitHub did not return a default branch for this repo.",
        };
      }
      const repoPath = `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
      let lastReason: string | null = null;
      for (const file of ENV_TEMPLATE_FILES) {
        const path = root === "" ? file : `${root}/${file}`;
        const encodedPath = path
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/");
        const result = await this.getJson(
          `/repos/${repoPath}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
        );
        if (!result.ok) {
          if (result.notFound) continue;
          lastReason = result.reason;
          continue;
        }
        const content = readFileContent(result.body, MAX_TEMPLATE_BYTES);
        if (content.kind === "too-large") {
          return {
            template: null,
            reason: `${file} is larger than 64 KB; keep the template small.`,
          };
        }
        if (content.kind === "bad") continue;
        return {
          template: parseEnvTemplate(content.text, file, null, nowIso()),
          reason: null,
        };
      }
      return {
        template: null,
        reason:
          lastReason ??
          `No ${ENV_TEMPLATE_FILES.join(", ")} in ${root === "" ? "the repo root" : root}.`,
      };
    } catch (error) {
      return {
        template: null,
        reason: `Could not reach the GitHub API: ${errorMessage(error)}`,
      };
    }
  }

  private async getJson(
    path: string,
  ): Promise<
    | { ok: true; body: unknown }
    | { ok: false; notFound: boolean; reason: string }
  > {
    const token = this.token();
    const headers = new Headers({
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "Bunstation",
    });
    if (token !== null && token !== "") {
      headers.set("authorization", `Bearer ${token}`);
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers,
    });
    const text = await response.text().catch(() => "");
    let body: unknown = null;
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    if (response.ok) return { ok: true, body };
    if (response.status === 404) {
      return { ok: false, notFound: true, reason: "Not found" };
    }
    if (response.status === 403 || response.status === 429) {
      return {
        ok: false,
        notFound: false,
        reason:
          "GitHub API rate limit or permission error. Connect GitHub or add env vars later.",
      };
    }
    this.log(`[env-template] GitHub API ${response.status} for ${path}`);
    return {
      ok: false,
      notFound: false,
      reason: `GitHub API returned ${response.status}.`,
    };
  }
}

function normalizeRoot(value: string | null): string | undefined {
  if (value === null) return "";
  const trimmed = value.trim().replace(/\\/g, "/");
  if (trimmed === "") return "";
  if (trimmed.startsWith("/")) return undefined;
  const parts = trimmed
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.includes("..")) return undefined;
  return parts.length === 0 ? "" : parts.join("/");
}

function readDefaultBranch(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const branch = (body as { default_branch?: unknown }).default_branch;
  return typeof branch === "string" && branch.trim() !== ""
    ? branch.trim()
    : null;
}

function readFileContent(
  body: unknown,
  maxBytes: number,
): { kind: "ok"; text: string } | { kind: "too-large" } | { kind: "bad" } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { kind: "bad" };
  }
  const record = body as {
    content?: unknown;
    encoding?: unknown;
    size?: unknown;
  };
  if (record.encoding !== "base64" || typeof record.content !== "string") {
    return { kind: "bad" };
  }
  if (typeof record.size === "number" && record.size > maxBytes) {
    return { kind: "too-large" };
  }
  const buffer = Buffer.from(record.content.replace(/\s+/g, ""), "base64");
  if (buffer.byteLength > maxBytes) return { kind: "too-large" };
  return { kind: "ok", text: buffer.toString("utf8") };
}

function parseKeys(saved: string): EnvTemplateKey[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(saved) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const keys: EnvTemplateKey[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as {
      key?: unknown;
      defaultValue?: unknown;
      optional?: unknown;
    };
    if (typeof record.key !== "string" || record.key === "") continue;
    keys.push({
      key: record.key,
      defaultValue:
        typeof record.defaultValue === "string" ? record.defaultValue : null,
      optional: record.optional === true,
    });
  }
  return keys;
}
