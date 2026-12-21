import { useEffect, useRef, useState } from "react";
import type { Deployment } from "@bunstation/shared";
import { api } from "../lib/api.ts";
import {
  deploymentStatusMeta,
  errorMessage,
  formatTime,
  isActiveDeployment,
  shortId,
  triggerLabel,
} from "../lib/format.ts";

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
            <span className="mono text-ink">{deployment.ref}</span>
            <span className="mono text-ink-2">{deployment.sha}</span>
          </span>
        </td>
        <td>{triggerLabel(deployment.trigger)}</td>
        <td className="nowrap">{formatTime(deployment.createdAt)}</td>
        <td>
          {deployment.releaseId ? (
            <span className="mono">{shortId(deployment.releaseId)}</span>
          ) : (
            <span className="text-ink-2">None</span>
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

function splitDeployError(error: string): {
  main: string;
  hints: string[];
} {
  const main: string[] = [];
  const hints: string[] = [];
  for (const line of error.split("\n")) {
    if (line.startsWith("Hint: ")) {
      hints.push(line.slice("Hint: ".length));
    } else {
      main.push(line);
    }
  }
  return { main: main.join("\n").trim(), hints };
}

function DeploymentLogs({ deployment }: { deployment: Deployment }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { main: failure, hints } = deployment.error
    ? splitDeployError(deployment.error)
    : { main: "", hints: [] };
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const active = isActiveDeployment(deployment.status);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let buffered: string[] = [];
    let timer: number | null = null;
    setLines(null);
    setError(null);
    stickRef.current = true;

    function flush(): void {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (buffered.length === 0) return;
      const batch = buffered;
      buffered = [];
      setLines((current) => [...(current ?? []), ...batch]);
    }

    function enqueue(line: string): void {
      buffered.push(line);
      if (timer === null) timer = window.setTimeout(flush, 50);
    }

    async function follow(): Promise<void> {
      try {
        const iterator = await api.logsStream(deployment.id, {
          signal: controller.signal,
        });
        for await (const event of iterator) {
          if (cancelled) break;
          enqueue(event.line);
        }
        if (!cancelled) {
          flush();
          setLines((current) => current ?? []);
        }
      } catch (caught) {
        if (cancelled || controller.signal.aborted) return;
        setError(errorMessage(caught));
      }
    }

    void follow();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [deployment.id]);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre || !stickRef.current) return;
    pre.scrollTop = pre.scrollHeight;
  }, [lines]);

  return (
    <div className="logs-wrap">
      {failure !== "" ? (
        <p className="deploy-error" role="alert">
          {failure}
        </p>
      ) : null}
      {hints.length > 0 ? (
        <div className="notice notice--warn mt-8">
          <p className="text-12 font-medium">Suggested fix</p>
          <ul className="mt-4 flex flex-col gap-2">
            {hints.map((hint) => (
              <li key={hint} className="text-12">
                {hint}
              </li>
            ))}
          </ul>
        </div>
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
          ? active
            ? "Waiting for the first log line..."
            : "Loading log..."
          : lines.length === 0
            ? active
              ? "Waiting for the first log line..."
              : "This deploy wrote no log lines."
            : lines.join("\n")}
      </pre>
    </div>
  );
}
