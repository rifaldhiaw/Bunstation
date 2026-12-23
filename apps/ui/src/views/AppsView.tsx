import { useCallback, useEffect, useState } from "react";
import {
  ENVIRONMENT_NAMES,
  type AppWithEnvironments,
  type CloudflareStatus,
  type Environment,
  type GitHubStatus,
  type UpdateStatus,
} from "@bunstation/shared";
import { api, type Meta } from "../lib/api.ts";
import {
  deploymentStatusMeta,
  errorMessage,
  publicHostname,
  shortId,
} from "../lib/format.ts";
import { Dialog } from "../components/Dialog.tsx";
import { EyeIcon, GlobeIcon } from "../components/icons.tsx";
import { appHash } from "../lib/route.ts";
import { SetupGuide } from "../setup/SetupGuide.tsx";

const SETUP_SKIPPED_KEY = "bunstation.setup.skipped";
const UPGRADE_TIMEOUT_MS = 240_000;

interface AppsViewProps {
  apps: AppWithEnvironments[];
  meta: Meta | null;
  cloudflare: CloudflareStatus | null;
  github: GitHubStatus | null;
  onCloudflareStatus: (status: CloudflareStatus) => void;
  onGithubStatus: (status: GitHubStatus) => void;
  onNewApp: () => void;
}

