import { useEffect, useRef, useState } from "react";
import type { Deployment } from "@bunstation/shared";
import { api } from "./api.ts";
import {
  deploymentStatusMeta,
  errorMessage,
  formatTime,
  isActiveDeployment,
  shortId,
  triggerLabel,
} from "./format.ts";

interface DeploymentsTableProps {
  deployments: Deployment[];
  expandedId: string | null;
  onToggle: (deploymentId: string) => void;
}

export function DeploymentsTable({
  deployments,
  expandedId,
  onToggle,
}: DeploymentsTableProps) {
  if (deployments.length === 0) {
    return (
      <p className="empty-note">
        No deploys yet. Start one from a staging or production strip above.
      </p>
    );
  }

  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Ref and commit</th>
            <th scope="col">Trigger</th>
            <th scope="col">Queued</th>
            <th scope="col">Release</th>
            <th scope="col" className="cell-actions">
              Logs
            </th>
          </tr>
        </thead>
        <tbody>
          {deployments.map((deployment) => (
            <DeploymentRow
              key={deployment.id}
              deployment={deployment}
              expanded={expandedId === deployment.id}
              onToggle={onToggle}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface DeploymentRowProps {
  deployment: Deployment;
  expanded: boolean;
  onToggle: (deploymentId: string) => void;
}

function DeploymentRow({ deployment, expanded, onToggle }: DeploymentRowProps) {
  const status = deploymentStatusMeta(deployment.status);

  return (
    <>
      <tr className="deploy-row" data-expanded={expanded}>
        <td>
          <span className="status-inline">
            <span className="lamp" data-tone={status.tone} aria-hidden="true" />
            <span className="status-text" data-tone={status.tone}>
              {status.label}
            </span>
          </span>
        </td>
        <td>
          <span className="cell-stack">
            <span className="mono cell-strong">{deployment.ref}</span>
            <span className="mono cell-soft">{deployment.sha}</span>
          </span>
        </td>
        <td>{triggerLabel(deployment.trigger)}</td>
        <td className="nowrap">{formatTime(deployment.createdAt)}</td>
        <td>
          {deployment.releaseId ? (
            <span className="mono">{shortId(deployment.releaseId)}</span>
          ) : (
            <span className="cell-soft">None</span>
          )}
        </td>
        <td className="deploy-row__action">
          <button
            type="button"
            className="btn btn--quiet btn--small"
            onClick={() => onToggle(deployment.id)}
            aria-expanded={expanded}
          >
            {expanded ? "Hide logs" : "View logs"}
          </button>
        </td>
      </tr>
      {expanded ? (
        <tr className="deploy-logs-row">
          <td colSpan={6}>
            <DeploymentLogs deployment={deployment} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function DeploymentLogs({ deployment }: { deployment: Deployment }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const active = isActiveDeployment(deployment.status);

  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    setLines(null);
    setError(null);
    stickRef.current = true;

    async function load(): Promise<void> {
      try {
        const data = await api.logs(deployment.id);
        if (cancelled) return;
        setLines(data.lines);
        setError(null);
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      }
      if (!cancelled && active) {
        timer = window.setTimeout(() => void load(), 700);
      }
    }

    void load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [deployment.id, active]);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre || !stickRef.current) return;
    pre.scrollTop = pre.scrollHeight;
  }, [lines]);

  return (
    <div className="logs-wrap">
      {deployment.error ? (
        <p className="deploy-error" role="alert">
          {deployment.error}
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <pre
        ref={preRef}
        className="logs"
        aria-label="Deploy logs"
        onScroll={(event) => {
          const element = event.currentTarget;
          stickRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            28;
        }}
      >
        {lines === null
          ? "Loading log..."
          : lines.length === 0
            ? active
              ? "Waiting for the first log line..."
              : "This deploy wrote no log lines."
            : lines.join("\n")}
      </pre>
    </div>
  );
}
