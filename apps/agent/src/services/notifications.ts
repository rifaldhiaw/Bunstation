import type { Database } from "bun:sqlite";
import type { Deployment, NotificationStatus } from "@bunstation/shared";
import { badRequest, HttpError } from "../lib/errors.ts";
import { asRecord } from "../lib/validation.ts";

const WEBHOOK_KEY = "notify_webhook_url";

export interface NotificationsServiceOptions {
  fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
  timeoutMs?: number;
}

interface SendResult {
  ok: boolean;
  error: string;
}

export class NotificationsService {
  private readonly fetchFn: (
    input: string | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  private readonly log: (line: string) => void;
  private readonly timeoutMs: number;

  constructor(
    private readonly db: Database,
    options: NotificationsServiceOptions = {},
  ) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.log = options.log ?? ((line: string) => console.log(line));
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  status(): NotificationStatus {
    return { webhookUrl: this.webhookUrl() };
  }

  configure(input: unknown): NotificationStatus {
    const record = asRecord(input);
    const raw = record.webhookUrl;
    let url: string | null;
    if (raw === null || raw === undefined) {
      url = null;
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      url = trimmed === "" ? null : trimmed;
    } else {
      throw badRequest(
        "webhookUrl must be an http(s) URL or null",
        "INVALID_NOTIFICATION_URL",
      );
    }

    if (url !== null) {
      if (url.length > 2048) {
        throw badRequest("webhookUrl is too long", "INVALID_NOTIFICATION_URL");
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw badRequest(
          "webhookUrl must be an http(s) URL or null",
          "INVALID_NOTIFICATION_URL",
        );
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw badRequest(
          "webhookUrl must be an http(s) URL or null",
          "INVALID_NOTIFICATION_URL",
        );
      }
    }

    if (url === null) {
      this.db.query("DELETE FROM settings WHERE key = ?").run(WEBHOOK_KEY);
    } else {
      this.db
        .query(
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(WEBHOOK_KEY, url);
    }
    return this.status();
  }

  async notifyDeployFailed(deployment: Deployment): Promise<void> {
    const url = this.webhookUrl();
    if (url === null) return;
    const result = await this.send(url, {
      event: "deploy.failed",
      deploymentId: deployment.id,
      appId: deployment.appId,
      environment: deployment.environment,
      ref: deployment.ref,
      sha: deployment.sha,
      trigger: deployment.trigger,
      error: deployment.error,
      startedAt: deployment.startedAt,
      finishedAt: deployment.finishedAt,
      sentAt: new Date().toISOString(),
    });
    if (!result.ok) {
      this.log(
        `NOTIFICATIONS: failed to send deploy ${deployment.id} to ${url}: ${result.error}`,
      );
    }
  }

  async test(): Promise<{ ok: boolean }> {
    const url = this.webhookUrl();
    if (url === null) {
      throw new HttpError(
        409,
        "NOTIFICATIONS_NOT_CONFIGURED",
        "Set a notification webhook URL first.",
      );
    }
    const result = await this.send(url, {
      event: "test",
      message: "Bunstation notification test",
      sentAt: new Date().toISOString(),
    });
    if (!result.ok) {
      throw new HttpError(502, "NOTIFICATION_FAILED", result.error);
    }
    return { ok: true };
  }

  private webhookUrl(): string | null {
    const row = this.db
      .query("SELECT value FROM settings WHERE key = ?")
      .get(WEBHOOK_KEY) as { value: string } | null;
    return row?.value ?? null;
  }

  private async send(
    url: string,
    payload: Record<string, unknown>,
  ): Promise<SendResult> {
    try {
      const response = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}` };
      }
      return { ok: true, error: "" };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
