import { useState } from "react";
import type { GitHubStatus } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { formatTime } from "../lib/format.ts";
import { GitHubConnectForm } from "../setup/GitHubConnectForm.tsx";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

interface GitHubViewProps {
  status: GitHubStatus | null;
  cloudflareConnected: boolean;
  onStatus: (status: GitHubStatus) => void;
}

export function GitHubView({
  status,
  cloudflareConnected,
  onStatus,
}: GitHubViewProps) {
  const action = useAsyncAction<"sync" | "disconnect">();
  const { busy } = action;
  const actionError = action.error;
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  async function handleSync(): Promise<void> {
    await action.run("sync", async () => {
      const result = await api.syncGitHub();
      onStatus(result.github);
    });
  }

  async function handleDisconnect(): Promise<void> {
    await action.run("disconnect", async () => {
      const result = await api.disconnectGitHub();
      onStatus(result.github);
      setDisconnectOpen(false);
    });
  }

  if (status === null) {
    return (
      <div className="flex flex-col">
        <header className="view-head">
          <h1 className="page-title">GitHub</h1>
        </header>
        <p className="loading-note">Checking GitHub...</p>
      </div>
    );
  }

  if (!status.connected) {
    return (
      <div className="flex flex-col">
        <header className="view-head">
          <h1 className="page-title">GitHub</h1>
          <p className="view-sub">
            BunStation creates a push webhook for each app set to deploy on push
            and removes it when the app is deleted or switched to CI.
          </p>
        </header>

        <GitHubConnectForm onConnected={onStatus} />

        {!cloudflareConnected ? (
          <p className="notice notice--warn mt-16">
            Connect Cloudflare first so GitHub can deliver pushes to{" "}
            <span className="mono">hooks.&lt;zone&gt;</span>. You can connect
            GitHub now and sync once Cloudflare is connected.
          </p>
        ) : null}

        <p className="body-note mt-14">
          Connecting GitHub creates webhooks for apps set to deploy on push, and
          each push app you add later gets one automatically. Apps set to deploy
          from CI use deploy tokens instead.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <header className="view-head">
        <h1 className="page-title">GitHub</h1>
        <p className="view-sub">
          Push webhooks for <span className="mono">{status.login}</span>'s app
          repositories set to deploy on push, kept in sync by BunStation.
        </p>
      </header>

      {status.lastSyncError ? (
        <ErrorBanner
          message={`GitHub sync: ${status.lastSyncError}`}
          onRetry={() => void handleSync()}
        />
      ) : null}
      {actionError && !disconnectOpen ? (
        <ErrorBanner message={actionError} />
      ) : null}

      <dl className="facts facts-plate grid-cols-4 gap-16 lt-1020:grid-cols-2 lt-520:grid-cols-1">
        <div>
          <dt>Account</dt>
          <dd className="mono">{status.login}</dd>
        </div>
        <div>
          <dt>Webhook URL</dt>
          <dd>
            {status.webhookUrl ? (
              <span className="mono">{status.webhookUrl}</span>
            ) : (
              <span className="text-ink-2">Connect Cloudflare</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Webhooks</dt>
          <dd>{status.webhooks.length}</dd>
        </div>
        <div>
          <dt>Last sync</dt>
          <dd>{status.lastSyncAt ? formatTime(status.lastSyncAt) : "Never"}</dd>
        </div>
      </dl>

      {status.webhookUrl === null ? (
        <p className="notice notice--warn mt-16">
          Connect Cloudflare so GitHub can deliver pushes to{" "}
          <span className="mono">hooks.&lt;zone&gt;</span>; then sync webhooks.
        </p>
      ) : null}

      <div className="actions mt-16">
        <button
          type="button"
          className="btn btn--quiet"
          onClick={() => void handleSync()}
          disabled={busy !== null}
        >
          {busy === "sync" ? "Syncing..." : "Sync webhooks"}
        </button>
        <button
          type="button"
          className="btn btn--quiet btn--danger-text"
          onClick={() => {
            action.clear();
            setDisconnectOpen(true);
          }}
          disabled={busy !== null}
        >
          Disconnect
        </button>
      </div>

      <section className="sheet-section">
        <div className="section-head">
          <div>
            <h2 className="section-title">Webhooks</h2>
            <p className="section-note">
              One push webhook per app set to deploy on push, pointing at the
              deploy API hostname and signed with the station's webhook secret.
            </p>
          </div>
        </div>

        {status.webhooks.length === 0 ? (
          <p className="empty-note">
            No webhooks yet. Apps set to deploy on push get a GitHub webhook
            automatically.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">App</th>
                  <th scope="col">Repository</th>
                  <th scope="col">Hook</th>
                  <th scope="col">URL</th>
                  <th scope="col" className="cell-actions">
                    Copy
                  </th>
                </tr>
              </thead>
              <tbody>
                {status.webhooks.map((webhook) => (
                  <tr key={webhook.appId}>
                    <td>{webhook.appName}</td>
                    <td>
                      <span className="mono">{webhook.repo}</span>
                    </td>
                    <td>
                      <span className="mono text-ink-2">{webhook.hookId}</span>
                    </td>
                    <td>
                      <span className="mono text-ink-2">{webhook.url}</span>
                    </td>
                    <td className="cell-actions">
                      <CopyButton
                        value={webhook.url}
                        label="Copy webhook URL"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog
        open={disconnectOpen}
        onClose={() => {
          if (busy !== "disconnect") setDisconnectOpen(false);
        }}
        labelledBy="disconnect-github-title"
      >
        <div className="dialog-form">
          <header className="dialog-head">
            <h2 id="disconnect-github-title" className="dialog-title">
              Disconnect GitHub?
            </h2>
            <p className="dialog-note">
              BunStation removes the webhooks it created for your apps and
              forgets the GitHub token. Apps and Cloudflare stay as they are.
            </p>
          </header>

          <div className="dialog-body">
            {actionError ? (
              <p className="form-error" role="alert">
                {actionError}
              </p>
            ) : null}
          </div>

          <footer className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => setDisconnectOpen(false)}
              disabled={busy === "disconnect"}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void handleDisconnect()}
              disabled={busy === "disconnect"}
            >
              {busy === "disconnect" ? "Disconnecting..." : "Disconnect"}
            </button>
          </footer>
        </div>
      </Dialog>
    </div>
  );
}
