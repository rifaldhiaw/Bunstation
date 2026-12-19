import type { AppWithEnvironments } from "@bunstation/shared";
import type { Meta } from "./api.ts";
import { PlusIcon, StationMark } from "./icons.tsx";

interface RailProps {
  meta: Meta | null;
  apps: AppWithEnvironments[];
  selectedAppId: string | null;
  activityActive: boolean;
  cloudflareActive: boolean;
  cloudflareConnected: boolean;
  onSelectApp: (appId: string) => void;
  onSelectActivity: () => void;
  onSelectCloudflare: () => void;
  onNewApp: () => void;
}

export function Rail({
  meta,
  apps,
  selectedAppId,
  activityActive,
  cloudflareActive,
  cloudflareConnected,
  onSelectApp,
  onSelectActivity,
  onSelectCloudflare,
  onNewApp,
}: RailProps) {
  return (
    <aside className="rail" aria-label="Station">
      <div className="rail__brand">
        <StationMark className="rail__mark" />
        <div>
          <h1 className="rail__wordmark">Bunstation</h1>
          <p className="rail__tagline">
            Push to deploy Bun apps on your own VPS.
          </p>
        </div>
      </div>

      <button type="button" className="rail__new" onClick={onNewApp}>
        <PlusIcon />
        New app
      </button>

      <div className="rail__label">Apps</div>
      {apps.length === 0 ? (
        <p className="rail__empty">No apps yet. Add a GitHub repo to start.</p>
      ) : (
        <nav className="rail__apps" aria-label="Apps">
          {apps.map((app) => {
            const stagingRelease =
              app.environments.find((env) => env.name === "staging")
                ?.releaseId ?? null;
            const productionRelease =
              app.environments.find((env) => env.name === "production")
                ?.releaseId ?? null;
            const active = !activityActive && app.id === selectedAppId;
            return (
              <button
                key={app.id}
                type="button"
                className="rail-app"
                data-active={active}
                aria-current={active ? "page" : undefined}
                aria-label={`${app.name}. Staging ${
                  stagingRelease === null ? "has no release" : "has a release"
                }. Production ${
                  productionRelease === null
                    ? "has no release"
                    : "has a release"
                }.`}
                onClick={() => onSelectApp(app.id)}
              >
                <span className="rail-app__name">{app.name}</span>
                <span className="rail-app__dots" aria-hidden="true">
                  <span
                    className="rail-dot rail-dot--staging"
                    data-on={stagingRelease !== null}
                  />
                  <span
                    className="rail-dot rail-dot--production"
                    data-on={productionRelease !== null}
                  />
                </span>
              </button>
            );
          })}
        </nav>
      )}

      <div className="rail__foot">
        <div className="rail__links">
          <button
            type="button"
            className="rail__link"
            data-active={activityActive}
            aria-current={activityActive ? "page" : undefined}
            onClick={onSelectActivity}
          >
            Activity
          </button>
          <button
            type="button"
            className="rail__link"
            data-active={cloudflareActive}
            aria-current={cloudflareActive ? "page" : undefined}
            aria-label={`Cloudflare. ${
              cloudflareConnected ? "Connected" : "Not connected"
            }.`}
            onClick={onSelectCloudflare}
          >
            Cloudflare
            <span
              className="rail__status-dot"
              data-on={cloudflareConnected}
              aria-hidden="true"
            />
          </button>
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
      </div>
    </aside>
  );
}
