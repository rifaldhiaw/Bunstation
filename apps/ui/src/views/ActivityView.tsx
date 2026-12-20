import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type {
  AppWithEnvironments,
  Deployment,
  NotificationProvider,
  NotificationStatus,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import {
  deploymentStatusMeta,
  environmentTitle,
  errorMessage,
  formatTime,
  isActiveDeployment,
  shortId,
  triggerLabel,
} from "../lib/format.ts";
import { appHash } from "../lib/route.ts";

interface ActivityViewProps {
  apps: AppWithEnvironments[];
}

export function ActivityView({ apps }: ActivityViewProps) {
  const [deployments, setDeployments] = useState<Deployment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notify, setNotify] = useState<NotificationStatus | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [savingNotify, setSavingNotify] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  const [notifyNote, setNotifyNote] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.activity();
      setDeployments(data.deployments);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    setDeployments(null);
    void load();
  }, [load]);

  useEffect(() => {
    void (async () => {
      try {
        const data = await api.notifications();
        setNotify(data.notifications);
        setWebhookUrl(data.notifications.webhookUrl ?? "");
      } catch (caught) {
        setNotifyError(errorMessage(caught));
      }
    })();
  }, []);

  async function handleSaveNotify(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (savingNotify) return;
    setSavingNotify(true);
    setNotifyError(null);
    setNotifyNote(null);
    const trimmed = webhookUrl.trim();
    try {
      const data = await api.configureNotifications(
        trimmed === "" ? null : trimmed,
      );
      setNotify(data.notifications);
      setWebhookUrl(data.notifications.webhookUrl ?? "");
      setNotifyNote(
        data.notifications.webhookUrl === null ||
          data.notifications.provider === null
          ? "Failed deploy notifications are off."
          : `Failed deploy notifications are on (${providerLabel(data.notifications.provider)}).`,
      );
    } catch (caught) {
      setNotifyError(errorMessage(caught));
    } finally {
      setSavingNotify(false);
    }
  }

  async function handleTestNotify(): Promise<void> {
    if (testingNotify) return;
    setTestingNotify(true);
    setNotifyError(null);
    setNotifyNote(null);
    try {
      await api.testNotification();
      setNotifyNote("Test notification sent to the webhook.");
    } catch (caught) {
      setNotifyError(errorMessage(caught));
    } finally {
      setTestingNotify(false);
    }
  }

  const active =
    deployments?.some((deployment) => isActiveDeployment(deployment.status)) ??
    false;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void load(), 1400);
    return () => window.clearInterval(timer);
  }, [active, load]);

  function appName(appId: string): string {
    return apps.find((app) => app.id === appId)?.name ?? shortId(appId);
  }

  return (
    <div className="flex flex-col">
      <header className="view-head">
        <h1 className="page-title">Activity</h1>
        <p className="view-sub">Every deploy across your apps, newest first.</p>
      </header>

      {error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : null}

      {deployments === null ? (
        <p className="loading-note">Reading deploys...</p>
      ) : deployments.length === 0 ? (
        <p className="empty-note">No deploys yet. Open an app and start one.</p>
      ) : (
        <div className="table-wrap mt-22">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">App</th>
                <th scope="col">Environment</th>
                <th scope="col">Ref and commit</th>
                <th scope="col">Trigger</th>
                <th scope="col">Queued</th>
              </tr>
            </thead>
            <tbody>
              {deployments.map((deployment) => {
                const status = deploymentStatusMeta(deployment.status);
                return (
                  <tr key={deployment.id}>
                    <td>
                      <span className="status-inline">
                        <span
                          className="lamp"
                          data-tone={status.tone}
                          aria-hidden="true"
                        />
                        <span className="status-text" data-tone={status.tone}>
                          {status.label}
                        </span>
                      </span>
                    </td>
                    <td>
                      <a
                        className="link-button"
                        href={appHash(deployment.appId)}
                      >
                        {appName(deployment.appId)}
                      </a>
                    </td>
                    <td>{environmentTitle(deployment.environment)}</td>
                    <td>
                      <span className="cell-stack">
                        <span className="mono text-ink">{deployment.ref}</span>
                        <span className="mono text-ink-2">
                          {deployment.sha}
                        </span>
                      </span>
                    </td>
                    <td>{triggerLabel(deployment.trigger)}</td>
                    <td className="nowrap">
                      {formatTime(deployment.createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <section
        className="sheet-section mt-28 max-w-820"
        aria-labelledby="notify-title"
      >
        <div className="section-head">
          <div>
            <h2 id="notify-title" className="section-title">
              Failed deploy notifications
            </h2>
            <p className="section-note">
              Bunstation POSTs a webhook when a deploy fails. Slack and Discord
              incoming webhook URLs are formatted for chat automatically; leave
              the URL empty to turn notifications off.
              {notify?.provider
                ? ` Current format: ${providerLabel(notify.provider)}.`
                : null}
            </p>
          </div>
        </div>

        {notifyError ? (
          <p className="form-error" role="alert">
            {notifyError}
          </p>
        ) : null}
        {notifyNote ? (
          <p className="env-saved" role="status">
            {notifyNote}
          </p>
        ) : null}

        <form
          className="token-form"
          onSubmit={(event) => void handleSaveNotify(event)}
        >
          <label className="field">
            <span className="field__label">Webhook URL</span>
            <input
              className="field__input mono"
              value={webhookUrl}
              onChange={(event) => setWebhookUrl(event.target.value)}
              placeholder="https://hooks.example.org/bunstation"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="field__hint">
              Slack (<span className="mono">hooks.slack.com</span>) and Discord
              webhook URLs get a short chat message. Other URLs receive JSON
              with <span className="mono">event</span>{" "}
              <span className="mono">deploy.failed</span>,{" "}
              <span className="mono">deploymentId</span>,{" "}
              <span className="mono">appId</span>,{" "}
              <span className="mono">environment</span>,{" "}
              <span className="mono">ref</span>,{" "}
              <span className="mono">sha</span>,{" "}
              <span className="mono">trigger</span> and{" "}
              <span className="mono">error</span>. Delivery failures are logged
              and never fail a deploy.
            </span>
          </label>
          <div className="token-form__action">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={savingNotify}
            >
              {savingNotify ? "Saving..." : "Save webhook"}
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => void handleTestNotify()}
              disabled={
                testingNotify || notify?.webhookUrl === null || notify === null
              }
            >
              {testingNotify ? "Sending..." : "Send test"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function providerLabel(provider: NotificationProvider): string {
  switch (provider) {
    case "slack":
      return "Slack";
    case "discord":
      return "Discord";
    default:
      return "JSON webhook";
  }
}
