import { useCallback, useEffect, useState } from "react";
import type {
  AppWithEnvironments,
  CloudflareStatus,
  Deployment,
  DeployTokenMeta,
  Environment,
  EnvironmentName,
  VersionInfo,
} from "@bunstation/shared";
import { api } from "../lib/api.ts";
import { ErrorBanner } from "../components/Banner.tsx";
import { CustomDomainsSection } from "../sections/CustomDomainsSection.tsx";
import { AppSettingsSection } from "../sections/AppSettingsSection.tsx";
import { DeployForm } from "../sections/DeployForm.tsx";
import { DeploymentsTable } from "../sections/DeploymentsTable.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { EnvSection } from "../sections/EnvSection.tsx";
import { EnvironmentStrip } from "../components/EnvironmentStrip.tsx";
import { HostnamesSection } from "../sections/HostnamesSection.tsx";
import { LogsSection } from "../sections/LogsSection.tsx";
import {
  errorMessage,
  isActiveDeployment,
  publicHostname,
  shortSha,
} from "../lib/format.ts";
import { SnapshotsSection } from "../sections/SnapshotsSection.tsx";
import { TokensSection } from "../sections/TokensSection.tsx";
import { VersionsSection } from "../sections/VersionsSection.tsx";
import { appHash, type AppTab } from "../lib/route.ts";

interface AppViewProps {
  app: AppWithEnvironments;
  tab: AppTab;
  logsEnvironment?: EnvironmentName;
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
  tab,
  logsEnvironment,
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
  const stagingHostname =
    zoneName !== null && stagingEnvironment !== null
      ? publicHostname(
          app.name,
          "staging",
          zoneName,
          stagingEnvironment.subdomain,
        )
      : null;
  const productionHostname =
    zoneName !== null && productionEnvironment !== null
      ? publicHostname(
          app.name,
          "production",
          zoneName,
          productionEnvironment.subdomain,
        )
      : null;
  const stagingSha =
    deployments?.find((deployment) => deployment.environment === "staging")
      ?.sha ?? "";
  const promoteCandidate =
    versions?.find(
      (version) => version.stagingCurrent && !version.productionCurrent,
    ) ?? null;

  return (
    <div className="flex flex-col">
      <header className="flex items-start justify-between gap-20 lt-900:flex-col lt-900:gap-12">
        <div>
          <h1 className="page-title">{app.name}</h1>
          <p className="mt-8 mono wrap-anywhere text-125 text-ink-2">
            {app.repoUrl}
          </p>
        </div>
      </header>

      <div className="app-tabs" role="group" aria-label="App sections">
        <a
          className="app-tab"
          href={appHash(app.id)}
          data-active={tab === "overview"}
          aria-current={tab === "overview" ? "page" : undefined}
        >
          Overview
        </a>
        <a
          className="app-tab"
          href={appHash(app.id, "logs")}
          data-active={tab === "logs"}
          aria-current={tab === "logs" ? "page" : undefined}
        >
          Logs
        </a>
        <a
          className="app-tab"
          href={appHash(app.id, "settings")}
          data-active={tab === "settings"}
          aria-current={tab === "settings" ? "page" : undefined}
        >
          Settings
        </a>
      </div>

      {error ? (
        <ErrorBanner message={error} onRetry={() => void load()} />
      ) : null}

      {tab === "overview" ? (
        <div className="min-w-0" role="region" aria-label="Overview">
          {deployments !== null &&
          deployments.length === 0 &&
          (versions?.length ?? 0) === 0 ? (
            <p className="notice mt-22">
              {app.deployMode === "ci" ? (
                <>
                  No deploys yet. Start one from CI with a deploy token, or
                  deploy above, and Bunstation builds it on staging. When it
                  looks right, promote that release here.
                </>
              ) : (
                <>
                  No deploys yet. Push to{" "}
                  <span className="mono">{app.stagingBranch}</span> (or deploy
                  above) and Bunstation builds it on staging. When it looks
                  right, promote that release here.
                </>
              )}
            </p>
          ) : null}
          <section
            className="env-section mt-26"
            aria-labelledby="env-section-title"
          >
            <div className="section-head">
              <div>
                <h2 id="env-section-title" className="section-title">
                  Environments
                </h2>
                <p className="section-note">
                  {app.deployMode === "ci"
                    ? "Staging is your preview: your CI calls the deploy API with a deploy token and it builds there."
                    : "Staging is your preview: push to main and it builds there."}{" "}
                  Production is public, and only moves when you promote a
                  release that is live on staging.
                </p>
              </div>
            </div>
            <div className="env-grid">
              {stagingEnvironment ? (
                <EnvironmentStrip
                  environment={stagingEnvironment}
                  latestDeployment={
                    deployments?.find(
                      (deployment) => deployment.environment === "staging",
                    ) ?? null
                  }
                  hostname={stagingHostname}
                  url={
                    stagingHostname !== null
                      ? `https://${stagingHostname}`
                      : null
                  }
                  logsHref={appHash(app.id, "logs", "staging")}
                  actionLabel={
                    deployOpen
                      ? "Close staging deploy form"
                      : "Deploy to staging"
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
                  hostname={productionHostname}
                  url={
                    productionHostname !== null
                      ? `https://${productionHostname}`
                      : null
                  }
                  logsHref={appHash(app.id, "logs", "production")}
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

            {versions !== null && promoteCandidate === null ? (
              <p className="notice mt-14">
                Promote turns on once a release is live on staging and
                production is not already running it.
              </p>
            ) : null}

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
        </div>
      ) : tab === "logs" ? (
        <div className="min-w-0" role="region" aria-label="Logs">
          <LogsSection
            key={`${app.id}:${logsEnvironment ?? "staging"}`}
            app={app}
            environment={logsEnvironment ?? "staging"}
          />
        </div>
      ) : (
        <div className="min-w-0" role="region" aria-label="Settings">
          <AppSettingsSection app={app} onAppsChanged={onAppsChanged} />

          <EnvSection app={app} zoneName={zoneName} />

          <HostnamesSection
            app={app}
            cloudflare={cloudflare}
            onAppsChanged={onAppsChanged}
          />

          <CustomDomainsSection app={app} cloudflare={cloudflare} />

          <SnapshotsSection app={app} />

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

          <section className="sheet-section" aria-labelledby="danger-title">
            <div className="section-head">
              <div>
                <h2 id="danger-title" className="section-title">
                  Delete app
                </h2>
                <p className="section-note">
                  This removes the app, its environments, deploys and tokens
                  from the control DB, and deletes its releases, snapshots and
                  app data under .data.
                </p>
              </div>
            </div>
            <div className="card flex flex-wrap items-center justify-between gap-x-24 gap-y-14 p-18 px-20">
              <div>
                <p className="card-title">Delete {app.name}</p>
                <p className="body-note mt-4">
                  The app leaves the dashboard for good. Its release files,
                  snapshots and data are deleted from the VPS; snapshot copies
                  uploaded to S3 stay.
                </p>
              </div>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => {
                  setDeleteError(null);
                  setDeleteOpen(true);
                }}
              >
                Delete app
              </button>
            </div>
          </section>
        </div>
      )}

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
              the control DB, and deletes its release files, snapshots and app
              data under .data.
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
