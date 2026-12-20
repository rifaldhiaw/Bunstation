import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { SystemHealthPoint, SystemHealthStatus } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { errorMessage, formatBytes } from "../lib/format.ts";
import { appHash } from "../lib/route.ts";

const POLL_MS = 3000;

type MetricKey = "cpuPercent" | "memoryPercent" | "diskPercent";

export function HealthView() {
  const [health, setHealth] = useState<SystemHealthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await api.systemHealth();
      setHealth(data.health);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const sample = health?.sample ?? null;
  const history = health?.history ?? [];

  return (
    <div className="flex flex-col">
      <header className="view-head">
        <h1 className="page-title">Health</h1>
        <p className="view-sub">
          This VPS right now: CPU, memory and the data disk, sampled every 3
          seconds while this page is open. Samples stay in the agent's memory
          and are never written to the database.
        </p>
      </header>

      {error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : null}

      {sample === null ? (
        error === null ? (
          <p className="loading-note">Reading the VPS...</p>
        ) : null
      ) : (
        <>
          <div className="grid grid-cols-3 gap-16 lt-900:grid-cols-1">
            <MetricCard
              title="CPU"
              percent={sample.cpu.usagePercent}
              history={history}
              metric="cpuPercent"
            >
              <FactRow label="Cores" value={String(sample.cpu.cores)} />
              <FactRow
                label="Load 1 / 5 / 15"
                value={`${sample.cpu.load1.toFixed(2)} / ${sample.cpu.load5.toFixed(2)} / ${sample.cpu.load15.toFixed(2)}`}
              />
              <FactRow
                label="Uptime"
                value={formatUptime(sample.uptimeSeconds)}
              />
            </MetricCard>

            <MetricCard
              title="Memory"
              percent={sample.memory.percent}
              history={history}
              metric="memoryPercent"
            >
              <FactRow
                label="Used"
                value={formatBytes(sample.memory.usedBytes)}
              />
              <FactRow
                label="Available"
                value={formatBytes(sample.memory.availableBytes)}
              />
              <FactRow
                label="Total"
                value={formatBytes(sample.memory.totalBytes)}
              />
            </MetricCard>

            <MetricCard
              title="Storage"
              percent={sample.disk.percent}
              history={history}
              metric="diskPercent"
            >
              <FactRow
                label="Used"
                value={formatBytes(sample.disk.usedBytes)}
              />
              <FactRow
                label="Available"
                value={formatBytes(sample.disk.availableBytes)}
              />
              <FactRow
                label="Total"
                value={formatBytes(sample.disk.totalBytes)}
              />
              <FactRow label="Data path" value={sample.disk.path} />
            </MetricCard>
          </div>

          <section
            className="sheet-section"
            aria-labelledby="app-storage-title"
          >
            <div className="section-head">
              <div>
                <h2 id="app-storage-title" className="section-title">
                  Memory and storage by app
                </h2>
                <p className="section-note">
                  Memory the app's processes use now, and what Bunstation keeps
                  for it in the data directory: releases, snapshots, builds and
                  env files.
                </p>
              </div>
            </div>

            {sample.apps.length === 0 ? (
              <p className="empty-note">No apps on this station yet.</p>
            ) : (
              <div className="list-card">
                {sample.apps.map((app) => (
                  <div
                    key={app.appId}
                    className="list-row flex items-center justify-between gap-14"
                  >
                    <a className="link-button" href={appHash(app.appId)}>
                      {app.appName}
                    </a>
                    <span className="flex items-center gap-12">
                      <span className="mono nowrap text-125 text-ink">
                        {formatBytes(app.memoryBytes)} RAM
                      </span>
                      <span className="mono nowrap text-125 text-ink-2">
                        {formatBytes(app.bytes)} disk
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function MetricCard({
  title,
  percent,
  history,
  metric,
  children,
}: {
  title: string;
  percent: number;
  history: SystemHealthPoint[];
  metric: MetricKey;
  children: ReactNode;
}) {
  const headingId = `health-${metric}-title`;
  return (
    <section className="card flex flex-col p-18" aria-labelledby={headingId}>
      <div className="flex items-baseline justify-between gap-12">
        <h2 id={headingId} className="section-title">
          {title}
        </h2>
        <span className="metric-figure">{percent.toFixed(1)}%</span>
      </div>
      <div
        className="meter mt-12"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampPercent(percent))}
        aria-label={`${title} usage`}
      >
        <div
          className="meter__fill"
          data-tone={usageTone(percent)}
          style={{ width: `${clampPercent(percent)}%` }}
        />
      </div>
      <Sparkline history={history} metric={metric} title={title} />
      <dl className="flex flex-col gap-6 mt-14 text-125">{children}</dl>
    </section>
  );
}

function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-12">
      <dt className="font-medium text-ink-3">{label}</dt>
      <dd className="mono wrap-anywhere text-115 text-ink-2 text-right">
        {value}
      </dd>
    </div>
  );
}

function Sparkline({
  history,
  metric,
  title,
}: {
  history: SystemHealthPoint[];
  metric: MetricKey;
  title: string;
}) {
  if (history.length < 2) {
    return (
      <p className="hint mt-10">Collecting the next sample for the trend...</p>
    );
  }
  const values = history.map((point) => point[metric]);
  const step = 100 / (values.length - 1);
  const points = values
    .map((value, index) => {
      const x = (index * step).toFixed(2);
      const y = (98 - (clampPercent(value) / 100) * 96).toFixed(2);
      return `${x},${y}`;
    })
    .join(" ");
  return (
    <svg
      className="sparkline mt-10"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      role="img"
      aria-label={`${title} over the last ${values.length} samples`}
    >
      <polyline points={points} />
    </svg>
  );
}

function clampPercent(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

function usageTone(percent: number): "live" | "building" | "failed" {
  if (percent >= 85) return "failed";
  if (percent >= 70) return "building";
  return "live";
}

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
