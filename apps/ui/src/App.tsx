import { useCallback, useEffect, useState } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  GitHubStatus,
} from "@bunstation/shared";
import { api, type Meta } from "./lib/api.ts";
import { ActivityView } from "./views/ActivityView.tsx";
import { AppView } from "./views/AppView.tsx";
import { AppsView } from "./views/AppsView.tsx";
import { ErrorBanner } from "./components/Banner.tsx";
import { CloudflareView } from "./views/CloudflareView.tsx";
import { errorMessage } from "./lib/format.ts";
import { GitHubView } from "./views/GitHubView.tsx";
import { HealthView } from "./views/HealthView.tsx";
import { StationMark } from "./components/icons.tsx";
import { NewAppDialog } from "./setup/NewAppDialog.tsx";
import { APPS_HASH, appHash, sectionOf, useRoute } from "./lib/route.ts";
import { RuntimeView } from "./views/RuntimeView.tsx";
import { TopBar } from "./components/TopBar.tsx";

export function App() {
  const { route, navigate, replace } = useRoute();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [apps, setApps] = useState<AppWithEnvironments[] | null>(null);
  const [cloudflare, setCloudflare] = useState<CloudflareStatus | null>(null);
  const [github, setGithub] = useState<GitHubStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newAppOpen, setNewAppOpen] = useState(false);

  const loadStation = useCallback(async (): Promise<void> => {
    setLoadError(null);
    try {
      const [metaData, appData, cloudflareData, githubData] = await Promise.all(
        [api.meta(), api.apps(), api.cloudflare(), api.github()],
      );
      setMeta(metaData);
      setApps(appData.apps);
      setCloudflare(cloudflareData.cloudflare);
      setGithub(githubData.github);
    } catch (caught) {
      setLoadError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void loadStation();
  }, [loadStation]);

  const refreshCloudflare = useCallback(async (): Promise<void> => {
    const data = await api.cloudflare();
    setCloudflare(data.cloudflare);
  }, []);

  const refreshGithub = useCallback(async (): Promise<void> => {
    const data = await api.github();
    setGithub(data.github);
  }, []);

  const refreshApps = useCallback(async (): Promise<AppWithEnvironments[]> => {
    const data = await api.apps();
    setApps(data.apps);
    return data.apps;
  }, []);

  const handleCloudflareStatus = useCallback(
    (status: CloudflareStatus): void => {
      setCloudflare(status);
      void refreshGithub().catch(() => {});
    },
    [refreshGithub],
  );

  useEffect(() => {
    if (route.view === "cloudflare") {
      void refreshCloudflare().catch(() => {});
    } else if (route.view === "github") {
      void refreshGithub().catch(() => {});
    }
  }, [route.view, refreshCloudflare, refreshGithub]);

  const routeAppId = route.view === "app" ? route.appId : null;
  const selectedApp =
    routeAppId !== null
      ? (apps?.find((app) => app.id === routeAppId) ?? null)
      : null;

  useEffect(() => {
    if (routeAppId !== null && apps !== null && selectedApp === null) {
      replace(APPS_HASH);
    }
  }, [routeAppId, apps, selectedApp, replace]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route]);

  useEffect(() => {
    if (route.view === "activity") {
      document.title = "Activity | Bunstation";
    } else if (route.view === "health") {
      document.title = "Health | Bunstation";
    } else if (route.view === "cloudflare") {
      document.title = "Cloudflare | Bunstation";
    } else if (route.view === "github") {
      document.title = "GitHub | Bunstation";
    } else if (route.view === "runtime") {
      document.title = "Runtime | Bunstation";
    } else if (route.view === "app" && selectedApp !== null) {
      document.title =
        route.tab === "settings"
          ? `${selectedApp.name} settings | Bunstation`
          : route.tab === "logs"
            ? `${selectedApp.name} logs | Bunstation`
            : `${selectedApp.name} | Bunstation`;
    } else {
      document.title = "Apps | Bunstation";
    }
  }, [route, selectedApp]);

  const handleCreated = useCallback(
    (app: AppWithEnvironments): void => {
      setNewAppOpen(false);
      setApps((current) =>
        [...(current ?? []).filter((item) => item.id !== app.id), app].sort(
          (left, right) => left.name.localeCompare(right.name),
        ),
      );
      navigate(appHash(app.id));
      void refreshApps().catch(() => {});
      void refreshCloudflare().catch(() => {});
      void refreshGithub().catch(() => {});
    },
    [navigate, refreshApps, refreshCloudflare, refreshGithub],
  );

  const handleDeleted = useCallback(
    async (appId: string): Promise<void> => {
      try {
        await refreshApps();
      } catch (caught) {
        setApps((current) => (current ?? []).filter((app) => app.id !== appId));
        setLoadError(errorMessage(caught));
      }
      void refreshCloudflare().catch(() => {});
      void refreshGithub().catch(() => {});
      if (routeAppId === appId) replace(APPS_HASH);
    },
    [routeAppId, replace, refreshApps, refreshCloudflare, refreshGithub],
  );

  if (apps === null) {
    return <BootScreen error={loadError} onRetry={() => void loadStation()} />;
  }

  return (
    <div className="app-shell">
      <TopBar
        active={sectionOf(route)}
        cloudflareConnected={cloudflare?.connected ?? false}
        githubConnected={github?.connected ?? false}
        onNewApp={() => setNewAppOpen(true)}
      />

      <main className="main">
        {loadError ? (
          <ErrorBanner message={loadError} onRetry={() => void loadStation()} />
        ) : null}

        {route.view === "activity" ? (
          <ActivityView apps={apps} />
        ) : route.view === "health" ? (
          <HealthView />
        ) : route.view === "cloudflare" ? (
          <CloudflareView status={cloudflare} onStatus={setCloudflare} />
        ) : route.view === "github" ? (
          <GitHubView
            status={github}
            cloudflareConnected={cloudflare?.connected ?? false}
            onStatus={setGithub}
          />
        ) : route.view === "runtime" ? (
          <RuntimeView />
        ) : route.view === "app" && selectedApp !== null ? (
          <AppView
            key={selectedApp.id}
            app={selectedApp}
            tab={route.tab}
            logsEnvironment={route.logsEnvironment}
            cloudflare={cloudflare}
            onAppsChanged={refreshApps}
            onDeleted={handleDeleted}
          />
        ) : (
          <AppsView
            apps={apps}
            meta={meta}
            cloudflare={cloudflare}
            github={github}
            onCloudflareStatus={handleCloudflareStatus}
            onGithubStatus={setGithub}
            onNewApp={() => setNewAppOpen(true)}
          />
        )}
      </main>

      <NewAppDialog
        open={newAppOpen}
        takenNames={new Set((apps ?? []).map((app) => app.name))}
        zoneName={cloudflare?.connected === true ? cloudflare.zoneName : null}
        pushReady={github?.connected === true && github.webhookUrl !== null}
        onClose={() => setNewAppOpen(false)}
        onCreated={handleCreated}
      />
    </div>
  );
}

function BootScreen({
  error,
  onRetry,
}: {
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <div className="boot">
      <StationMark className="boot__mark" />
      {error === null ? (
        <p className="boot__text">Opening the station...</p>
      ) : (
        <div className="boot__error">
          <h1 className="boot__title">Can't reach Bunstation</h1>
          <p className="boot__body">{error}</p>
          <p className="boot__hint">
            Run <span className="mono">bun run agent</span>, then open the
            management port through your SSH tunnel.
          </p>
          <button type="button" className="btn btn--primary" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
