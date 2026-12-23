import { useState } from "react";
import type { ReactNode } from "react";
import type { CloudflareStatus, GitHubStatus } from "@bunstation/shared";
import { api, type Meta } from "../lib/api.ts";
import { CloudflareConnectForm } from "./CloudflareConnectForm.tsx";
import { GitHubConnectForm } from "./GitHubConnectForm.tsx";
import { CheckIcon, ChevronIcon } from "../components/icons.tsx";
import { useAsyncAction } from "../lib/useAsyncAction.ts";

type SetupStepId = "cloudflare" | "github" | "app";
type ChipTone = "active" | "done" | "idle";
type StepState = "done" | "active" | "idle";

interface SetupGuideProps {
  meta: Meta | null;
  cloudflare: CloudflareStatus | null;
  github: GitHubStatus | null;
  onCloudflareStatus: (status: CloudflareStatus) => void;
  onGithubStatus: (status: GitHubStatus) => void;
  onNewApp: () => void;
  onSkip: () => void;
}

export function SetupGuide({
  meta,
  cloudflare,
  github,
  onCloudflareStatus,
  onGithubStatus,
  onNewApp,
  onSkip,
}: SetupGuideProps) {
  const cloudflareStatus = cloudflare?.connected === true ? cloudflare : null;
  const githubStatus = github?.connected === true ? github : null;
  const nextStep = defaultStep(cloudflare, github);
  const [manualStep, setManualStep] = useState<SetupStepId | "none" | null>(
    null,
  );
  const openStep = manualStep === "none" ? null : (manualStep ?? nextStep);
  const syncAction = useAsyncAction<"sync">();

  const cloudflareState = stepState(
    cloudflareStatus !== null,
    nextStep,
    "cloudflare",
  );
  const githubState = stepState(githubStatus !== null, nextStep, "github");
  const appState = stepState(false, nextStep, "app");

  const zoneName =
    cloudflareStatus !== null && cloudflareStatus.mode === "api"
      ? cloudflareStatus.zoneName
      : null;
  const githubLogin =
    githubStatus !== null && githubStatus.login !== null
      ? githubStatus.login
      : "GitHub";

  function toggleStep(step: SetupStepId): void {
    setManualStep((current) =>
      (current === "none" ? null : (current ?? nextStep)) === step
        ? "none"
        : step,
    );
  }

  function handleCloudflareConnected(status: CloudflareStatus): void {
    setManualStep(null);
    onCloudflareStatus(status);
  }

  function handleGithubConnected(status: GitHubStatus): void {
    setManualStep(null);
    onGithubStatus(status);
  }

  async function handleGithubSync(): Promise<void> {
    await syncAction.run("sync", async () => {
      const result = await api.syncGitHub();
      onGithubStatus(result.github);
    });
  }

  const cloudflareChip = cloudflareChipMeta(
    cloudflareStatus !== null,
    nextStep === "cloudflare",
  );
  const githubChip = githubChipMeta(
    githubStatus !== null,
    nextStep === "github",
    cloudflareStatus,
  );
  const appChip =
    nextStep === "app"
      ? { label: "Last step", tone: "active" as const }
      : { label: "Last step", tone: "idle" as const };

  return (
    <div className="flex max-w-920 flex-col">
      <header className="flex flex-wrap items-end justify-between gap-x-24 gap-y-14 mb-18 lt-720:items-start">
        <div>
          <h1 className="page-title">Set up this station</h1>
          <p className="view-sub">
            Three things to do once, in order, ending with your first app.
            Bunstation is already installed; this guide disappears as soon as an
            app exists.
          </p>
        </div>
        <button
          type="button"
          className="btn btn--quiet btn--small"
          onClick={onSkip}
        >
          Skip setup
        </button>
      </header>

      <div className="card flex flex-wrap items-center gap-x-18 gap-y-8 p-12 px-16 text-125">
        <span className="status-inline">
          <span className="lamp" data-tone="live" aria-hidden="true" />
          <span className="status-text" data-tone="live">
            Station installed
          </span>
        </span>
        {meta !== null ? (
          <span className="flex flex-wrap gap-x-14 gap-y-4 mono text-115 text-ink-3">
            <span>Bunstation {meta.version}</span>
            <span>Bun {meta.bunVersion}</span>
            <span>Control 127.0.0.1:{meta.managementPort}</span>
            <span>Deploy API 127.0.0.1:{meta.deployPort}</span>
          </span>
        ) : null}
      </div>

      <div className="list-card mt-16">
        <SetupStep
          id="cloudflare"
          number={1}
          title="Connect Cloudflare"
          summary="Public URLs for every app, plus one hooks.<zone> address for GitHub pushes and CI deploys."
          state={cloudflareState}
          chip={cloudflareChip}
          open={openStep === "cloudflare"}
          onToggle={() => toggleStep("cloudflare")}
          meta={
            cloudflareStatus !== null ? (
              <>
                <span>
                  {cloudflareStatus.mode === "token"
                    ? "Tunnel token"
                    : (cloudflareStatus.zoneName ?? "Zone connected")}
                </span>
                <span>
                  {cloudflareStatus.cloudflaredRunning
                    ? "cloudflared running"
                    : "cloudflared not running"}
                </span>
              </>
            ) : null
          }
        >
          {cloudflareStatus !== null ? (
            <>
              <dl className="facts grid-cols-3 gap-14 card bg-paper rounded-md p-14 px-16 lt-900:grid-cols-1 lt-900:gap-10">
                <div>
                  <dt>Mode</dt>
                  <dd>
                    {cloudflareStatus.mode === "token"
                      ? "Tunnel token"
                      : "Zone and API token"}
                  </dd>
                </div>
                {cloudflareStatus.zoneName !== null ? (
                  <div>
                    <dt>Zone</dt>
                    <dd className="mono">{cloudflareStatus.zoneName}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Connector</dt>
                  <dd>
                    <span className="status-inline">
                      <span
                        className="lamp"
                        data-tone={
                          cloudflareStatus.cloudflaredRunning
                            ? "live"
                            : "failed"
                        }
                        aria-hidden="true"
                      />
                      <span
                        className="status-text"
                        data-tone={
                          cloudflareStatus.cloudflaredRunning
                            ? "live"
                            : "failed"
                        }
                      >
                        {cloudflareStatus.cloudflaredRunning
                          ? "cloudflared running"
                          : "cloudflared not running"}
                      </span>
                    </span>
                  </dd>
                </div>
              </dl>

              {!cloudflareStatus.cloudflaredRunning ? (
                <p className="notice notice--warn">
                  cloudflared is not running
                  {cloudflareStatus.cloudflaredError
                    ? `: ${cloudflareStatus.cloudflaredError}`
                    : "."}{" "}
                  Apps stay unreachable until it starts. Open Cloudflare and run
                  Sync DNS and tunnel.
                </p>
              ) : null}
              {cloudflareStatus.lastSyncError ? (
                <p className="notice notice--warn">
                  Cloudflare sync: {cloudflareStatus.lastSyncError}
                </p>
              ) : null}

              {cloudflareStatus.mode === "token" ? (
                <p className="notice">
                  In token mode you add public hostnames on the tunnel in
                  Cloudflare and point them at each app environment's{" "}
                  <span className="mono">127.0.0.1:&lt;port&gt;</span>.
                  Automatic GitHub webhooks need a zone, so switch to Zone and
                  API token if you want push-to-deploy.
                </p>
              ) : (
                <p className="notice">
                  Bunstation keeps the tunnel, DNS records and{" "}
                  <span className="mono">hooks.&lt;zone&gt;</span> ingress in
                  sync. New apps get their hostnames as you add them.
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-x-16 gap-y-10">
                <p className="body-note">
                  <strong>Next:</strong>{" "}
                  {nextStep === "github"
                    ? "connect GitHub so pushes to an app set to deploy on push build staging automatically."
                    : "add your first app."}
                </p>
                <div className="actions">
                  <a className="btn btn--quiet btn--small" href="#/cloudflare">
                    Open Cloudflare
                  </a>
                  {nextStep === "github" ? (
                    <button
                      type="button"
                      className="btn btn--primary btn--small"
                      onClick={() => setManualStep("github")}
                    >
                      Connect GitHub
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary btn--small"
                      onClick={() => setManualStep("app")}
                    >
                      Add your first app
                    </button>
                  )}
                </div>
              </div>
            </>
          ) : (
            <>
              <p className="body-note text-14">
                Start here. Cloudflare gives Bunstation the public side: one
                tunnel, DNS records for every app, and{" "}
                <span className="mono">hooks.&lt;zone&gt;</span> where GitHub
                pushes and CI deploys arrive. Without it, apps only listen on{" "}
                <span className="mono">127.0.0.1</span> through your SSH tunnel.
              </p>
              <CloudflareConnectForm
                embedded
                onConnected={handleCloudflareConnected}
              />
              <div className="flex flex-wrap items-center justify-between gap-x-16 gap-y-10">
                <p className="body-note">
                  <strong>Next:</strong>{" "}
                  {githubStatus === null
                    ? "connect GitHub for push deploys to staging."
                    : "add your first app. Webhooks sync once Cloudflare is connected."}
                </p>
                <button
                  type="button"
                  className="btn btn--quiet btn--small"
                  onClick={() => setManualStep("app")}
                >
                  Skip to adding your first app
                </button>
              </div>
            </>
          )}
        </SetupStep>

        <SetupStep
          id="github"
          number={2}
          title="Connect GitHub"
          summary="Push-to-deploy for apps set to deploy on push, with one webhook per repository kept in sync for you."
          state={githubState}
          chip={githubChip}
          open={openStep === "github"}
          onToggle={() => toggleStep("github")}
          meta={
            githubStatus !== null ? (
              <>
                <span>Connected as {githubLogin}</span>
                <span>
                  {githubStatus.webhookUrl !== null
                    ? "webhooks ready"
                    : "waiting for a Cloudflare zone"}
                </span>
              </>
            ) : null
          }
        >
          {githubStatus !== null ? (
            <>
              <dl className="facts grid-cols-3 gap-14 card bg-paper rounded-md p-14 px-16 lt-900:grid-cols-1 lt-900:gap-10">
                <div>
                  <dt>Account</dt>
                  <dd className="mono">{githubLogin}</dd>
                </div>
                <div>
                  <dt>Webhooks</dt>
                  <dd>
                    {githubStatus.webhookUrl !== null
                      ? "Ready for each push app you add"
                      : "Waiting for a Cloudflare zone"}
                  </dd>
                </div>
                {githubStatus.webhookUrl !== null ? (
                  <div>
                    <dt>URL</dt>
                    <dd className="mono">{githubStatus.webhookUrl}</dd>
                  </div>
                ) : null}
              </dl>

              {githubStatus.lastSyncError ? (
                <>
                  <p className="notice notice--warn">
                    Webhook sync is waiting: {githubStatus.lastSyncError}
                  </p>
                  {syncAction.error ? (
                    <p className="form-error" role="alert">
                      {syncAction.error}
                    </p>
                  ) : null}
                  <div className="actions">
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={() => void handleGithubSync()}
                      disabled={syncAction.busy !== null}
                    >
                      {syncAction.busy === "sync"
                        ? "Syncing..."
                        : "Try webhook sync"}
                    </button>
                  </div>
                </>
              ) : null}

              {cloudflareStatus === null ? (
                <p className="notice notice--warn">
                  Cloudflare is not connected yet, so GitHub has nowhere to
                  deliver pushes. Bunstation syncs webhooks as soon as
                  Cloudflare is connected.
                </p>
              ) : cloudflareStatus.mode === "token" ? (
                <p className="notice">
                  Cloudflare is in token mode, so Bunstation has no zone name
                  for <span className="mono">hooks.&lt;zone&gt;</span>. Webhooks
                  stay pending until Cloudflare is connected with Zone and API
                  token; until then deploy from the app page or with a deploy
                  token.
                </p>
              ) : null}

              <p className="hint">
                Public repos build as they are. For private repos, also set{" "}
                <span className="mono">BUNSTATION_GITHUB_TOKEN</span> in the
                agent's environment (
                <span className="mono">/etc/bunstation/agent.env</span> on a
                VPS) and restart the agent; the dashboard token manages webhooks
                only.
              </p>

              <div className="flex flex-wrap items-center justify-between gap-x-16 gap-y-10">
                <p className="body-note">
                  <strong>Next:</strong>{" "}
                  {nextStep === "cloudflare"
                    ? "connect Cloudflare so hooks.<zone> has a hostname; your GitHub token is already saved."
                    : nextStep === "github"
                      ? "retry webhook sync above, or add your first app and connect a zone later."
                      : cloudflareStatus !== null &&
                          cloudflareStatus.mode === "api"
                        ? "add your first app. Pushing a push app's staging branch builds staging; promote that release to production when it looks right."
                        : "add your first app. Automatic push webhooks start after Cloudflare is connected with a zone; apps set to deploy from CI use deploy tokens."}
                </p>
                <div className="actions">
                  <a className="btn btn--quiet btn--small" href="#/github">
                    Open GitHub
                  </a>
                  <button
                    type="button"
                    className="btn btn--primary btn--small"
                    onClick={() => setManualStep("app")}
                  >
                    Add your first app
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <p className="body-note text-14">
                Connect GitHub after Cloudflare. Bunstation creates one push
                webhook per app set to deploy on push at{" "}
                <span className="mono">
                  https://
                  {zoneName !== null ? `hooks.${zoneName}` : "hooks.<zone>"}
                  /github
                </span>
                , so pushing to an app's staging branch builds staging. You can
                skip this and deploy manually from the app page or with a deploy
                token for CI.
              </p>

              {cloudflareStatus === null ? (
                <p className="notice notice--warn">
                  Connect Cloudflare first so{" "}
                  <span className="mono">hooks.&lt;zone&gt;</span> has a home.
                  You can still paste a token now; webhooks sync once Cloudflare
                  is connected.
                </p>
              ) : cloudflareStatus.mode === "token" ? (
                <p className="notice notice--warn">
                  Cloudflare is in token mode, which has no zone name for{" "}
                  <span className="mono">hooks.&lt;zone&gt;</span>. You can
                  connect GitHub now, but webhooks stay pending until Cloudflare
                  is switched to Zone and API token.
                </p>
              ) : null}

              <GitHubConnectForm embedded onConnected={handleGithubConnected} />

              <p className="hint">
                Public repos build as they are. For private repos, also set{" "}
                <span className="mono">BUNSTATION_GITHUB_TOKEN</span> in the
                agent's environment (
                <span className="mono">/etc/bunstation/agent.env</span> on a
                VPS) and restart the agent; the dashboard token manages webhooks
                only.
              </p>

              <div className="flex flex-wrap items-center justify-between gap-x-16 gap-y-10">
                <p className="body-note">
                  <strong>Next:</strong> add your first app.
                </p>
                <button
                  type="button"
                  className="btn btn--quiet btn--small"
                  onClick={() => setManualStep("app")}
                >
                  Skip GitHub for now
                </button>
              </div>
            </>
          )}
        </SetupStep>

        <SetupStep
          id="app"
          number={3}
          title="Add your first app"
          summary="Point Bunstation at a GitHub repo. It creates Preview and Public environments on free loopback ports."
          state={appState}
          chip={appChip}
          open={openStep === "app"}
          onToggle={() => toggleStep("app")}
        >
          <p className="body-note text-14">
            Last step. Pick a GitHub repo and Bunstation creates both
            environments on free loopback ports. This guide is replaced by your
            app list once the app exists.
          </p>

          <ul className="setup-consequences">
            <li>
              {cloudflareStatus === null ? (
                <>
                  Cloudflare is not connected yet, so the app has no public
                  hostname; it listens on{" "}
                  <span className="mono">127.0.0.1</span> through your SSH
                  tunnel. You can connect Cloudflare later and the app picks it
                  up.
                </>
              ) : cloudflareStatus.mode === "token" ? (
                <>
                  Cloudflare is in token mode: add public hostnames on the
                  tunnel in Cloudflare, pointing at each environment's{" "}
                  <span className="mono">127.0.0.1:&lt;port&gt;</span>.
                </>
              ) : (
                <>
                  Cloudflare hostnames will be{" "}
                  <span className="mono">
                    {`<app>.${zoneName ?? "example.com"}`}
                  </span>{" "}
                  for Public and{" "}
                  <span className="mono">
                    {`<app>-staging.${zoneName ?? "example.com"}`}
                  </span>{" "}
                  for Preview, with DNS and tunnel ingress created for you.
                </>
              )}
            </li>
            <li>
              {githubStatus === null ? (
                <>
                  No GitHub webhook yet: deploy a commit from the app page with
                  its full ref and SHA, or create a deploy token in app Settings
                  for CI. Connect GitHub later for push-to-deploy.
                </>
              ) : cloudflareStatus === null ||
                cloudflareStatus.mode === "token" ||
                githubStatus.lastSyncError !== null ? (
                <>
                  GitHub is connected, but push webhooks are not ready yet
                  (waiting for a Cloudflare zone or a successful sync). Until
                  then, deploy from the app page or with a deploy token.
                </>
              ) : (
                <>
                  Bunstation creates a push webhook for the repo; pushing to the
                  staging branch builds staging.
                </>
              )}
            </li>
          </ul>

          <div className="flex flex-col gap-10">
            <p className="body-note">
              <strong>After you add it:</strong> open the app, deploy a commit
              to staging (push to its staging branch, or use Deploy to staging
              on the page), read the build log, then promote that staging
              release to production. Production only flips after its health
              check passes.
            </p>
            <div className="actions">
              <button
                type="button"
                className="btn btn--primary"
                onClick={onNewApp}
              >
                Add your first app
              </button>
            </div>
          </div>

          <p className="hint">
            You can change the root directory, entry file, health path and
            staging branch in the app's Settings later. Custom domains and
            deploy tokens live there too.
          </p>
        </SetupStep>
      </div>

      <p className="body-note mt-14">
        Everything on this page happens once per station. After your first app,
        the Apps screen becomes your app list.
      </p>

      <section
        className="sheet-section mt-26"
        aria-labelledby="setup-extras-title"
      >
        <div className="section-head">
          <div>
            <h2 id="setup-extras-title" className="section-title">
              Optional, anytime
            </h2>
            <p className="section-note">
              These can wait until after your first app.
            </p>
          </div>
        </div>
        <div className="list-card">
          <div className="list-row flex flex-wrap items-center justify-between gap-x-20 gap-y-12">
            <div>
              <h3 className="card-title">Failed deploy alerts</h3>
              <p className="body-note mt-4">
                Bunstation POSTs a JSON webhook when a deploy fails. Set the URL
                under Activity.
              </p>
            </div>
            <a className="btn btn--quiet btn--small" href="#/activity">
              Open Activity
            </a>
          </div>
          <div className="list-row flex flex-wrap items-center justify-between gap-x-20 gap-y-12">
            <div>
              <h3 className="card-title">Another Bun runtime</h3>
              <p className="body-note mt-4">
                {meta !== null
                  ? `Bun ${meta.bunVersion} is installed and builds every new release. Install a different version under Runtime.`
                  : "Install a different Bun version under Runtime when you need one."}
              </p>
            </div>
            <a className="btn btn--quiet btn--small" href="#/runtime">
              Open Runtime
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}

function defaultStep(
  cloudflare: CloudflareStatus | null,
  github: GitHubStatus | null,
): SetupStepId {
  if (cloudflare?.connected !== true) return "cloudflare";
  if (github?.connected !== true) {
    return cloudflare.mode === "token" ? "app" : "github";
  }
  if (cloudflare.mode !== "token" && github.lastSyncError !== null) {
    return "github";
  }
  return "app";
}

function stepState(
  done: boolean,
  nextStep: SetupStepId,
  step: SetupStepId,
): StepState {
  if (done) return "done";
  return nextStep === step ? "active" : "idle";
}

function cloudflareChipMeta(
  done: boolean,
  isNext: boolean,
): { label: string; tone: ChipTone } {
  if (done) return { label: "Connected", tone: "done" };
  if (isNext) return { label: "Next step", tone: "active" };
  return { label: "First", tone: "idle" };
}

function githubChipMeta(
  done: boolean,
  isNext: boolean,
  cloudflare: CloudflareStatus | null,
): { label: string; tone: ChipTone } {
  if (done) return { label: "Connected", tone: "done" };
  if (isNext) return { label: "Next step", tone: "active" };
  if (cloudflare === null) return { label: "After Cloudflare", tone: "idle" };
  if (cloudflare.mode === "token") return { label: "Optional", tone: "idle" };
  return { label: "Next step", tone: "active" };
}

interface SetupStepProps {
  id: SetupStepId;
  number: number;
  title: string;
  summary: string;
  state: StepState;
  chip: { label: string; tone: ChipTone };
  open: boolean;
  meta?: ReactNode;
  onToggle: () => void;
  children: ReactNode;
}

function SetupStep({
  id,
  number,
  title,
  summary,
  state,
  chip,
  open,
  meta,
  onToggle,
  children,
}: SetupStepProps) {
  const titleId = `setup-${id}-title`;
  const bodyId = `setup-${id}-body`;
  return (
    <section
      className="setup-step"
      data-state={state}
      data-open={open}
      aria-labelledby={titleId}
    >
      <button
        type="button"
        className="setup-step__toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        <span className="setup-step__mark" aria-hidden="true">
          {state === "done" ? <CheckIcon /> : number}
        </span>
        <span className="flex min-w-0 flex-col gap-4">
          <span className="flex flex-wrap items-center gap-x-10 gap-y-6">
            <span
              id={titleId}
              className="card-title"
              role="heading"
              aria-level={2}
            >
              {title}
            </span>
            <span className="setup-chip" data-tone={chip.tone}>
              {chip.label}
            </span>
          </span>
          <span className="body-note">{summary}</span>
          {meta ? (
            <span className="flex flex-wrap gap-x-12 gap-y-3 wrap-anywhere mono text-115 text-ink-3">
              {meta}
            </span>
          ) : null}
        </span>
        <ChevronIcon className="setup-step__chevron" />
      </button>
      <div
        id={bodyId}
        className="setup-step__body"
        hidden={!open}
        role="region"
        aria-labelledby={titleId}
      >
        {open ? children : null}
      </div>
    </section>
  );
}