export function AppsView({
  apps,
  meta,
  cloudflare,
  github,
  onCloudflareStatus,
  onGithubStatus,
  onNewApp,
}: AppsViewProps) {
  const [setupSkipped, setSetupSkipped] = useState<boolean>(() =>
    readSetupSkipped(),
  );
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeFrom, setUpgradeFrom] = useState<string | null>(null);
  const [startingUpgrade, setStartingUpgrade] = useState(false);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const [updateNote, setUpdateNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .updateStatus()
      .then((data) => {
        if (cancelled) return;
        setUpdate(data.update);
        if (data.update.upgrading && meta !== null) {
          setUpgradeFrom(meta.version);
          setUpgrading(true);
        }
      })
      .catch(() => {
        // The station plate still shows the running version.
      });
    return () => {
      cancelled = true;
    };
  }, [meta]);

  useEffect(() => {
    if (!upgrading || upgradeFrom === null) return;
    const started = Date.now();
    let cancelled = false;
    const timer = setInterval(() => {
      void api
        .health()
        .then((health) => {
          if (cancelled) return;
          if (health.version !== upgradeFrom) {
            window.location.reload();
            return;
          }
          if (Date.now() - started > UPGRADE_TIMEOUT_MS) {
            clearInterval(timer);
            setUpgrading(false);
            setUpgradeError(
              "The agent has not come back with a new version within 4 minutes. Check bunstation.service over SSH; a failed upgrade rolls back on its own.",
            );
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (Date.now() - started > UPGRADE_TIMEOUT_MS) {
            clearInterval(timer);
            setUpgrading(false);
            setUpgradeError(
              "The agent did not come back within 4 minutes. Check bunstation.service over SSH; a failed upgrade rolls back on its own.",
            );
          }
        });
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [upgrading, upgradeFrom]);

  const handleCheckUpdates = useCallback(async (): Promise<void> => {
    if (checkingUpdate || upgrading) return;
    setCheckingUpdate(true);
    setUpdateNote(null);
    setUpgradeError(null);
    try {
      const { update: status } = await api.checkUpdate();
      setUpdate(status);
      if (status.upgrading && meta !== null) {
        setUpgradeFrom(meta.version);
        setUpgrading(true);
        return;
      }
      if (status.error === null && !status.updateAvailable) {
        setUpdateNote(`Bunstation ${status.current} is the latest release.`);
      }
    } catch (caught) {
      setUpdateNote(errorMessage(caught));
    } finally {
      setCheckingUpdate(false);
    }
  }, [checkingUpdate, meta, upgrading]);

  async function handleUpgrade(): Promise<void> {
    if (meta === null || startingUpgrade || upgrading) return;
    setUpgradeError(null);
    setStartingUpgrade(true);
    try {
      await api.upgrade(update?.latest == null ? null : `v${update.latest}`);
      setUpgradeOpen(false);
      setUpgradeError(null);
      setUpdate(null);
      setUpdateNote(null);
      setUpgradeFrom(meta.version);
      setUpgrading(true);
    } catch (caught) {
      setUpgradeError(errorMessage(caught));
    } finally {
      setStartingUpgrade(false);
    }
  }

  if (apps.length === 0) {
    if (setupSkipped) {
      return (
        <EmptyStation
          onNewApp={onNewApp}
          onResumeSetup={() => {
            writeSetupSkipped(false);
            setSetupSkipped(false);
          }}
        />
      );
    }
    return (
      <SetupGuide
        meta={meta}
        cloudflare={cloudflare}
        github={github}
        onCloudflareStatus={onCloudflareStatus}
        onGithubStatus={onGithubStatus}
        onNewApp={onNewApp}
        onSkip={() => {
          writeSetupSkipped(true);
          setSetupSkipped(true);
        }}
      />
    );
  }

  const sorted = [...apps].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const zoneName = cloudflare?.connected === true ? cloudflare.zoneName : null;

  return (
    <div className="flex flex-col">
      <header className="view-head">
        <h1 className="page-title">Apps</h1>
        <p className="view-sub">
          Every app on this station, with what is live on its preview and public
          sides. Open one to deploy, promote or change its settings.
        </p>
      </header>

      <div className="list-card">
        {sorted.map((app) => (
          <a key={app.id} className="app-row" href={appHash(app.id)}>
            <span className="flex min-w-0 flex-col gap-4">
              <span className="card-title">{app.name}</span>
              <span className="wrap-anywhere mono text-12 text-ink-2">
                {app.repoUrl}
              </span>
            </span>
            <span className="grid min-w-0 grid-cols-2 gap-x-18 gap-y-14 lt-520:grid-cols-1">
              {ENVIRONMENT_NAMES.map((name) => {
                const environment = app.environments.find(
                  (item) => item.name === name,
                );
                return environment === undefined ? null : (
                  <AppRowEnv
                    key={name}
                    appName={app.name}
                    environment={environment}
                    zoneName={zoneName}
                  />
                );
              })}
            </span>
          </a>
        ))}
      </div>

      <section className="sheet-section" aria-labelledby="station-plate-title">
        <div className="section-head">
          <div>
            <h2 id="station-plate-title" className="section-title">
              Station
            </h2>
            <p className="section-note">
              The agent and loopback ports this dashboard talks to.
            </p>
          </div>
          <div className="actions">
            <button
              type="button"
              className="btn btn--quiet btn--small"
              onClick={() => void handleCheckUpdates()}
              disabled={checkingUpdate || upgrading}
            >
              {checkingUpdate ? "Checking..." : "Check for updates"}
            </button>
          </div>
        </div>
        <dl className="card flex max-w-520 flex-col gap-6 p-14 px-16 text-125">
          <div className="flex justify-between gap-12">
            <dt className="font-medium text-ink-3">Bunstation</dt>
            <dd className="mono wrap-anywhere text-115 text-ink-2 text-right">
              {meta ? meta.version : "..."}
            </dd>
          </div>
          <div className="flex justify-between gap-12">
            <dt className="font-medium text-ink-3">Bun</dt>
            <dd className="mono wrap-anywhere text-115 text-ink-2 text-right">
              {meta ? meta.bunVersion : "..."}
            </dd>
          </div>
          <div className="flex justify-between gap-12">
            <dt className="font-medium text-ink-3">Control</dt>
            <dd className="mono wrap-anywhere text-115 text-ink-2 text-right">
              {meta ? `127.0.0.1:${meta.managementPort}` : "..."}
            </dd>
          </div>
          <div className="flex justify-between gap-12">
            <dt className="font-medium text-ink-3">Deploy API</dt>
            <dd className="mono wrap-anywhere text-115 text-ink-2 text-right">
              {meta ? `127.0.0.1:${meta.deployPort}` : "..."}
            </dd>
          </div>
        </dl>
        {upgrading ? (
          <p className="env-saved mt-10" role="status">
            Upgrading Bunstation... the page reloads when the new agent answers
            health checks.
          </p>
        ) : null}
        {!upgrading && update?.error ? (
          <p className="section-note mt-10" role="status">
            {update.error}
          </p>
        ) : null}
        {!upgrading && updateNote ? (
          <p className="env-saved mt-10" role="status">
            {updateNote}
          </p>
        ) : null}
        {upgradeError && !upgradeOpen ? (
          <p className="form-error mt-10" role="alert">
            {upgradeError}
          </p>
        ) : null}
        {!upgrading && update?.updateAvailable && update.latest !== null ? (
          meta?.upgradeSupported ? (
            <div className="notice mt-10 flex flex-wrap items-center justify-between gap-x-14 gap-y-8">
              <span>
                Bunstation <span className="mono">v{update.latest}</span> is
                available. The agent restarts to switch; apps keep running.
              </span>
              <button
                type="button"
                className="btn btn--primary btn--small"
                onClick={() => {
                  setUpgradeError(null);
                  setUpgradeOpen(true);
                }}
              >
                Upgrade to v{update.latest}
              </button>
            </div>
          ) : (
            <div className="notice mt-10">
              Bunstation <span className="mono">v{update.latest}</span> is
              available. Re-run the installer from your machine:
              <br />
              <span className="mono">
                curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh |
                ssh root@&lt;vps&gt; bash
              </span>
              .
            </div>
          )
        ) : null}
      </section>

      <Dialog
        open={upgradeOpen}
        onClose={() => {
          setUpgradeOpen(false);
          setUpgradeError(null);
        }}
        labelledBy="upgrade-title"
      >
        <div className="dialog-form">
          <header className="dialog-head">
            <h2 id="upgrade-title" className="dialog-title">
              Upgrade Bunstation to v{update?.latest}?
            </h2>
            <p className="dialog-note">
              The agent downloads the release, verifies its checksum, replaces{" "}
              <span className="mono">/opt/bunstation/bunstation.aot</span> and
              restarts <span className="mono">bunstation.service</span>. Apps
              and the tunnel keep running. If the new agent does not answer
              health checks, it rolls back to {meta?.version}.
            </p>
          </header>

          <div className="dialog-body">
            {upgradeError ? (
              <p className="form-error" role="alert">
                {upgradeError}
              </p>
            ) : null}
          </div>

          <footer className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setUpgradeError(null);
                setUpgradeOpen(false);
              }}
              disabled={startingUpgrade}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void handleUpgrade()}
              disabled={startingUpgrade}
            >
              {startingUpgrade
                ? "Starting..."
                : `Upgrade to v${update?.latest}`}
            </button>
          </footer>
        </div>
      </Dialog>
    </div>
  );
}

