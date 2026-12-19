import type { Deployment, Environment } from "@bunstation/shared";
import {
  deploymentStatusMeta,
  environmentTitle,
  shortId,
  shortSha,
} from "./format.ts";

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

  return (
    <article className="env-strip" data-env={environment.name}>
      <div className="env-strip__stub">
        <span className="env-strip__platform">{title}</span>
        <div className="env-strip__state">
          <span className="lamp" data-tone={status.tone} aria-hidden="true" />
          <span className="env-strip__status" data-tone={status.tone}>
            {status.label}
          </span>
        </div>
      </div>

      <div className="env-strip__body">
        <div className="env-strip__top">
          <div className="env-strip__facts">
            {hostname ? (
              <p className="env-strip__hostname">{hostname}</p>
            ) : null}
            <p className="env-strip__port">127.0.0.1:{environment.port}</p>
            <p className="env-strip__release">
              {environment.releaseId !== null ? (
                <>
                  Release{" "}
                  <span className="mono">{shortId(environment.releaseId)}</span>
                </>
              ) : (
                "No release yet"
              )}
            </p>
          </div>
          {latestDeployment ? (
            <p className="env-strip__latest">
              Deploy{" "}
              <span className="mono">{shortId(latestDeployment.id)}</span> at{" "}
              <span className="mono">{shortSha(latestDeployment.sha)}</span>
            </p>
          ) : null}
        </div>

        <button
          type="button"
          className="btn btn--quiet env-strip__action"
          onClick={onAction}
          disabled={actionDisabled}
          aria-expanded={actionExpanded}
        >
          {actionLabel}
        </button>
      </div>
    </article>
  );
}
