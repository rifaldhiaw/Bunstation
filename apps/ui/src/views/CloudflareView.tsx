import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { CloudflareStatus } from "@bunstation/shared";
import { ApiError, api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { CloudflareConnectForm } from "../setup/CloudflareConnectForm.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import {
  APEX_SUBDOMAIN,
  DASHBOARD_LABEL,
  dashboardHostname,
  environmentTitle,
  errorMessage,
  formatTime,
  hooksHostname,
} from "../lib/format.ts";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

interface CloudflareViewProps {
  status: CloudflareStatus | null;
  onStatus: (status: CloudflareStatus) => void;
}

interface DashboardError {
  code: string;
  message: string;
  enabling: boolean;
}

function normalizeHostnameDraft(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

export function CloudflareView({ status, onStatus }: CloudflareViewProps) {
  const action = useAsyncAction<"sync" | "disconnect">();
  const { busy } = action;
  const actionError = action.error;
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const [dashboardError, setDashboardError] = useState<DashboardError | null>(
    null,
  );
  const [disableDashboardOpen, setDisableDashboardOpen] = useState(false);
  const [hostnameEditing, setHostnameEditing] = useState(false);
  const [hostnameDraft, setHostnameDraft] = useState("");
  const [hostnameBusy, setHostnameBusy] = useState(false);
  const [hostnameError, setHostnameError] = useState<string | null>(null);
  const [hostnameSaved, setHostnameSaved] = useState<string | null>(null);
  const hostnameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hostnameEditing) hostnameInputRef.current?.focus();
  }, [hostnameEditing]);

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
      setDashboardError(null);
      setHostnameEditing(false);
      setHostnameError(null);
      setHostnameSaved(null);
    });
  }

  async function handleDashboardAccess(enabled: boolean): Promise<void> {
    if (dashboardBusy) return;
    setDashboardBusy(true);
    setDashboardError(null);
    setHostnameSaved(null);
    try {
      const result = await api.setCloudflareDashboardAccess(enabled);
      onStatus(result.cloudflare);
      setDisableDashboardOpen(false);
    } catch (caught) {
      setDashboardError({
        code: caught instanceof ApiError ? caught.code : "ERROR",
        message: errorMessage(caught),
        enabling: enabled,
      });
    } finally {
      setDashboardBusy(false);
    }
  }

  function openHostnameEdit(): void {
    setHostnameDraft(status?.dashboardAccess.subdomain ?? "");
    setHostnameError(null);
    setHostnameSaved(null);
    setDashboardError(null);
    setHostnameEditing(true);
  }

  function cancelHostnameEdit(): void {
    if (hostnameBusy) return;
    setHostnameEditing(false);
    setHostnameError(null);
  }

  async function handleHostnameSave(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (hostnameBusy) return;
    setHostnameBusy(true);
    setHostnameError(null);
    setHostnameSaved(null);
    try {
      const result = await api.setCloudflareDashboardSubdomain(
        normalizeHostnameDraft(hostnameDraft),
      );
      onStatus(result.cloudflare);
      setHostnameEditing(false);
      const hostname = result.cloudflare.dashboardAccess.hostname;
      setHostnameSaved(
        hostname !== null
          ? `Dashboard hostname saved: ${hostname}.`
          : "Dashboard hostname saved.",
      );
    } catch (caught) {
      setHostnameError(errorMessage(caught));
    } finally {
      setHostnameBusy(false);
    }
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

      <section className="sheet-section">
        <div className="section-head">
          <div>
            <h2 className="section-title">Dashboard access</h2>
            <p className="section-note">
              {status.mode === "token" ? (
                <>
                  Optional, off by default: the SSH tunnel always works.
                  Dashboard access needs the Zone and API token connection; in
                  tunnel-token mode, add a public hostname on the tunnel
                  pointing at <span className="mono">127.0.0.1:7777</span>{" "}
                  yourself.
                </>
              ) : status.dashboardAccess.enabled ? (
                <>
                  Open the dashboard from any browser at{" "}
                  <span className="mono">
                    {status.dashboardAccess.hostname}
                  </span>
                  , behind Cloudflare Access: only members of your Cloudflare
                  account can sign in. The SSH tunnel keeps working.
                </>
              ) : (
                <>
                  Optional, off by default: the SSH tunnel always works. Turn
                  this on to open the dashboard from any browser at{" "}
                  <span className="mono">
                    {status.dashboardAccess.hostname}
                  </span>
                  , behind Cloudflare Access, where only members of your
                  Cloudflare account can sign in.
                </>
              )}
            </p>
          </div>
          {status.mode === "api" && status.dashboardAccess.enabled ? (
            <span className="status-inline">
              <span className="lamp" data-tone="live" aria-hidden="true" />
              <span className="status-text" data-tone="live">
                Protected by Access
              </span>
            </span>
          ) : null}
        </div>

        {status.mode === "api" &&
        dashboardError !== null &&
        !disableDashboardOpen ? (
          dashboardError.code === "CLOUDFLARE_ACCESS_SETUP" ? (
            <div className="notice notice--warn">
              <p>{dashboardError.message}</p>
              <div className="actions mt-10">
                <a
                  className="btn btn--quiet btn--small"
                  href="https://one.dash.cloudflare.com"
                  target="_blank"
                  rel="noreferrer"
                >
                  Open Cloudflare Zero Trust
                </a>
                <button
                  type="button"
                  className="btn btn--quiet btn--small"
                  onClick={() =>
                    void handleDashboardAccess(dashboardError.enabling)
                  }
                  disabled={dashboardBusy}
                >
                  Try again
                </button>
              </div>
            </div>
          ) : (
            <ErrorBanner message={dashboardError.message} />
          )
        ) : null}

        {status.mode === "api" && hostnameSaved !== null && !hostnameEditing ? (
          <p className="env-saved" role="status">
            {hostnameSaved}
          </p>
        ) : null}

        {status.mode === "api" &&
        hostnameEditing &&
        status.zoneName !== null ? (
          <form
            className="card p-18 px-20 pb-20"
            onSubmit={(event) => void handleHostnameSave(event)}
          >
            <label className="field">
              <span className="field__label">Dashboard hostname</span>
              <input
                ref={hostnameInputRef}
                className="field__input mono"
                value={hostnameDraft}
                onChange={(event) => {
                  setHostnameDraft(event.target.value);
                  setHostnameError(null);
                }}
                placeholder={DASHBOARD_LABEL}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field__hint">
                Leave empty for <span className="mono">{DASHBOARD_LABEL}</span>,
                or use <span className="mono">{APEX_SUBDOMAIN}</span> for the
                zone root. The dashboard is served at{" "}
                <span className="mono">
                  {dashboardHostname(
                    status.zoneName,
                    normalizeHostnameDraft(hostnameDraft),
                  )}
                </span>
                {status.dashboardAccess.enabled
                  ? "; saving moves the Access application and drops the old hostname."
                  : "."}
              </span>
            </label>

            {hostnameError !== null ? (
              <p className="form-error" role="alert">
                {hostnameError}
              </p>
            ) : null}

            <div className="actions mt-16">
              <button
                type="submit"
                className="btn btn--primary"
                disabled={hostnameBusy}
              >
                {hostnameBusy ? "Saving..." : "Save hostname"}
              </button>
              <button
                type="button"
                className="btn btn--quiet"
                onClick={cancelHostnameEdit}
                disabled={hostnameBusy}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : status.mode === "api" ? (
          status.dashboardAccess.enabled &&
          status.dashboardAccess.url !== null ? (
            <div className="list-card">
              <div className="list-row flex flex-wrap items-center justify-between gap-x-14 gap-y-10">
                <div>
                  <p className="text-125 text-ink-3 font-medium">
                    Dashboard URL
                  </p>
                  <p className="mono mt-4 wrap-anywhere text-13 font-medium">
                    <a
                      className="hostname-link"
                      href={status.dashboardAccess.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {status.dashboardAccess.hostname}
                    </a>
                  </p>
                </div>
                <div className="flex items-center gap-10">
                  <CopyButton
                    value={status.dashboardAccess.url}
                    label="Copy URL"
                  />
                  <a
                    className="btn btn--quiet btn--small"
                    href={status.dashboardAccess.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open
                  </a>
                </div>
              </div>
              <div className="list-row flex flex-wrap items-center justify-between gap-x-14 gap-y-10">
                <p className="body-note">
                  Cloudflare Access application{" "}
                  <span className="mono">Bunstation dashboard</span>: account
                  members only, 24 hour sessions.
                </p>
                <div className="flex flex-wrap items-center gap-10">
                  <button
                    type="button"
                    className="btn btn--quiet btn--small"
                    onClick={openHostnameEdit}
                    disabled={dashboardBusy}
                  >
                    Edit hostname
                  </button>
                  <button
                    type="button"
                    className="btn btn--quiet btn--danger-text btn--small"
                    onClick={() => {
                      setDashboardError(null);
                      setDisableDashboardOpen(true);
                    }}
                    disabled={dashboardBusy}
                  >
                    Turn off
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="list-card">
                <div className="list-row flex flex-wrap items-center justify-between gap-x-14 gap-y-10">
                  <div>
                    <p className="text-125 text-ink-3 font-medium">
                      Dashboard URL
                    </p>
                    <p className="mono mt-4 wrap-anywhere text-13 font-medium text-ink-2">
                      {status.dashboardAccess.hostname}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-10">
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={openHostnameEdit}
                      disabled={dashboardBusy}
                    >
                      Edit hostname
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary btn--small"
                      onClick={() => void handleDashboardAccess(true)}
                      disabled={dashboardBusy}
                    >
                      {dashboardBusy
                        ? "Turning on..."
                        : "Enable dashboard access"}
                    </button>
                  </div>
                </div>
              </div>
              {dashboardError?.code === "CLOUDFLARE_ACCESS_SETUP" ? null : (
                <p className="hint mt-10">
                  First time on an account: open{" "}
                  <a
                    href="https://one.dash.cloudflare.com"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Cloudflare Zero Trust
                  </a>{" "}
                  once to accept the free plan, and make sure the API token has
                  an Account policy with{" "}
                  <span className="mono">Access: Apps and Policies: Edit</span>.
                </p>
              )}
            </>
          )
        ) : null}
      </section>

      <Dialog
        open={disableDashboardOpen}
        onClose={() => {
          if (dashboardBusy) return;
          setDisableDashboardOpen(false);
          setDashboardError(null);
        }}
        labelledBy="dashboard-access-off-title"
      >
        <div className="dialog-form">
          <header className="dialog-head">
            <h2 id="dashboard-access-off-title" className="dialog-title">
              Turn off dashboard access?
            </h2>
            <p className="dialog-note">
              BunStation removes{" "}
              <span className="mono">{status.dashboardAccess.hostname}</span>{" "}
              from the tunnel and its DNS record, and deletes the Cloudflare
              Access application. The dashboard stays reachable through your SSH
              tunnel.
            </p>
          </header>

          <div className="dialog-body">
            {dashboardError !== null ? (
              <p className="form-error" role="alert">
                {dashboardError.message}
              </p>
            ) : null}
          </div>

          <footer className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setDisableDashboardOpen(false);
                setDashboardError(null);
              }}
              disabled={dashboardBusy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void handleDashboardAccess(false)}
              disabled={dashboardBusy}
            >
              {dashboardBusy ? "Turning off..." : "Turn off"}
            </button>
          </footer>
        </div>
      </Dialog>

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
              The tunnel and DNS records stay in Cloudflare
              {status.dashboardAccess.enabled
                ? ", and its dashboard Access application is removed."
                : "."}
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
