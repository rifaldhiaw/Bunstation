import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  parseGitHubRepoUrl,
  type App,
  type GitHubStatus,
  type GitHubWebhookInfo,
} from "@bunstation/shared";
import type { AppService } from "../services/apps.ts";
import { badRequest, errorMessage, HttpError } from "../lib/errors.ts";
import { nowIso } from "../lib/ids.ts";
import type { SecretBox } from "../lib/secrets.ts";
import { asRecord, getString, isRecord } from "../lib/validation.ts";

export type GitHubFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface GitHubServiceOptions {
  fetch?: GitHubFetch;
  baseUrl?: string;
  webhookUrl?: () => string | null;
  log?: (line: string) => void;
}

interface GitHubRow {
  login: string;
  token_encrypted: string;
  webhook_secret_encrypted: string;
  created_at: string;
  updated_at: string;
  last_sync_at: string | null;
  last_sync_error: string | null;
}

interface WebhookRow {
  app_id: string;
  repo: string;
  hook_id: number;
  url: string;
  created_at: string;
  updated_at: string;
}

interface GitHubUser {
  login?: string;
}

interface GitHubHook {
  id?: number;
  config?: { url?: string };
}

const SELECT_COLUMNS = `login, token_encrypted, webhook_secret_encrypted,
  created_at, updated_at, last_sync_at, last_sync_error`;
const WEBHOOK_COLUMNS = `app_id, repo, hook_id, url, created_at, updated_at`;

class GitHubApiError extends HttpError {
  constructor(
    public readonly githubStatus: number,
    message: string,
  ) {
    super(502, "GITHUB_API_ERROR", message);
  }
}

export class GitHubService {
  private readonly fetchImpl: GitHubFetch;
  private readonly baseUrl: string;
  private readonly webhookUrl: () => string | null;
  private readonly log: (line: string) => void;

  constructor(
    private readonly db: Database,
    private readonly apps: AppService,
    private readonly secrets: SecretBox,
    options: GitHubServiceOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(
      /\/+$/,
      "",
    );
    this.webhookUrl = options.webhookUrl ?? (() => null);
    this.log = options.log ?? (() => {});
  }

  status(): GitHubStatus {
    const row = this.getRow();
    if (!row) {
      return {
        connected: false,
        login: null,
        webhookUrl: null,
        webhooks: [],
        lastSyncAt: null,
        lastSyncError: null,
      };
    }
    return {
      connected: true,
      login: row.login,
      webhookUrl: this.webhookUrl(),
      webhooks: this.listWebhookRows(),
      lastSyncAt: row.last_sync_at,
      lastSyncError: row.last_sync_error,
    };
  }

  async connect(input: unknown): Promise<GitHubStatus> {
    const record = asRecord(input);
    const tokenRaw = getString(record, "token");
    const token = tokenRaw === null ? "" : tokenRaw.trim();
    if (token === "" || /\s/.test(token)) {
      throw badRequest(
        "token must be a GitHub personal access token",
        "INVALID_GITHUB_TOKEN",
      );
    }

    let user: GitHubUser;
    try {
      user = await this.ghFetch<GitHubUser>(
        token,
        "/user",
        {},
        "Could not verify the GitHub token",
      );
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        (error.githubStatus === 401 || error.githubStatus === 403)
      ) {
        throw new HttpError(
          400,
          "GITHUB_TOKEN_INVALID",
          "GitHub rejected the token. Check that it is valid and can manage repository webhooks.",
        );
      }
      throw error;
    }
    const login = typeof user.login === "string" ? user.login : "";
    if (login === "") {
      throw new HttpError(
        502,
        "GITHUB_BAD_RESPONSE",
        "GitHub did not return a login for the token.",
      );
    }

