import { useCallback, useEffect, useState } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  GitHubStatus,
} from "@bunstation/shared";
import { api, type Meta } from "./api.ts";
import { ActivityView } from "./ActivityView.tsx";
import { AppView } from "./AppView.tsx";
import { ErrorBanner } from "./Banner.tsx";
import { CloudflareView } from "./CloudflareView.tsx";
import { errorMessage } from "./format.ts";
import { GitHubView } from "./GitHubView.tsx";
import { StationMark } from "./icons.tsx";
import { NewAppDialog } from "./NewAppDialog.tsx";
import { RuntimeView } from "./RuntimeView.tsx";
import { TopBar } from "./TopBar.tsx";

type View = "apps" | "activity" | "cloudflare" | "github" | "runtime";

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [apps, setApps] = useState<AppWithEnvironments[] | null>(null);
  const [cloudflare, setCloudflare] = useState<CloudflareStatus | null>(null);
  const [github, setGithub] = useState<GitHubStatus | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [view, setView] = useState<View>("apps");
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
      setSelectedAppId((current) => {
        if (
          current !== null &&
          appData.apps.some((app) => app.id === current)
        ) {
          return current;
        }
        return appData.apps[0]?.id ?? null;
      });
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
    setSelectedAppId((current) => {
      if (current !== null && data.apps.some((app) => app.id === current)) {
        return current;
      }
      return data.apps[0]?.id ?? null;
    });
    return data.apps;
  }, []);

  const selectedApp = apps?.find((app) => app.id === selectedAppId) ?? null;

  useEffect(() => {
    if (view === "activity") {
      document.title = "Activity | Bunstation";
    } else if (view === "cloudflare") {
      document.title = "Cloudflare | Bunstation";
    } else if (view === "github") {
      document.title = "GitHub | Bunstation";
    } else if (view === "runtime") {
      document.title = "Runtime | Bunstation";
    } else if (selectedApp) {
      document.title = `${selectedApp.name} | Bunstation`;
    } else {
      document.title = "Bunstation";
    }
  }, [selectedApp, view]);

  const handleCreated = useCallback(
    (app: AppWithEnvironments): void => {
      setNewAppOpen(false);
      setApps((current) =>
        [...(current ?? []).filter((item) => item.id !== app.id), app].sort(
          (left, right) => left.name.localeCompare(right.name),
        ),
      );
      setSelectedAppId(app.id);
      setView("apps");
      void refreshApps().catch(() => {});
      void refreshCloudflare().catch(() => {});
      void refreshGithub().catch(() => {});
    },
    [refreshApps, refreshCloudflare, refreshGithub],
  );

  const handleDeleted = useCallback(
    async (appId: string): Promise<void> => {
      try {
        await refreshApps();
      } catch (caught) {
        setApps((current) => (current ?? []).filter((app) => app.id !== appId));
        setSelectedAppId((current) => (current === appId ? null : current));
        setLoadError(errorMessage(caught));
      }
      void refreshCloudflare().catch(() => {});
      void refreshGithub().catch(() => {});
      setView("apps");
    },
    [refreshApps, refreshCloudflare, refreshGithub],
  );

  if (apps === null) {
    return <BootScreen error={loadError} onRetry={() => void loadStation()} />;
  }

  return (
    <div className="app-shell">
      <TopBar
        meta={meta}
        apps={apps}
        selectedAppId={selectedAppId}
        activityActive={view === "activity"}
        cloudflareActive={view === "cloudflare"}
        cloudflareConnected={cloudflare?.connected ?? false}
        githubActive={view === "github"}
        githubConnected={github?.connected ?? false}
        runtimeActive={view === "runtime"}
        onSelectApp={(appId) => {
          setSelectedAppId(appId);
          setView("apps");
        }}
        onSelectActivity={() => setView("activity")}
        onSelectCloudflare={() => {
          setView("cloudflare");
          void refreshCloudflare().catch(() => {});
        }}
        onSelectGitHub={() => {
          setView("github");
          void refreshGithub().catch(() => {});
        }}
        onSelectRuntime={() => setView("runtime")}
        onNewApp={() => setNewAppOpen(true)}
      />

      <main className="main">
        {loadError ? (
          <ErrorBanner message={loadError} onRetry={() => void loadStation()} />
        ) : null}

        {view === "activity" ? (
          <ActivityView
            apps={apps}
            onOpenApp={(appId) => {
              setSelectedAppId(appId);
              setView("apps");
            }}
          />
        ) : view === "cloudflare" ? (
          <CloudflareView status={cloudflare} onStatus={setCloudflare} />
        ) : view === "github" ? (
          <GitHubView
            status={github}
            cloudflareConnected={cloudflare?.connected ?? false}
            onStatus={setGithub}
          />
        ) : view === "runtime" ? (
          <RuntimeView />
        ) : selectedApp ? (
          <AppView
            key={selectedApp.id}
            app={selectedApp}
            cloudflare={cloudflare}
            onAppsChanged={refreshApps}
            onDeleted={handleDeleted}
          />
        ) : (
          <EmptyStation onNewApp={() => setNewAppOpen(true)} />
        )}
      </main>

      <NewAppDialog
        open={newAppOpen}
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
