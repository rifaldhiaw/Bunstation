import { useState } from "react";
import type { FormEvent } from "react";
import type { CloudflareStatus } from "@bunstation/shared";
import { api } from "./api.ts";
import { ErrorBanner } from "./Banner.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Dialog } from "./Dialog.tsx";
import {
  environmentTitle,
  errorMessage,
  formatTime,
  hooksHostname,
} from "./format.ts";

interface CloudflareViewProps {
  status: CloudflareStatus | null;
  onStatus: (status: CloudflareStatus) => void;
}

export function CloudflareView({ status, onStatus }: CloudflareViewProps) {
  const [connectMode, setConnectMode] = useState<"api" | "token">("api");
  const [apiToken, setApiToken] = useState("");
  const [zoneName, setZoneName] = useState("");
  const [tunnelToken, setTunnelToken] = useState("");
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
      const result =
        connectMode === "token"
          ? await api.connectCloudflareToken(tunnelToken.trim())
          : await api.connectCloudflare(apiToken.trim(), zoneName.trim());
      onStatus(result.cloudflare);
      setApiToken("");
      setTunnelToken("");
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
      const result = await api.syncCloudflare();
      onStatus(result.cloudflare);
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
      const result = await api.disconnectCloudflare();
      onStatus(result.cloudflare);
      setDisconnectOpen(false);
    } catch (caught) {
      setDisconnectError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  if (status === null) {
    return (
      <div className="cloudflare-view">
        <header className="view-head">
          <h1 className="app-title">Cloudflare</h1>
        </header>
        <p className="loading-note">Checking Cloudflare...</p>
      </div>
    );
  }

  if (!status.connected) {
    return (
      <div className="cloudflare-view">
        <header className="view-head">
          <h1 className="app-title">Cloudflare</h1>
          <p className="view-sub">
            Route your apps through one Cloudflare Tunnel. Connect a zone once;
            BunStation creates the tunnel, DNS records and ingress for every app
            environment.
          </p>
        </header>

        {actionError ? <ErrorBanner message={actionError} /> : null}

        <form
          className="connect-panel"
          onSubmit={(event) => void handleConnect(event)}
        >
          <div className="connect-panel__head">
            <div>
              <h2 className="section-title">
                {connectMode === "token"
                  ? "Connect a tunnel token"
                  : "Connect a zone"}
              </h2>
              <p className="section-note">
                {connectMode === "token"
                  ? "Paste the token of a tunnel created in Cloudflare Zero Trust. BunStation runs cloudflared; public hostname rules and DNS stay in Cloudflare."
                  : "Create a Cloudflare API token with Account → Cloudflare Tunnel: Edit, Zone → DNS: Edit and Zone → Zone: Read. The domain's nameservers must already point at Cloudflare."}
              </p>
            </div>
          </div>

          <div
            className="env-tabs"
            role="tablist"
            aria-label="Cloudflare connection mode"
          >
            <button
              type="button"
              role="tab"
              className="env-tab"
              data-active={connectMode === "api"}
              aria-selected={connectMode === "api"}
              onClick={() => {
                setConnectMode("api");
                setActionError(null);
              }}
            >
              Zone and API token
            </button>
            <button
              type="button"
              role="tab"
              className="env-tab"
              data-active={connectMode === "token"}
              aria-selected={connectMode === "token"}
              onClick={() => {
                setConnectMode("token");
                setActionError(null);
              }}
            >
              Tunnel token
            </button>
          </div>

          <div className="connect-panel__fields">
            {connectMode === "token" ? (
              <label className="field">
                <span className="field__label">Tunnel token</span>
                <input
                  className="field__input"
                  type="password"
                  value={tunnelToken}
                  onChange={(event) => setTunnelToken(event.target.value)}
                  placeholder="eyJhIjoi..."
                  autoComplete="off"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  Zero Trust → Networks → Tunnels → Configure → Token. Stored
                  encrypted on the agent and never shown again.
                </span>
              </label>
            ) : (
              <>
                <label className="field">
                  <span className="field__label">Cloudflare API token</span>
                  <input
                    className="field__input"
                    type="password"
                    value={apiToken}
                    onChange={(event) => setApiToken(event.target.value)}
                    placeholder="Paste the API token"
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

                <label className="field">
                  <span className="field__label">Zone name</span>
                  <input
                    className="field__input mono"
                    value={zoneName}
                    onChange={(event) => setZoneName(event.target.value)}
                    placeholder="example.com"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <span className="field__hint">
                    App <span className="mono">api</span> becomes{" "}
                    <span className="mono">api.example.com</span> and{" "}
                    <span className="mono">api-staging.example.com</span>.
                  </span>
                </label>
              </>
            )}
          </div>

          <div className="connect-panel__actions">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy !== null}
            >
              {busy === "connect"
                ? "Connecting..."
                : connectMode === "token"
                  ? "Connect tunnel"
                  : "Connect Cloudflare"}
            </button>
          </div>
        </form>

        <p className="connect-footnote">
          In API mode hostnames stay one level under the zone so Cloudflare's
          Universal SSL covers them. In token mode you add public hostnames on
          the tunnel in Cloudflare, pointing at each app environment's{" "}
          <span className="mono">127.0.0.1:&lt;port&gt;</span>. The management
          dashboard is not exposed; it stays on your SSH tunnel.
        </p>
      </div>
    );
  }

  const deployEndpoints =
    status.zoneName !== null
      ? {
          webhook: `https://${hooksHostname(status.zoneName)}/github`,
          deploy: `https://${hooksHostname(status.zoneName)}/api/v1/deploy`,
        }
      : null;

  return (
    <div className="cloudflare-view">
      <header className="view-head">
        <h1 className="app-title">Cloudflare</h1>
        <p className="view-sub">
          {status.mode === "token" ? (
            <>
              The tunnel runs from a Cloudflare tunnel token; public hostnames
              and DNS live in Cloudflare.
            </>
          ) : (
            <>
              Apps are routed through the BunStation tunnel in{" "}
              <span className="mono">{status.zoneName}</span>.
            </>
          )}
        </p>
      </header>

      {status.lastSyncError ? (
        <ErrorBanner
          message={`Cloudflare sync: ${status.lastSyncError}`}
          onRetry={() => void handleSync()}
        />
      ) : null}
      {actionError ? <ErrorBanner message={actionError} /> : null}

      <dl className="cloudflare-plate">
        <div>
          <dt>Zone</dt>
          <dd className={status.mode === "token" ? "cell-soft" : "mono"}>
            {status.mode === "token" ? "Token mode" : status.zoneName}
          </dd>
        </div>
        <div>
          <dt>Tunnel</dt>
          <dd className={status.mode === "token" ? "cell-soft" : "mono"}>
            {status.mode === "token" ? "Cloudflare-managed" : status.tunnelName}
          </dd>
        </div>
        <div>
          <dt>Connector</dt>
          <dd>
            <span className="status-inline">
              <span
                className="lamp"
                data-tone={status.cloudflaredRunning ? "live" : "failed"}
                aria-hidden="true"
              />
              <span
                className="status-text"
                data-tone={status.cloudflaredRunning ? "live" : "failed"}
              >
                {status.cloudflaredRunning ? "Running" : "Not running"}
              </span>
            </span>
          </dd>
        </div>
        <div>
          <dt>Last sync</dt>
          <dd>{status.lastSyncAt ? formatTime(status.lastSyncAt) : "Never"}</dd>
        </div>
      </dl>

      {!status.cloudflaredRunning ? (
        <p className="cf-warning">
          cloudflared is not running
          {status.cloudflaredError ? `: ${status.cloudflaredError}` : "."} Apps
          will not be reachable until it starts. Sync tries to start it again.
        </p>
      ) : null}

      <div className="cf-actions">
        <button
          type="button"
          className="btn btn--quiet"
          onClick={() => void handleSync()}
          disabled={busy !== null}
        >
          {busy === "sync" ? "Syncing..." : "Sync DNS and tunnel"}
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
            <h2 className="section-title">Hostnames</h2>
            <p className="section-note">
              {status.mode === "token"
                ? "Public hostname rules live on the tunnel in Cloudflare in token mode. Point them at each app environment's 127.0.0.1 port."
                : "Created and kept in sync by BunStation. One hostname per app environment, one level under the zone."}
            </p>
          </div>
        </div>

        {status.hostnames.length === 0 ? (
          <p className="empty-note">
            {status.mode === "token"
              ? "Hostname rules are managed in Cloudflare's tunnel configuration in token mode."
              : "Add an app to get its staging and production hostnames."}
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">App</th>
                  <th scope="col">Environment</th>
                  <th scope="col">Hostname</th>
                  <th scope="col">Local target</th>
                  <th scope="col" className="cell-actions">
                    Copy
                  </th>
                </tr>
              </thead>
              <tbody>
                {status.hostnames.map((item) => (
                  <tr key={`${item.appId}:${item.environment}`}>
                    <td>{item.appName}</td>
                    <td>{environmentTitle(item.environment)}</td>
                    <td>
                      <a
                        className="hostname-link mono"
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {item.hostname}
                      </a>
                    </td>
                    <td>
                      <span className="mono cell-soft">{item.target}</span>
                    </td>
                    <td className="cell-actions">
                      <CopyButton value={item.url} label="Copy URL" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {deployEndpoints ? (
        <section className="sheet-section">
          <div className="section-head">
            <div>
              <h2 className="section-title">Deploy ingress</h2>
              <p className="section-note">
                GitHub push events and CI deploy calls share one hostname on the
                same tunnel, routed to the deploy API port. Connect GitHub in
                the dashboard to create app webhooks automatically, or add one
                by hand with{" "}
                <span className="mono">BUNSTATION_WEBHOOK_SECRET</span> as its
                secret.
              </p>
            </div>
          </div>

          <div className="endpoint-plate">
            <div className="endpoint-row">
              <div>
                <p className="endpoint-row__label">GitHub webhook URL</p>
                <p className="endpoint-row__value mono">
                  {deployEndpoints.webhook}
                </p>
              </div>
              <CopyButton
                value={deployEndpoints.webhook}
                label="Copy webhook URL"
              />
            </div>
            <div className="endpoint-row">
              <div>
                <p className="endpoint-row__label">Deploy API</p>
                <p className="endpoint-row__value mono">
                  {deployEndpoints.deploy}
                </p>
              </div>
              <CopyButton
                value={deployEndpoints.deploy}
                label="Copy deploy URL"
              />
            </div>
          </div>
        </section>
      ) : null}

      <Dialog
        open={disconnectOpen}
        onClose={() => {
          if (busy !== "disconnect") setDisconnectOpen(false);
        }}
        labelledBy="disconnect-cloudflare-title"
      >
        <div className="dialog-form">
          <header className="dialog-head">
            <h2 id="disconnect-cloudflare-title" className="dialog-title">
              Disconnect Cloudflare?
            </h2>
            <p className="dialog-note">
              BunStation stops cloudflared and forgets the stored credentials.
              The tunnel and DNS records stay in Cloudflare.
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
