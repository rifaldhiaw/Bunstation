import type { Deployment, Environment } from "@bunstation/shared";
import {
  deploymentStatusMeta,
  environmentTitle,
  shortId,
  shortSha,
} from "../lib/format.ts";
import { EyeIcon, GlobeIcon, OpenIcon } from "./icons.tsx";

interface EnvironmentStripProps {
  environment: Environment;
  latestDeployment: Deployment | null;
  hostname?: string | null;
  url?: string | null;
  logsHref: string;
  actionLabel: string;
  actionDisabled?: boolean;
  actionExpanded?: boolean;
  onAction: () => void;
}

export function EnvironmentStrip({
  environment,
  latestDeployment,
  hostname = null,
  url = null,
  logsHref,
  actionLabel,
  actionDisabled = false,
  actionExpanded,
  onAction,
}: EnvironmentStripProps) {
  const status = deploymentStatusMeta(
    latestDeployment?.status ??
      (environment.releaseId !== null ? "live" : null),
  );
  const title = environmentTitle(environment.name);
  const staging = environment.name === "staging";
  const actionClass =
    !staging && !actionDisabled
      ? "btn btn--primary w-full mt-auto"
      : "btn btn--quiet w-full mt-auto";

  return (
    <article className="env-strip" data-env={environment.name}>
      <header className="env-strip__head">
        <div className="env-strip__heading">
          <h3 className="env-strip__platform">{title}</h3>
          {staging ? (
            <span className="env-sign env-sign--preview">
              <EyeIcon />
              Preview
            </span>
          ) : (
            <span className="env-sign env-sign--public">
              <GlobeIcon />
              Public
            </span>
          )}
        </div>
        <span className="env-strip__state">
          <span className="lamp" data-tone={status.tone} aria-hidden="true" />
          <span className="status-text" data-tone={status.tone}>
            {status.label}
          </span>
        </span>
      </header>

      <div className="env-strip__facts">
        {hostname ? (
          <div className="env-strip__hostname-row">
            <p className="env-strip__hostname">{hostname}</p>
            {url ? (
              <a
                className="icon-btn"
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${title} URL in a new tab`}
                title={`Open ${title} URL`}
              >
                <OpenIcon />
              </a>
            ) : null}
          </div>
        ) : null}
        <p className="env-strip__meta mono">
          <span>127.0.0.1:{environment.port}</span>
          <span>
            {environment.releaseId !== null ? (
              <>
                release <strong>{shortId(environment.releaseId)}</strong>
              </>
            ) : (
              "no release yet"
            )}
          </span>
        </p>
        {latestDeployment ? (
          <p className="env-strip__latest">
            Deploy{" "}
            <span className="mono text-12">{shortId(latestDeployment.id)}</span>{" "}
            at{" "}
            <span className="mono text-12">
              {shortSha(latestDeployment.sha)}
            </span>
          </p>
        ) : null}
        <p className="env-strip__latest">
          <a className="link-button" href={logsHref}>
            Open live logs
          </a>
        </p>
      </div>

      <button
        type="button"
        className={actionClass}
        onClick={onAction}
        disabled={actionDisabled}
        aria-expanded={actionExpanded}
      >
        {actionLabel}
      </button>
    </article>
  );
}
