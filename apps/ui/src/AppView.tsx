import { useCallback, useEffect, useState } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  Deployment,
  DeployTokenMeta,
  Environment,
  VersionInfo,
} from "@bunstation/shared";
import { api } from "./api.ts";
import { ErrorBanner } from "./Banner.tsx";
import { DeployForm } from "./DeployForm.tsx";
import { DeploymentsTable } from "./DeploymentsTable.tsx";
import { Dialog } from "./Dialog.tsx";
import { EnvSection } from "./EnvSection.tsx";
import { EnvironmentStrip } from "./EnvironmentStrip.tsx";
import {
  errorMessage,
  isActiveDeployment,
  publicHostname,
  shortSha,
} from "./format.ts";
import { TokensSection } from "./TokensSection.tsx";
import { VersionsSection } from "./VersionsSection.tsx";

interface AppViewProps {
  app: AppWithEnvironments;
  cloudflare: CloudflareStatus | null;
  onAppsChanged: () => Promise<AppWithEnvironments[]>;
  onDeleted: (appId: string) => Promise<void>;
}

interface PendingPromotion {
  version: VersionInfo;
  action: "promote" | "rollback";
}

export function AppView({
  app,
  cloudflare,
  onAppsChanged,
  onDeleted,
}: AppViewProps) {
  const [deployments, setDeployments] = useState<Deployment[] | null>(null);
  const [tokens, setTokens] = useState<DeployTokenMeta[] | null>(null);
  const [versions, setVersions] = useState<VersionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deployOpen, setDeployOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingPromotion, setPendingPromotion] =
    useState<PendingPromotion | null>(null);
  const [promotionError, setPromotionError] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const appId = app.id;

  const load = useCallback(async (): Promise<void> => {
    try {
      const [deploymentData, tokenData, versionData] = await Promise.all([
        api.deployments(appId),
        api.tokens(appId),
        api.versions(appId),
      ]);
      setDeployments(deploymentData.deployments);
      setTokens(tokenData.deployTokens);
      setVersions(versionData.versions);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }, [appId]);

  useEffect(() => {
    setDeployments(null);
    setTokens(null);
    setVersions(null);
    setError(null);
    setDeployOpen(false);
    setExpandedId(null);
    setPendingPromotion(null);
    setPromotionError(null);
    setPromoting(false);
    setDeleteOpen(false);
    setDeleteError(null);
    setDeleting(false);
    void load();
  }, [load]);

  const active =
    deployments?.some((deployment) => isActiveDeployment(deployment.status)) ??
    false;

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const [deploymentData, versionData] = await Promise.all([
            api.deployments(appId),
            api.versions(appId),
          ]);
          setDeployments(deploymentData.deployments);
          setVersions(versionData.versions);
          setError(null);
          await onAppsChanged();
        } catch (caught) {
          setError(errorMessage(caught));
        }
      })();
    }, 1300);
    return () => window.clearInterval(timer);
  }, [active, appId, onAppsChanged]);

  function handleQueued(deployment: Deployment): void {
    setDeployOpen(false);
    setExpandedId(deployment.id);
    setDeployments((current) => [
      deployment,
      ...(current ?? []).filter((item) => item.id !== deployment.id),
    ]);
    void onAppsChanged().catch((caught: unknown) =>
      setError(errorMessage(caught)),
    );
  }

  async function handlePromote(): Promise<void> {
    if (pendingPromotion === null || promoting) return;
    setPromoting(true);
    setPromotionError(null);
    try {
      const { deployment } = await api.promote(
        app.id,
        pendingPromotion.version.id,
      );
      setPendingPromotion(null);
      handleQueued(deployment);
    } catch (caught) {
      setPromotionError(errorMessage(caught));
    } finally {
      setPromoting(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteApp(app.id);
      setDeleteOpen(false);
      await onDeleted(app.id);
    } catch (caught) {
      setDeleteError(errorMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  const stagingEnvironment =
    app.environments.find((environment) => environment.name === "staging") ??
    null;
  const productionEnvironment =
    app.environments.find((environment) => environment.name === "production") ??
    null;
  const zoneName = cloudflare?.connected === true ? cloudflare.zoneName : null;
  const stagingSha =
    deployments?.find((deployment) => deployment.environment === "staging")
      ?.sha ?? "";
  const promoteCandidate =
    versions?.find(
      (version) => version.stagingCurrent && !version.productionCurrent,
    ) ?? null;

  return (
    <div className="app-view">
      <header className="app-head">
        <div>
          <h1 className="app-title">{app.name}</h1>
          <p className="app-repo">{app.repoUrl}</p>
        </div>
        <button
          type="button"
          className="btn btn--quiet btn--danger-text"
          onClick={() => {
            setDeleteError(null);
            setDeleteOpen(true);
          }}
        >
          Delete app
        </button>
      </header>

      <dl className="app-spec">
        <SpecItem
          label="Root"
          value={app.rootDirectory ?? "Repository root"}
          mono={app.rootDirectory !== null}
        />
        <SpecItem
          label="Entry"
          value={app.entry ?? "Auto-detected"}
          mono={app.entry !== null}
        />
        <SpecItem label="Health path" value={app.healthPath} mono />
        <SpecItem label="Staging branch" value={app.stagingBranch} mono />
      </dl>

      {error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : null}

      <section className="env-section" aria-label="Environments">
        <div className="env-grid">
          {stagingEnvironment ? (
            <EnvironmentStrip
              environment={stagingEnvironment}
              latestDeployment={
                deployments?.find(
                  (deployment) => deployment.environment === "staging",
                ) ?? null
              }
              hostname={
                zoneName !== null
                  ? publicHostname(app.name, "staging", zoneName)
                  : null
              }
              actionLabel={
                deployOpen ? "Close staging deploy form" : "Deploy to staging"
              }
              actionExpanded={deployOpen}
              onAction={() => setDeployOpen((current) => !current)}
            />
          ) : null}
          {productionEnvironment ? (
            <EnvironmentStrip
              environment={productionEnvironment}
              latestDeployment={
                deployments?.find(
                  (deployment) => deployment.environment === "production",
                ) ?? null
              }
              hostname={
                zoneName !== null
                  ? publicHostname(app.name, "production", zoneName)
                  : null
              }
              actionLabel={productionActionLabel(
                versions,
                promoteCandidate,
                stagingEnvironment,
              )}
              actionDisabled={promoteCandidate === null}
              onAction={() => {
                if (promoteCandidate === null) return;
                setPromotionError(null);
                setPendingPromotion({
                  version: promoteCandidate,
                  action: "promote",
                });
              }}
            />
          ) : null}
        </div>

        {deployOpen && stagingEnvironment ? (
          <DeployForm
            key="staging"
            app={app}
            environment={stagingEnvironment}
            initialSha={stagingSha}
            onCancel={() => setDeployOpen(false)}
            onQueued={handleQueued}
          />
        ) : null}
      </section>

      <EnvSection app={app} />

      <VersionsSection
        versions={versions}
        onAction={(version, action) => {
          setPromotionError(null);
          setPendingPromotion({ version, action });
        }}
      />

      <section className="sheet-section">
        <div className="section-head">
          <div>
            <h2 className="section-title">Deploys</h2>
            <p className="section-note">
              Newest first. Open a row to read its log.
            </p>
          </div>
        </div>

        {deployments === null ? (
          <p className="loading-note">Reading deploys...</p>
        ) : (
          <DeploymentsTable
            deployments={deployments}
            expandedId={expandedId}
            onToggle={(deploymentId) =>
              setExpandedId((current) =>
                current === deploymentId ? null : deploymentId,
              )
            }
          />
        )}
      </section>

      <TokensSection
        app={app}
        tokens={tokens}
        onTokenCreated={(token) =>
          setTokens((current) => [
            token,
            ...(current ?? []).filter((item) => item.id !== token.id),
          ])
        }
        onTokenRevoked={(token) =>
          setTokens((current) =>
            (current ?? []).map((item) =>
              item.id === token.id ? token : item,
            ),
          )
        }
      />

      <Dialog
        open={pendingPromotion !== null}
        onClose={() => {
          if (!promoting) setPendingPromotion(null);
        }}
        labelledBy="promotion-title"
      >
        {pendingPromotion ? (
          <div className="dialog-form">
            <header className="dialog-head">
              <h2 id="promotion-title" className="dialog-title">
                {pendingPromotion.action === "promote"
                  ? `Promote ${shortSha(pendingPromotion.version.gitSha)} to production?`
                  : `Roll back production to ${shortSha(pendingPromotion.version.gitSha)}?`}
              </h2>
              <p className="dialog-note">
                {pendingPromotion.action === "promote" ? (
                  <>
                    Production will start release{" "}
                    <span className="mono">
                      {shortSha(pendingPromotion.version.gitSha)}
                    </span>{" "}
                    from{" "}
                    <span className="mono">
                      {pendingPromotion.version.gitRef}
                    </span>
                    . It is the same artifact that is running on staging, so
                    nothing is rebuilt. If the health check fails, production
                    returns to its previous release.
                  </>
                ) : (
                  <>
                    Production will switch back to this earlier release{" "}
                    <span className="mono">
                      {shortSha(pendingPromotion.version.gitSha)}
                    </span>{" "}
                    from{" "}
                    <span className="mono">
                      {pendingPromotion.version.gitRef}
                    </span>
                    . If the health check fails, production returns to its
                    current release.
                  </>
                )}
              </p>
            </header>

            <div className="dialog-body">
              {promotionError ? (
                <p className="form-error" role="alert">
                  {promotionError}
                </p>
              ) : null}
            </div>

            <footer className="dialog-actions">
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => setPendingPromotion(null)}
                disabled={promoting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => void handlePromote()}
                disabled={promoting}
              >
                {promoting
                  ? pendingPromotion.action === "promote"
                    ? "Promoting..."
                    : "Rolling back..."
                  : pendingPromotion.action === "promote"
                    ? "Promote to production"
                    : "Roll back production"}
              </button>
            </footer>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={deleteOpen}
        onClose={() => {
          if (!deleting) setDeleteOpen(false);
        }}
        labelledBy="delete-app-title"
      >
        <div className="dialog-form">
          <header className="dialog-head">
            <h2 id="delete-app-title" className="dialog-title">
              Delete {app.name}?
            </h2>
            <p className="dialog-note">
              This removes the app, its environments, deploys and tokens from
              the control DB. Release files and app data under .data stay on
              disk.
            </p>
          </header>

          <div className="dialog-body">
            {deleteError ? (
              <p className="form-error" role="alert">
                {deleteError}
              </p>
            ) : null}
          </div>

          <footer className="dialog-actions">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => setDeleteOpen(false)}
              disabled={deleting}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void handleDelete()}
              disabled={deleting}
            >
              {deleting ? "Deleting..." : "Delete app"}
            </button>
          </footer>
        </div>
      </Dialog>
    </div>
  );
}

function productionActionLabel(
  versions: VersionInfo[] | null,
  promoteCandidate: VersionInfo | null,
  stagingEnvironment: Environment | null,
): string {
  if (versions === null) return "Loading versions...";
  if (promoteCandidate !== null) return "Promote staging release";
  if (stagingEnvironment !== null && stagingEnvironment.releaseId !== null) {
    return "Production is up to date";
  }
  return "Nothing to promote yet";
}

function SpecItem({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="spec-item">
      <dt>{label}</dt>
      <dd className={mono ? "mono" : "cell-soft"}>{value}</dd>
    </div>
  );
}
