import {
  ENVIRONMENT_NAMES,
  type AppWithEnvironments,
  type Environment,
} from "@bunstation/shared";
import type { Meta } from "./api.ts";
import { deploymentStatusMeta, publicHostname, shortId } from "./format.ts";
import { EyeIcon, GlobeIcon } from "./icons.tsx";
import { appHash } from "./route.ts";

interface AppsViewProps {
  apps: AppWithEnvironments[];
  meta: Meta | null;
  zoneName: string | null;
  onNewApp: () => void;
}

export function AppsView({ apps, meta, zoneName, onNewApp }: AppsViewProps) {
  if (apps.length === 0) return <EmptyStation onNewApp={onNewApp} />;

  const sorted = [...apps].sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  return (
    <div className="apps-view">
      <header className="view-head">
        <h1 className="app-title">Apps</h1>
        <p className="view-sub">
          Every app on this station, with what is live on its preview and public
          sides. Open one to deploy, promote or change its settings.
        </p>
      </header>

      <div className="app-list">
        {sorted.map((app) => (
          <a key={app.id} className="app-row" href={appHash(app.id)}>
            <span className="app-row__main">
              <span className="app-row__name">{app.name}</span>
              <span className="app-row__repo mono">{app.repoUrl}</span>
            </span>
            <span className="app-row__envs">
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
        <dl className="station-plate">
          <div>
            <dt>Bun</dt>
            <dd>{meta ? meta.bunVersion : "..."}</dd>
          </div>
          <div>
            <dt>Control</dt>
            <dd>{meta ? `127.0.0.1:${meta.managementPort}` : "..."}</dd>
          </div>
          <div>
            <dt>Deploy API</dt>
            <dd>{meta ? `127.0.0.1:${meta.deployPort}` : "..."}</dd>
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
      : publicHostname(appName, environment.name, zoneName);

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
        <span className="app-row__env-host mono">{hostname}</span>
      ) : null}
      <span className="app-row__env-meta mono">
        {environment.releaseId !== null
          ? `release ${shortId(environment.releaseId)}`
          : "no release"}{" "}
        · 127.0.0.1:{environment.port}
      </span>
    </span>
  );
}

function EmptyStation({ onNewApp }: { onNewApp: () => void }) {
  return (
    <section className="empty-station">
      <h1 className="empty-station__title">No apps on this station</h1>
      <p className="empty-station__body">
        Add a GitHub repo and Bunstation builds it with Bun 1.5, then runs it on
        this VPS. Push to main for staging, then promote it to production when
        staging looks right.
      </p>
      <button type="button" className="btn btn--primary" onClick={onNewApp}>
        Add your first app
      </button>
    </section>
  );
}
