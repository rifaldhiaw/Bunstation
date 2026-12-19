import { useCallback, useEffect, useState } from "react";
import type { AppWithEnvironments, Deployment } from "@bunstation/shared";
import { api } from "./api.ts";
import { ErrorBanner } from "./Banner.tsx";
import {
  deploymentStatusMeta,
  environmentTitle,
  errorMessage,
  formatTime,
  isActiveDeployment,
  shortId,
  triggerLabel,
} from "./format.ts";

interface ActivityViewProps {
  apps: AppWithEnvironments[];
  onOpenApp: (appId: string) => void;
}

export function ActivityView({ apps, onOpenApp }: ActivityViewProps) {
  const [deployments, setDeployments] = useState<Deployment[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.activity();
      setDeployments(data.deployments);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    setDeployments(null);
    void load();
  }, [load]);

  const active =
    deployments?.some((deployment) => isActiveDeployment(deployment.status)) ??
    false;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void load(), 1400);
    return () => window.clearInterval(timer);
  }, [active, load]);

  function appName(appId: string): string {
    return apps.find((app) => app.id === appId)?.name ?? shortId(appId);
  }

  return (
    <div className="activity-view">
      <header className="view-head">
        <h1 className="app-title">Activity</h1>
        <p className="view-sub">Every deploy across your apps, newest first.</p>
      </header>

      {error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : null}

      {deployments === null ? (
        <p className="loading-note">Reading deploys...</p>
      ) : deployments.length === 0 ? (
        <p className="empty-note">No deploys yet. Open an app and start one.</p>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">App</th>
                <th scope="col">Environment</th>
                <th scope="col">Ref and commit</th>
                <th scope="col">Trigger</th>
                <th scope="col">Queued</th>
              </tr>
            </thead>
            <tbody>
              {deployments.map((deployment) => {
                const status = deploymentStatusMeta(deployment.status);
                return (
                  <tr key={deployment.id}>
                    <td>
                      <span className="status-inline">
                        <span
                          className="lamp"
                          data-tone={status.tone}
                          aria-hidden="true"
                        />
                        <span className="status-text" data-tone={status.tone}>
                          {status.label}
                        </span>
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onOpenApp(deployment.appId)}
                      >
                        {appName(deployment.appId)}
                      </button>
                    </td>
                    <td>{environmentTitle(deployment.environment)}</td>
                    <td>
                      <span className="cell-stack">
                        <span className="mono cell-strong">
                          {deployment.ref}
                        </span>
                        <span className="mono cell-soft">{deployment.sha}</span>
                      </span>
                    </td>
                    <td>{triggerLabel(deployment.trigger)}</td>
                    <td className="nowrap">
                      {formatTime(deployment.createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
