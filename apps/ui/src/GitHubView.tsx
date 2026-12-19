import { useState } from "react";
import type { FormEvent } from "react";
import type { GitHubStatus } from "@bunstation/shared";
import { api } from "./api.ts";
import { ErrorBanner } from "./Banner.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Dialog } from "./Dialog.tsx";
import { errorMessage, formatTime } from "./format.ts";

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
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"connect" | "sync" | "disconnect" | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);

  async function handleConnect(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy !== null) return;
    setBusy("connect");
    setActionError(null);
    try {
      const result = await api.connectGitHub(token.trim());
      onStatus(result.github);
      setToken("");
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function handleSync(): Promise<void> {
    if (busy !== null) return;
    setBusy("sync");
    setActionError(null);
    try {
      const result = await api.syncGitHub();
      onStatus(result.github);
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect(): Promise<void> {
    if (busy !== null) return;
    setBusy("disconnect");
    setDisconnectError(null);
    try {
      const result = await api.disconnectGitHub();
      onStatus(result.github);
      setDisconnectOpen(false);
    } catch (caught) {
      setDisconnectError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  if (status === null) {
    return (
      <div className="github-view">
        <header className="view-head">
          <h1 className="app-title">GitHub</h1>
        </header>
        <p className="loading-note">Checking GitHub...</p>
      </div>
    );
  }

  if (!status.connected) {
    return (
      <div className="github-view">
        <header className="view-head">
          <h1 className="app-title">GitHub</h1>
          <p className="view-sub">
            BunStation creates a push webhook for each app's repository and
            removes it when the app is deleted.
          </p>
        </header>

        {actionError ? <ErrorBanner message={actionError} /> : null}

        <form
          className="connect-panel"
          onSubmit={(event) => void handleConnect(event)}
        >
          <div className="connect-panel__head">
            <div>
              <h2 className="section-title">Connect GitHub</h2>
              <p className="section-note">
                Create a GitHub personal access token that can manage repository
                webhooks. A fine-grained token needs Contents: Read and
                Webhooks: Read and write; a classic token needs{" "}
                <span className="mono">repo</span> and{" "}
                <span className="mono">admin:repo_hook</span>.
              </p>
            </div>
          </div>

          <div className="connect-panel__fields">
            <label className="field">
              <span className="field__label">GitHub token</span>
              <input
                className="field__input"
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="ghp_... or github_pat_..."
                autoComplete="off"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field__hint">
                Stored encrypted on the agent and never shown again.
              </span>
            </label>
          </div>

          <div className="connect-panel__actions">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy !== null}
            >
              {busy === "connect" ? "Connecting..." : "Connect GitHub"}
            </button>
          </div>
        </form>

        {!cloudflareConnected ? (
          <p className="cf-warning">
            Connect Cloudflare first so GitHub can deliver pushes to{" "}
            <span className="mono">hooks.&lt;zone&gt;</span>. You can connect
            GitHub now and sync once Cloudflare is connected.
          </p>
        ) : null}

        <p className="connect-footnote">
          Connecting GitHub creates webhooks for every app already on the
          station, and each app you add later gets one automatically.
        </p>
      </div>
    );
  }

  return (
    <div className="github-view">
      <header className="view-head">
        <h1 className="app-title">GitHub</h1>
        <p className="view-sub">
          Push webhooks for <span className="mono">{status.login}</span>'s app
          repositories, kept in sync by BunStation.
        </p>
      </header>

      {status.lastSyncError ? (
        <ErrorBanner
          message={`GitHub sync: ${status.lastSyncError}`}
          onRetry={() => void handleSync()}
        />
      ) : null}
      {actionError ? <ErrorBanner message={actionError} /> : null}

      <dl className="cloudflare-plate">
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
              <span className="cell-soft">Connect Cloudflare</span>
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
        <p className="cf-warning">
          Connect Cloudflare so GitHub can deliver pushes to{" "}
          <span className="mono">hooks.&lt;zone&gt;</span>; then sync webhooks.
        </p>
      ) : null}

      <div className="cf-actions">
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
            setDisconnectError(null);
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
              One push webhook per app repository, pointing at the deploy API
              hostname and signed with the station's webhook secret.
            </p>
          </div>
        </div>

        {status.webhooks.length === 0 ? (
          <p className="empty-note">
            No webhooks yet. Add an app to create its GitHub webhook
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
                      <span className="mono cell-soft">{webhook.hookId}</span>
                    </td>
                    <td>
                      <span className="mono cell-soft">{webhook.url}</span>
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
            {disconnectError ? (
              <p className="form-error" role="alert">
                {disconnectError}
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
