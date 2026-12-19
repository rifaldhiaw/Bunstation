import type { Deployment, Environment } from "@bunstation/shared";
import {
  deploymentStatusMeta,
  environmentTitle,
  shortId,
  shortSha,
} from "./format.ts";
import { EyeIcon, GlobeIcon } from "./icons.tsx";

interface EnvironmentStripProps {
  environment: Environment;
  latestDeployment: Deployment | null;
  hostname?: string | null;
  actionLabel: string;
  actionDisabled?: boolean;
  actionExpanded?: boolean;
  onAction: () => void;
}

export function EnvironmentStrip({
  environment,
  latestDeployment,
  hostname = null,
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
      ? "btn btn--primary env-strip__action"
      : "btn btn--quiet env-strip__action";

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
          <p className="env-strip__hostname">{hostname}</p>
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
            Deploy <span className="mono">{shortId(latestDeployment.id)}</span>{" "}
            at <span className="mono">{shortSha(latestDeployment.sha)}</span>
          </p>
        ) : null}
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
