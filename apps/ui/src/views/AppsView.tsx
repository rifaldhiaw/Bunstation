import { useState } from "react";
import {
  ENVIRONMENT_NAMES,
  type AppWithEnvironments,
  type CloudflareStatus,
  type Environment,
  type GitHubStatus,
} from "@bunstation/shared";
import type { Meta } from "../lib/api.ts";
import {
  deploymentStatusMeta,
  publicHostname,
  shortId,
} from "../lib/format.ts";
import { EyeIcon, GlobeIcon } from "../components/icons.tsx";
import { appHash } from "../lib/route.ts";
import { SetupGuide } from "../setup/SetupGuide.tsx";

const SETUP_SKIPPED_KEY = "bunstation.setup.skipped";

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
        </div>
        <dl className="card flex max-w-520 flex-col gap-6 p-14 px-16 text-125">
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
      </section>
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