    const existing = this.getRow();
    const secret =
      existing !== null
        ? this.secrets.decrypt(existing.webhook_secret_encrypted)
        : randomBytes(32).toString("hex");
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO github
          (id, login, token_encrypted, webhook_secret_encrypted, created_at,
           updated_at, last_sync_at, last_sync_error)
         VALUES (1, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(id) DO UPDATE SET
           login = excluded.login,
           token_encrypted = excluded.token_encrypted,
           webhook_secret_encrypted = excluded.webhook_secret_encrypted,
           updated_at = excluded.updated_at,
           last_sync_at = NULL,
           last_sync_error = NULL`,
      )
      .run(
        login,
        this.secrets.encrypt(token),
        this.secrets.encrypt(secret),
        now,
        now,
      );
    this.log(`[github] connected as ${login}`);

    await this.trySync();
    return this.status();
  }

  async disconnect(): Promise<GitHubStatus> {
    const row = this.getRow();
    if (row) {
      let token: string | null = null;
      try {
        token = this.secrets.decrypt(row.token_encrypted);
      } catch (error) {
        this.log(
          `[github] could not read the stored token: ${errorMessage(error)}`,
        );
      }
      if (token !== null) {
        for (const webhook of this.listWebhookRows()) {
          try {
            await this.deleteRemoteHook(token, webhook.repo, webhook.hookId);
          } catch (error) {
            this.log(
              `[github] could not delete webhook ${webhook.hookId} for ${webhook.repo}: ${errorMessage(error)}`,
            );
          }
        }
      }
      this.db.query("DELETE FROM github_webhooks").run();
      this.db.query("DELETE FROM github WHERE id = 1").run();
    }
    return this.status();
  }

  async sync(): Promise<GitHubStatus> {
    const row = this.getRow();
    if (!row) {
      throw new HttpError(409, "GITHUB_NOT_CONNECTED", "Connect GitHub first.");
    }
    await this.syncRow(row);
    return this.status();
  }

  async trySync(): Promise<void> {
    const row = this.getRow();
    if (!row) return;
    try {
      await this.syncRow(row);
    } catch {
      // syncRow stores the error
    }
  }

  async afterAppDeleted(app: App): Promise<void> {
    const row = this.getRow();
    const webhook = this.getWebhookRow(app.id);
    if (row !== null && webhook !== null) {
      try {
        const token = this.secrets.decrypt(row.token_encrypted);
        await this.removeWebhook(
          token,
          app.id,
          githubRepoFor(app.repoUrl),
          this.webhookUrl() ?? undefined,
        );
        return;
      } catch (error) {
        this.setSyncError(errorMessage(error));
      }
    }
    this.db.query("DELETE FROM github_webhooks WHERE app_id = ?").run(app.id);
  }

  webhookSecret(): string | null {
    const row = this.getRow();
    if (!row) return null;
    try {
      return this.secrets.decrypt(row.webhook_secret_encrypted);
    } catch {
      return null;
    }
  }

  /** The stored token, for services that fetch private repository archives. */
  accessToken(): string | null {
    const row = this.getRow();
    if (!row) return null;
    try {
      return this.secrets.decrypt(row.token_encrypted);
    } catch {
      return null;
    }
  }

  private async syncRow(row: GitHubRow): Promise<void> {
    try {
      const url = this.webhookUrl();
      if (url === null) {
        throw new HttpError(
          409,
          "WEBHOOK_URL_UNAVAILABLE",
          "Connect Cloudflare first so GitHub can send webhooks to hooks.<zone>.",
        );
      }
      const token = this.secrets.decrypt(row.token_encrypted);
      const secret = this.secrets.decrypt(row.webhook_secret_encrypted);

      const apps = this.apps.list();
      const appIds = new Set(apps.map((app) => app.id));
      for (const webhook of this.listWebhookRows()) {
        if (appIds.has(webhook.appId)) continue;
        try {
          await this.deleteRemoteHook(token, webhook.repo, webhook.hookId);
        } catch (error) {
          if (!(
            error instanceof GitHubApiError && error.githubStatus === 404
          )) {
            this.log(
              `[github] could not delete webhook ${webhook.hookId} for ${webhook.repo}: ${errorMessage(error)}`,
            );
          }
        }
        this.db
          .query("DELETE FROM github_webhooks WHERE app_id = ?")
          .run(webhook.appId);
      }

      await Promise.all(
        apps.map(async (app) => {
          const repo = githubRepoFor(app.repoUrl);
          if (app.deployMode !== "push") {
            await this.removeWebhook(token, app.id, repo, url);
            return;
          }
          if (repo === null) return;
          await this.ensureWebhook(token, secret, url, app.id, repo);
        }),
      );

      const now = nowIso();
      this.db
        .query(
          `UPDATE github
           SET last_sync_at = ?, last_sync_error = NULL, updated_at = ?
           WHERE id = 1`,
        )
        .run(now, now);
    } catch (error) {
      this.setSyncError(errorMessage(error));
      throw error;
    }
  }

  private async ensureWebhook(
    token: string,
    secret: string,
    url: string,
    appId: string,
    repo: string,
  ): Promise<void> {
    const payload = JSON.stringify({
      name: "web",
      active: true,
      events: ["push"],
      config: {
        url,
        content_type: "json",
        secret,
        insecure_ssl: "0",
      },
    });
    const repoPath = encodeRepo(repo);

    const existing = this.getWebhookRow(appId);
    if (existing !== null && existing.repo === repo) {
      try {
        await this.ghFetch(
          token,
          `/repos/${repoPath}/hooks/${existing.hook_id}`,
          { method: "PATCH", body: payload },
          `Could not update the webhook for ${repo}`,
        );
        this.upsertWebhook(appId, repo, existing.hook_id, url);
        return;
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.githubStatus === 404)) {
          throw error;
        }
        this.db
          .query("DELETE FROM github_webhooks WHERE app_id = ?")
          .run(appId);
      }
    } else if (existing !== null) {
      await this.removeWebhook(token, appId, repo, url);
    }

    const hooks = await this.ghFetch<GitHubHook[]>(
      token,
      `/repos/${repoPath}/hooks?per_page=100`,
      {},
      `Could not list the webhooks for ${repo}`,
    );
    const match = Array.isArray(hooks)
      ? hooks.find((hook) => hook.config?.url === url)
      : undefined;
    if (match !== undefined && typeof match.id === "number") {
      await this.ghFetch(
        token,
        `/repos/${repoPath}/hooks/${match.id}`,
        { method: "PATCH", body: payload },
        `Could not update the webhook for ${repo}`,
      );
      this.upsertWebhook(appId, repo, match.id, url);
      return;
    }

    const created = await this.ghFetch<GitHubHook>(
      token,
      `/repos/${repoPath}/hooks`,
      { method: "POST", body: payload },
      `Could not create the webhook for ${repo}`,
    );
    if (typeof created?.id !== "number") {
      throw new HttpError(
        502,
        "GITHUB_BAD_RESPONSE",
        "GitHub did not return a webhook id.",
      );
    }
    this.upsertWebhook(appId, repo, created.id, url);
  }

  private async removeWebhook(
    token: string,
    appId: string,
    repo: string | null,
    url?: string,
  ): Promise<void> {
    const existing = this.getWebhookRow(appId);
    if (existing !== null) {
      try {
        await this.deleteRemoteHook(token, existing.repo, existing.hook_id);
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.githubStatus === 404)) {
          throw error;
        }
      }
      this.db.query("DELETE FROM github_webhooks WHERE app_id = ?").run(appId);
    }
    if (repo === null || url === undefined) return;
    await this.removeRemoteHooksAt(token, repo, url);
  }

  private async removeRemoteHooksAt(
    token: string,
    repo: string,
    url: string,
  ): Promise<void> {
    try {
      const hooks = await this.ghFetch<GitHubHook[]>(
        token,
        `/repos/${encodeRepo(repo)}/hooks?per_page=100`,
        {},
        `Could not list the webhooks for ${repo}`,
      );
      if (!Array.isArray(hooks)) return;
      for (const hook of hooks) {
        if (hook.config?.url !== url || typeof hook.id !== "number") continue;
        await this.deleteRemoteHook(token, repo, hook.id);
      }
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.githubStatus === 404)) {
        this.log(
          `[github] could not clean up webhooks for ${repo}: ${errorMessage(error)}`,
        );
      }
    }
  }

  private async deleteRemoteHook(
    token: string,
    repo: string,
    hookId: number,
  ): Promise<void> {
    await this.ghFetch(
      token,
      `/repos/${encodeRepo(repo)}/hooks/${hookId}`,
      { method: "DELETE" },
      `Could not delete the webhook for ${repo}`,
    );
  }

  private async ghFetch<T>(
    token: string,
    path: string,
    init: RequestInit = {},
    context = "GitHub API request",
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/vnd.github+json");
    headers.set("x-github-api-version", "2022-11-28");
    headers.set("user-agent", "Bunstation");
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
      });
    } catch (error) {
      throw new HttpError(
        502,
        "GITHUB_UNREACHABLE",
        `Could not reach the GitHub API: ${errorMessage(error)}`,
      );
    }

    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    if (text.trim() !== "") {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        if (response.ok) {
          throw new HttpError(
            502,
            "GITHUB_BAD_RESPONSE",
            `GitHub API returned ${response.status} without JSON.`,
          );
        }
      }
    }

    if (!response.ok) {
      const detail =
        isRecord(parsed) &&
        typeof parsed.message === "string" &&
        parsed.message.trim() !== ""
          ? parsed.message
          : `GitHub API returned ${response.status}`;
      throw new GitHubApiError(response.status, `${context}: ${detail}`);
    }
    return parsed as T;
  }

  private getRow(): GitHubRow | null {
    return this.db
      .query(`SELECT ${SELECT_COLUMNS} FROM github WHERE id = 1`)
      .get() as GitHubRow | null;
  }

  private getWebhookRow(appId: string): WebhookRow | null {
    return this.db
      .query(`SELECT ${WEBHOOK_COLUMNS} FROM github_webhooks WHERE app_id = ?`)
      .get(appId) as WebhookRow | null;
  }

  private listWebhookRows(): GitHubWebhookInfo[] {
    const rows = this.db
      .query(
        `SELECT w.app_id, w.repo, w.hook_id, w.url, a.name AS app_name
         FROM github_webhooks w
         JOIN apps a ON a.id = w.app_id
         ORDER BY a.name ASC`,
      )
      .all() as Array<{
      app_id: string;
      repo: string;
      hook_id: number;
      url: string;
      app_name: string;
    }>;
    return rows.map((row) => ({
      appId: row.app_id,
      appName: row.app_name,
      repo: row.repo,
      hookId: row.hook_id,
      url: row.url,
    }));
  }

  private upsertWebhook(
    appId: string,
    repo: string,
    hookId: number,
    url: string,
  ): void {
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO github_webhooks
          (app_id, repo, hook_id, url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET
           repo = excluded.repo,
           hook_id = excluded.hook_id,
           url = excluded.url,
           updated_at = excluded.updated_at`,
      )
      .run(appId, repo, hookId, url, now, now);
  }

  private setSyncError(message: string): void {
    this.db
      .query(
        "UPDATE github SET last_sync_error = ?, updated_at = ? WHERE id = 1",
      )
      .run(message, nowIso());
  }
}

export function githubRepoFor(repoUrl: string): string | null {
  const parsed = parseGitHubRepoUrl(repoUrl);
  return parsed === null ? null : `${parsed.owner}/${parsed.repo}`;
}

function encodeRepo(repo: string): string {
  return repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}