function AppRowEnv({
  appName,
  environment,
  zoneName,
}: {
  appName: string;
  environment: Environment;
  zoneName: string | null;
}) {
  const status = deploymentStatusMeta(
    environment.releaseId !== null ? "live" : null,
  );
  const staging = environment.name === "staging";
  const hostname =
    zoneName === null
      ? null
      : publicHostname(
          appName,
          environment.name,
          zoneName,
          environment.subdomain,
        );

  return (
    <span className="app-row__env" data-env={environment.name}>
      <span className="app-row__env-name">
        {staging ? <EyeIcon /> : <GlobeIcon />}
        {staging ? "Preview" : "Public"}
      </span>
      <span className="status-inline">
        <span className="lamp" data-tone={status.tone} aria-hidden="true" />
        <span className="status-text" data-tone={status.tone}>
          {status.label}
        </span>
      </span>
      {hostname !== null ? (
        <span className="wrap-anywhere mono text-12">{hostname}</span>
      ) : null}
      <span className="wrap-anywhere mono text-11 text-ink-3">
        {environment.releaseId !== null
          ? `release ${shortId(environment.releaseId)}`
          : "no release"}{" "}
        · 127.0.0.1:{environment.port}
      </span>
    </span>
  );
}

function EmptyStation({
  onNewApp,
  onResumeSetup,
}: {
  onNewApp: () => void;
  onResumeSetup: () => void;
}) {
  return (
    <section className="empty-station">
      <h1 className="empty-station__title">No apps on this station</h1>
      <p className="empty-station__body">
        Add a GitHub repo and Bunstation builds it with Bun, then runs it on
        this VPS. Push to main for staging, then promote it to production when
        staging looks right.
      </p>
      <div className="actions mt-2">
        <button type="button" className="btn btn--primary" onClick={onNewApp}>
          Add your first app
        </button>
        <button
          type="button"
          className="btn btn--quiet"
          onClick={onResumeSetup}
        >
          Open setup guide
        </button>
      </div>
    </section>
  );
}

function readSetupSkipped(): boolean {
  try {
    return window.localStorage.getItem(SETUP_SKIPPED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSetupSkipped(skipped: boolean): void {
  try {
    if (skipped) {
      window.localStorage.setItem(SETUP_SKIPPED_KEY, "1");
    } else {
      window.localStorage.removeItem(SETUP_SKIPPED_KEY);
    }
  } catch {
    // Storage can be unavailable in private browsing; the guide still works.
  }
}
