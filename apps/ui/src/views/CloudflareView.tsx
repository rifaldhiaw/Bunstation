import { useState } from "react";
import type { CloudflareStatus } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { CloudflareConnectForm } from "../setup/CloudflareConnectForm.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { environmentTitle, formatTime, hooksHostname } from "../lib/format.ts";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

interface CloudflareViewProps {
  status: CloudflareStatus | null;
  onStatus: (status: CloudflareStatus) => void;
}

export function CloudflareView({ status, onStatus }: CloudflareViewProps) {
  const action = useAsyncAction<"sync" | "disconnect">();
  const { busy } = action;
  const actionError = action.error;
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  async function handleSync(): Promise<void> {
    await action.run("sync", async () => {
      const result = await api.syncCloudflare();
      onStatus(result.cloudflare);
    });
  }

  async function handleDisconnect(): Promise<void> {
    await action.run("disconnect", async () => {
      const result = await api.disconnectCloudflare();
      onStatus(result.cloudflare);
      setDisconnectOpen(false);
    });
  }

  if (status === null) {
    return (
      <div className="flex flex-col">
        <header className="view-head">
          <h1 className="page-title">Cloudflare</h1>
        </header>
        <p className="loading-note">Checking Cloudflare...</p>
      </div>
    );
  }

  if (!status.connected) {
    return (
      <div className="flex flex-col">
        <header className="view-head">
          <h1 className="page-title">Cloudflare</h1>
          <p className="view-sub">
            Route your apps through one Cloudflare Tunnel. Connect a zone once;
            BunStation creates the tunnel, DNS records and ingress for every app
            environment.
          </p>
        </header>

        <CloudflareConnectForm onConnected={onStatus} />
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
    <div className="flex flex-col">
      <header className="view-head">
        <h1 className="page-title">Cloudflare</h1>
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
      {actionError && !disconnectOpen ? (
        <ErrorBanner message={actionError} />
      ) : null}

      <dl className="facts facts-plate grid-cols-4 gap-16 lt-1020:grid-cols-2 lt-520:grid-cols-1">
        <div>
          <dt>Zone</dt>
          <dd className={status.mode === "token" ? "text-ink-2" : "mono"}>
            {status.mode === "token" ? "Token mode" : status.zoneName}
          </dd>
        </div>
        <div>
          <dt>Tunnel</dt>
          <dd className={status.mode === "token" ? "text-ink-2" : "mono"}>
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
        <p className="notice notice--warn mt-16">
          cloudflared is not running
          {status.cloudflaredError ? `: ${status.cloudflaredError}` : "."} Apps
          will not be reachable until it starts. Sync tries to start it again.
        </p>
      ) : null}

      <div className="actions mt-16">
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
            <h2 className="section-title">Hostnames</h2>
            <p className="section-note">
              {status.mode === "token"
                ? "Public hostname rules live on the tunnel in Cloudflare in token mode. Point them at each app environment's 127.0.0.1 port."
                : "Created and kept in sync by BunStation. One hostname per app environment; set its subdomain in the app's Settings, or use @ for the zone root."}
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
                      <span className="mono text-ink-2">{item.target}</span>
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

          <div className="list-card">
            <div className="list-row flex flex-wrap items-center justify-between gap-x-14 gap-y-10">
              <div>
                <p className="text-125 text-ink-3 font-medium">
                  GitHub webhook URL
                </p>
                <p className="mono mt-4 wrap-anywhere text-13 font-medium">
                  {deployEndpoints.webhook}
                </p>
              </div>
              <CopyButton
                value={deployEndpoints.webhook}
                label="Copy webhook URL"
              />
            </div>
            <div className="list-row flex flex-wrap items-center justify-between gap-x-14 gap-y-10">
              <div>
                <p className="text-125 text-ink-3 font-medium">Deploy API</p>
                <p className="mono mt-4 wrap-anywhere text-13 font-medium">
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
