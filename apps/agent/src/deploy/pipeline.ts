import type { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  formatBytes,
  type App,
  type AppWithEnvironments,
  type ColorSlot,
  type Deployment,
  type Environment,
  type EnvironmentName,
  type EnvTemplate,
  type Release,
  type SnapshotInfo,
  type SnapshotRestoreResult,
} from "@bunstation/shared";
import type { AppService } from "../services/apps.ts";
import { ARTIFACT_SCRIPT_SOURCE } from "./artifact-script.ts";
import { LocalBuilder, type Builder } from "./builder.ts";
import { resolveReleasePlan } from "./build-config.ts";
import { runCommand } from "../lib/command-runner.ts";
import type {
  DeployContext,
  DeployRunResult,
  DeployRunner,
} from "../services/deploy-queue.ts";
import type { EnvVarsService } from "../services/env-vars.ts";
import { errorMessage, HttpError } from "../lib/errors.ts";
import { colorPort, FrontDoor } from "./frontdoor.ts";
import { newId, nowIso } from "../lib/ids.ts";
import { appPaths, envDataDir, type AppPaths } from "../lib/paths.ts";
import {
  detectEnvTemplate,
  diagnoseDeploymentFailure,
  missingTemplateKeys,
} from "../lib/env-template.ts";
import type { EnvTemplateService } from "../services/env-templates.ts";
import type { ReleaseService } from "../services/releases.ts";
import type { RuntimesService } from "../services/runtimes.ts";
import type { SnapshotsService } from "../services/snapshots.ts";
import type { RuntimeLogService } from "../services/runtime-logs.ts";
import type { SourceFetcher } from "./source.ts";
import { staticFileResponse } from "./static-files.ts";
import type { RunSpec, Supervisor } from "./supervisor.ts";
import { isRecord } from "../lib/validation.ts";

export interface DeployPipelineDeps {
  db: Database;
  apps: AppService;
  releases: ReleaseService;
  envs?: EnvVarsService;
  envTemplates?: EnvTemplateService;
  snapshots: SnapshotsService;
  runtimeLogs?: RuntimeLogService;
}

export interface DeployPipelineOptions {
  dataDir: string;
  bunPath: string;
  sourceFetcher: SourceFetcher;
  supervisor: Supervisor;
  healthTimeoutMs?: number;
  healthPollMs?: number;
  commandTimeoutMs?: number;
  releaseRetention?: number;
  frontDoor?: FrontDoor;
  runtimes?: RuntimesService;
  builder?: Builder;
}

// Bundle and AOT releases copy the app's runtime folders beside the entry so
// cwd-relative lookups (migrations, templates, data seeds) keep working like a
// source release. Source trees, dependencies and build output stay out.
const NON_RUNTIME_DIRS = new Set([
  "node_modules",
  "src",
  "dist",
  "build",
  "out",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "docs",
  "public",
]);

export class DeployPipeline implements DeployRunner {
  private readonly healthTimeoutMs: number;
  private readonly healthPollMs: number;
  private readonly commandTimeoutMs: number;
  private readonly releaseRetention: number;
  private readonly frontDoor: FrontDoor;
  private readonly builder: Builder;

  constructor(
    private readonly deps: DeployPipelineDeps,
    private readonly options: DeployPipelineOptions,
  ) {
    this.healthTimeoutMs = options.healthTimeoutMs ?? 15000;
    this.healthPollMs = options.healthPollMs ?? 200;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 300000;
    this.releaseRetention = options.releaseRetention ?? 5;
    this.frontDoor = options.frontDoor ?? new FrontDoor();
    this.builder = options.builder ?? new LocalBuilder();
    if (!Number.isInteger(this.releaseRetention) || this.releaseRetention < 1) {
      throw new Error(
        `Release retention must be a positive integer: ${this.releaseRetention}`,
      );
    }
  }

  async run(
    deployment: Deployment,
    context: DeployContext,
  ): Promise<DeployRunResult> {
    const recent: string[] = [];
    const rawLog = context.log;
    const log = (line: string): void => {
      recent.push(line);
      if (recent.length > 200) recent.shift();
      rawLog(line);
    };
    const deployContext: DeployContext = { log, signal: context.signal };
    const state = { missingEnvKeys: [] as string[] };
    try {
      return await this.runDeployment(deployment, deployContext, state);
    } catch (error) {
      const failure = errorMessage(error);
      const artifactMode =
        this.deps.apps.findById(deployment.appId)?.artifactMode ?? "source";
      const hints = diagnoseDeploymentFailure(recent, failure, artifactMode);
      if (state.missingEnvKeys.length > 0) {
        hints.push(
          `Missing env vars from the template: ${state.missingEnvKeys.join(", ")}. Set them in Env vars.`,
        );
      }
      const unique = [...new Set(hints)];
      if (unique.length === 0) throw error;
      for (const hint of unique) log(`hint: ${hint}`);
      throw new Error(`${failure}\nHint: ${unique.join("\nHint: ")}`, {
        cause: error,
      });
    }
  }

  private async runDeployment(
    deployment: Deployment,
    context: DeployContext,
    state: { missingEnvKeys: string[] },
  ): Promise<DeployRunResult> {
    const log = context.log;
    const app = this.deps.apps.findById(deployment.appId);
    if (!app) throw new Error(`App not found: ${deployment.appId}`);
    const environment = this.deps.apps.findEnvironment(
      app.id,
      deployment.environment,
    );
    if (!environment) {
      throw new Error(
        `Environment not found: ${app.name}/${deployment.environment}`,
      );
    }

    const paths = appPaths(this.options.dataDir, app.name);
    log(
      `deploy ${deployment.id}: ${app.name}/${environment.name} ${deployment.ref} @ ${deployment.sha.slice(0, 7)}`,
    );

    if (deployment.releaseId !== null) {
      const release = this.deps.releases.get(deployment.releaseId);
      if (!release) {
        throw new Error(`Release not found: ${deployment.releaseId}`);
      }
      if (release.appId !== app.id) {
        throw new Error(`Release ${release.id} belongs to another app`);
      }
      log(
        `using existing release ${release.id} without a build (${deployment.trigger})`,
      );
      state.missingEnvKeys = logEnvTemplate(
        this.deps.envTemplates?.get(app.id) ?? null,
        app,
        environment,
        this.deps.envs,
        log,
      );
      await this.activate(app, environment, release, paths, context);
      this.pruneReleases(app.id, paths, log);
      log(
        `deploy ${deployment.id} is live on 127.0.0.1:${environment.port}${app.healthPath}`,
      );
      return { releaseId: release.id };
    }

    mkdirSync(paths.buildsDir, { recursive: true });
    const workspace = join(paths.buildsDir, deployment.id);
    rmSync(workspace, { recursive: true, force: true });
    mkdirSync(workspace, { recursive: true });
    const buildRuntime = this.options.runtimes?.defaultRuntime() ?? {
      version: process.versions.bun ?? "unknown",
      bunPath: this.options.bunPath,
    };
    log(`building with Bun ${buildRuntime.version} (${buildRuntime.bunPath})`);

    try {
      const sourceRoot = await this.options.sourceFetcher.fetch({
        app,
        ref: deployment.ref,
        sha: deployment.sha,
        workDir: workspace,
        log,
        signal: context.signal,
      });
      checkAborted(context.signal);

      const buildRoot = resolveBuildRoot(sourceRoot, app.rootDirectory);
      log(`build root: ${relative(workspace, buildRoot) || "."}`);
      const envTemplate =
        this.deps.envTemplates !== undefined
          ? this.deps.envTemplates.detectAndRecord(
              app.id,
              buildRoot,
              deployment.sha,
            )
          : detectEnvTemplate(buildRoot, deployment.sha);
      state.missingEnvKeys = logEnvTemplate(
        envTemplate,
        app,
        environment,
        this.deps.envs,
        log,
      );
      // The agent fetches as its own user (root on systemd), so hand the
      // fetched tree to the builder only once it is on disk.
      this.builder.prepareWorkspace(workspace, log);

      await this.installDependencies(
        buildRoot,
        workspace,
        context,
        buildRuntime.bunPath,
      );
      checkAborted(context.signal);

      await this.runBuildScript(
        buildRoot,
        workspace,
        context,
        buildRuntime.bunPath,
      );
      checkAborted(context.signal);

      const plan = resolveReleasePlan(buildRoot, app);
      log(
        plan.kind === "static"
          ? `static site: output directory ${plan.outputDirectory}`
          : `entry: ${plan.entry} (run by the shared Bun runtime)`,
      );

      const releaseId = newId();
      const releaseDir = join(paths.releasesDir, releaseId);
      mkdirSync(releaseDir, { recursive: true });
      const buildStarted = performance.now();
      let artifactPath: string;
      if (plan.kind === "static") {
        try {
          this.copyOutput(buildRoot, releaseDir, plan.outputDirectory, log);
        } catch (error) {
          rmSync(releaseDir, { recursive: true, force: true });
          throw error;
        }
        artifactPath = join(releaseDir, "public");
        log(
          "static site: served by the agent from public/, no process to start",
        );
      } else if (app.artifactMode === "source") {
        const appDir = join(releaseDir, "app");
        this.builder.prepareReleaseDir(releaseDir, log);
        try {
          // Same filesystem: move the fetched/built tree into the release.
          renameSync(buildRoot, appDir);
        } catch (error) {
          rmSync(releaseDir, { recursive: true, force: true });
          throw error;
        }
        try {
          await this.installProductionDependencies(
            appDir,
            workspace,
            context,
            buildRuntime.bunPath,
          );
          if (plan.outputDirectory !== null) {
            this.copyOutput(appDir, releaseDir, plan.outputDirectory, log);
          }
        } catch (error) {
          rmSync(releaseDir, { recursive: true, force: true });
          throw error;
        }
        this.builder.finishReleaseDir(releaseDir, log);
        artifactPath = join(appDir, plan.entry);
      } else {
        this.builder.prepareReleaseDir(releaseDir, log);
        try {
          artifactPath =
            app.artifactMode === "aot"
              ? join(releaseDir, "app.aot")
              : join(
                  releaseDir,
                  plan.entry.endsWith(".html") ? "app.html" : "app.js",
                );
          log(
            app.artifactMode === "aot"
              ? "compiling app.aot with Bun.build (AOT)"
              : "bundling app.js with Bun.build",
          );
          await this.buildArtifact({
            mode: app.artifactMode,
            buildRoot,
            workspace,
            context,
            bunPath: buildRuntime.bunPath,
            entry: plan.entry,
            releaseDir,
            outfile: artifactPath,
            outputDirectory: plan.outputDirectory,
            log,
          });
          if (plan.outputDirectory !== null) {
            this.copyOutput(buildRoot, releaseDir, plan.outputDirectory, log);
          } else if (
            app.artifactMode === "bundle" &&
            isDirectory(join(buildRoot, "public"))
          ) {
            cpSync(join(buildRoot, "public"), join(releaseDir, "public"), {
              recursive: true,
            });
            log("copied public/ into the release");
          }
          this.copyAppFiles(buildRoot, releaseDir, plan.outputDirectory, log);
        } catch (error) {
          rmSync(releaseDir, { recursive: true, force: true });
          throw error;
        }
        this.builder.finishReleaseDir(releaseDir, log);
      }
      const buildMs = Math.round(performance.now() - buildStarted);
      const artifactBytes = directoryBytes(releaseDir);
      const bunVersion = buildRuntime.version;
      const createdAt = nowIso();
      writeFileSync(
        join(releaseDir, "manifest.json"),
        `${JSON.stringify(
          {
            id: releaseId,
            app: app.name,
            appId: app.id,
            environment: environment.name,
            ref: deployment.ref,
            sha: deployment.sha,
            bunVersion,
            entry: plan.kind === "static" ? null : plan.entry,
            outputDirectory: app.outputDirectory,
            artifact:
              plan.kind === "static"
                ? "public"
                : app.artifactMode === "source"
                  ? "entry"
                  : app.artifactMode === "bundle"
                    ? "bundle"
                    : "app.aot",
            artifactMode: plan.kind === "static" ? "source" : app.artifactMode,
            artifactBytes,
            buildMs,
            createdAt,
          },
          null,
          2,
        )}\n`,
      );

      const release = this.deps.releases.create({
        id: releaseId,
        appId: app.id,
        gitSha: deployment.sha,
        gitRef: deployment.ref,
        bunVersion,
        artifactPath,
        artifactBytes,
      });
      log(
        `release ${release.id} built: ${formatBytes(artifactBytes)} in ${buildMs} ms`,
      );

      try {
        await this.activate(app, environment, release, paths, context);
      } catch (error) {
        this.removeRelease(release, paths, log);
        throw error;
      }
      this.pruneReleases(app.id, paths, log);
      log(
        `deploy ${deployment.id} is live on 127.0.0.1:${environment.port}${app.healthPath}`,
      );
      return { releaseId: release.id };
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }

  async applyEnvChange(
    appId: string,
    environment: EnvironmentName,
  ): Promise<boolean> {
    const app = this.deps.apps.findById(appId);
    if (!app) throw new Error(`App not found: ${appId}`);
    const env = this.deps.apps.findEnvironment(appId, environment);
    if (!env) throw new Error(`Environment not found: ${environment}`);
    if (env.releaseId === null) return false;
    const release = this.deps.releases.get(env.releaseId);
    if (!release) throw new Error(`Release not found: ${env.releaseId}`);

    const paths = appPaths(this.options.dataDir, app.name);
    const log = (line: string): void => {
      console.log(`[env ${app.name}/${environment}] ${line}`);
    };
    if (staticRootOf(release) !== null) {
      log("static site is served by the agent; no process to restart");
      return false;
    }
    const signal = new AbortController().signal;
    if (environment === "production") {
      await this.flipProduction(app, env, release, paths, { log, signal });
      return true;
    }
    await this.startInstance(
      app,
      environment,
      undefined,
      this.runSpec(app, env, release, paths),
      { log, signal },
    );
    await waitForHealth({
      port: env.port,
      path: app.healthPath,
      timeoutMs: this.healthTimeoutMs,
      pollMs: this.healthPollMs,
      signal,
    });
    log(
      `restarted release ${release.id} with updated env on 127.0.0.1:${env.port}${app.healthPath}`,
    );
    return true;
  }

  async restoreSnapshot(
    appId: string,
    snapshotId: string,
  ): Promise<SnapshotRestoreResult> {
    const app = this.deps.apps.get(appId);
    const snapshots = this.deps.snapshots;
    const snapshot = snapshots.get(app.id, snapshotId);
    const environment = app.environments.find(
      (item) => item.name === snapshot.environment,
    );
    if (!environment) {
      throw new Error(`Environment not found: ${snapshot.environment}`);
    }
    if (
      environment.name === "production" &&
      snapshot.releaseId !== null &&
      environment.releaseId !== null &&
      snapshot.releaseId !== environment.releaseId
    ) {
      throw new HttpError(
        409,
        "RESTORE_RELEASE_MISMATCH",
        `Snapshot ${snapshot.id} was taken on release ${snapshot.releaseId}, but production runs release ${environment.releaseId}. Roll production back to that release before restoring this snapshot.`,
      );
    }
    const paths = appPaths(this.options.dataDir, app.name);
    const log = (line: string): void => {
      console.log(`[restore ${app.name}/${environment.name}] ${line}`);
    };
    log(`restoring snapshot ${snapshot.id} (${describeSnapshot(snapshot)})`);

    let preRestoreSnapshot: SnapshotInfo | null = null;
    try {
      preRestoreSnapshot = snapshots.create(app.id, {
        reason: "pre-restore",
        environment: environment.name,
        keep: [snapshot.id],
      });
      log(`saved current data as snapshot ${preRestoreSnapshot.id}`);
    } catch (error) {
      log(`could not snapshot current data first: ${errorMessage(error)}`);
    }

    let release: Release | null = null;
    if (environment.releaseId !== null) {
      release = this.deps.releases.get(environment.releaseId);
      if (!release) {
        log(
          `release ${environment.releaseId} for ${environment.name} not found; skipping restart`,
        );
      }
    }
    const staticRoot = release === null ? null : staticRootOf(release);
    const slot =
      environment.name === "production" ? environment.activeColor : undefined;
    if (release !== null && staticRoot === null) {
      await this.options.supervisor.stop(app, environment.name, slot);
      log(`stopped ${environment.name}`);
    }

    let restoreError: string | null = null;
    try {
      snapshots.restoreData(snapshot);
      log(`replaced SQLite files with snapshot ${snapshot.id}`);
    } catch (error) {
      restoreError = errorMessage(error);
      log(`restore failed: ${restoreError}`);
    }

    const restarted: EnvironmentName[] = [];
    const failures: string[] = [];
    if (release !== null && staticRoot !== null) {
      log(
        `static release ${release.id} is served by the agent; no process to restart`,
      );
    } else if (release !== null) {
      const signal = new AbortController().signal;
      const port =
        environment.name === "production"
          ? colorPort(environment.port, environment.activeColor)
          : environment.port;
      try {
        await this.startInstance(
          app,
          environment.name,
          slot,
          this.runSpec(app, environment, release, paths, { port, slot }),
          { log, signal },
        );
        await waitForHealth({
          port,
          path: app.healthPath,
          timeoutMs: this.healthTimeoutMs,
          pollMs: this.healthPollMs,
          signal,
        });
        if (environment.name === "production") {
          this.frontDoor.route({
            appId: app.id,
            appName: app.name,
            environment: "production",
            port: environment.port,
            targetPort: port,
          });
        }
        restarted.push(environment.name);
        log(`started ${environment.name} on release ${release.id}`);
      } catch (error) {
        const message = errorMessage(error);
        this.appendFailureLogs(app, environment.name, slot, log);
        log(`starting ${environment.name} failed: ${message}`);
        failures.push(`${environment.name}: ${message}`);
        await this.options.supervisor
          .stop(app, environment.name, slot)
          .catch(() => {});
      }
    }

    if (restoreError !== null) {
      throw new Error(
        `Restore of snapshot ${snapshot.id} failed: ${restoreError}`,
      );
    }
    if (failures.length > 0) {
      const undo =
        preRestoreSnapshot === null
          ? ""
          : ` The data before the restore is saved as snapshot ${preRestoreSnapshot.id}.`;
      throw new Error(
        `Data restored, but restarting failed (${failures.join("; ")}).${undo}`,
      );
    }
    return { snapshot, preRestoreSnapshot, restarted };
  }

  private async flipStaticProduction(
    app: App,
    environment: Environment,
    release: Release,
    root: string,
    context: { log: (line: string) => void; signal: AbortSignal },
  ): Promise<void> {
    context.log("snapshotting SQLite data before switching production");
    let snapshot: SnapshotInfo;
    try {
      snapshot = this.deps.snapshots.create(app.id, {
        reason: "pre-production",
        environment: "production",
      });
    } catch (error) {
      context.log(`snapshot failed: ${errorMessage(error)}`);
      throw error;
    }
    context.log(`snapshot ${snapshot.id} taken: ${describeSnapshot(snapshot)}`);

    const previousColor = environment.activeColor;
    const previousReleaseId = environment.releaseId;
    const previousRelease =
      previousReleaseId === null
        ? null
        : this.deps.releases.get(previousReleaseId);
    const previousRoot =
      previousRelease === null ? null : staticRootOf(previousRelease);
    const targetColor: ColorSlot = previousColor === "blue" ? "green" : "blue";
    context.log(
      previousReleaseId !== null
        ? `blue-green: checking static release ${release.id} while release ${previousReleaseId} keeps serving on 127.0.0.1:${environment.port}`
        : `blue-green: checking static release ${release.id} on 127.0.0.1:${environment.port}`,
    );

    try {
      await checkStaticHealth({
        root,
        path: app.healthPath,
        timeoutMs: this.healthTimeoutMs,
        signal: context.signal,
      });
      this.frontDoor.routeStatic({
        appId: app.id,
        appName: app.name,
        environment: "production",
        port: environment.port,
        root,
      });
    } catch (error) {
      context.log(`activation failed: ${errorMessage(error)}`);
      if (previousRoot !== null) {
        try {
          this.frontDoor.routeStatic({
            appId: app.id,
            appName: app.name,
            environment: "production",
            port: environment.port,
            root: previousRoot,
          });
          context.log(
            `kept release ${previousReleaseId} serving on 127.0.0.1:${environment.port}`,
          );
        } catch (restoreError) {
          context.log(
            `failed to keep release ${previousReleaseId} serving: ${errorMessage(restoreError)}`,
          );
        }
      } else {
        await this.frontDoor
          .close(app.id, "production")
          .catch((closeError: unknown) => {
            context.log(
              `failed to close front door: ${errorMessage(closeError)}`,
            );
          });
      }
      throw error;
    }

    this.deps.apps.recordProductionColor(app.id, {
      activeColor: targetColor,
      releaseId: release.id,
      blueReleaseId: targetColor === "blue" ? release.id : null,
      greenReleaseId: targetColor === "green" ? release.id : null,
    });
    this.deps.runtimeLogs?.reset({
      appId: app.id,
      appName: app.name,
      environment: "production",
      slot: targetColor,
    });
    context.log(
      `blue-green: flipped production to ${targetColor} (127.0.0.1:${environment.port}); serving static release ${release.id}`,
    );
  }

  private async activateStaticStaging(
    app: App,
    environment: Environment,
    release: Release,
    root: string,
    context: { log: (line: string) => void; signal: AbortSignal },
  ): Promise<void> {
    const previous =
      environment.releaseId === null
        ? null
        : this.deps.releases.get(environment.releaseId);
    try {
      await checkStaticHealth({
        root,
        path: app.healthPath,
        timeoutMs: this.healthTimeoutMs,
        signal: context.signal,
      });
    } catch (error) {
      context.log(`activation failed: ${errorMessage(error)}`);
      if (previous !== null) {
        context.log(
          `kept release ${previous.id} serving on 127.0.0.1:${environment.port}`,
        );
      }
      throw error;
    }
    try {
      this.frontDoor.routeStatic({
        appId: app.id,
        appName: app.name,
        environment: "staging",
        port: environment.port,
        root,
      });
    } catch (error) {
      context.log(`activation failed: ${errorMessage(error)}`);
      if (previous === null) {
        await this.frontDoor.close(app.id, "staging").catch(() => {});
      }
      throw error;
    }
    this.deps.runtimeLogs?.reset({
      appId: app.id,
      appName: app.name,
      environment: "staging",
    });
    context.log(
      `static site listening on 127.0.0.1:${environment.port}${app.healthPath} (release ${release.id})`,
    );
  }

  private async flipProduction(
    app: App,
    environment: Environment,
    release: Release,
    paths: AppPaths,
    context: { log: (line: string) => void; signal: AbortSignal },
  ): Promise<void> {
    context.log("snapshotting SQLite data before switching production");
    let snapshot: SnapshotInfo;
    try {
      snapshot = this.deps.snapshots.create(app.id, {
        reason: "pre-production",
        environment: "production",
      });
    } catch (error) {
      context.log(`snapshot failed: ${errorMessage(error)}`);
      throw error;
    }
    context.log(`snapshot ${snapshot.id} taken: ${describeSnapshot(snapshot)}`);

    const previousColor = environment.activeColor;
    const previousReleaseId = environment.releaseId;
    const targetColor: ColorSlot = previousColor === "blue" ? "green" : "blue";
    const targetPort = colorPort(environment.port, targetColor);
    context.log(
      previousReleaseId !== null
        ? `blue-green: starting release ${release.id} on ${targetColor} (127.0.0.1:${targetPort}) while ${previousColor} keeps serving`
        : `blue-green: starting release ${release.id} on ${targetColor} (127.0.0.1:${targetPort})`,
    );

    try {
      await this.startInstance(
        app,
        environment.name,
        targetColor,
        this.runSpec(app, environment, release, paths, {
          port: targetPort,
          slot: targetColor,
        }),
        { log: context.log, signal: context.signal },
      );
      await waitForHealth({
        port: targetPort,
        path: app.healthPath,
        timeoutMs: this.healthTimeoutMs,
        pollMs: this.healthPollMs,
        signal: context.signal,
      });
    } catch (error) {
      this.appendFailureLogs(app, environment.name, targetColor, context.log);
      context.log(`activation failed: ${errorMessage(error)}`);
      await this.options.supervisor
        .stop(app, environment.name, targetColor)
        .catch((stopError: unknown) => {
          context.log(
            `failed to stop release ${release.id} on ${targetColor}: ${errorMessage(stopError)}`,
          );
        });
      if (previousReleaseId !== null) {
        this.frontDoor.route({
          appId: app.id,
          appName: app.name,
          environment: "production",
          port: environment.port,
          targetPort: colorPort(environment.port, previousColor),
        });
        context.log(
          `kept release ${previousReleaseId} on ${previousColor} (127.0.0.1:${environment.port})`,
        );
      } else {
        await this.frontDoor
          .close(app.id, "production")
          .catch((closeError: unknown) => {
            context.log(
              `failed to close front door: ${errorMessage(closeError)}`,
            );
          });
      }
      throw error;
    }

    this.frontDoor.route({
      appId: app.id,
      appName: app.name,
      environment: "production",
      port: environment.port,
      targetPort,
    });
    this.deps.apps.recordProductionColor(app.id, {
      activeColor: targetColor,
      releaseId: release.id,
      blueReleaseId: targetColor === "blue" ? release.id : null,
      greenReleaseId: targetColor === "green" ? release.id : null,
    });
    if (previousReleaseId !== null) {
      await this.options.supervisor
        .stop(app, environment.name, previousColor)
        .catch((stopError: unknown) => {
          context.log(
            `failed to stop ${previousColor}: ${errorMessage(stopError)}`,
          );
        });
      context.log(
        `blue-green: flipped production to ${targetColor} (127.0.0.1:${environment.port} -> 127.0.0.1:${targetPort}); stopped ${previousColor}`,
      );
    } else {
      context.log(
        `blue-green: flipped production to ${targetColor} (127.0.0.1:${environment.port} -> 127.0.0.1:${targetPort})`,
      );
    }
  }

  private removeRelease(
    release: Release,
    paths: AppPaths,
    log: (line: string) => void,
  ): void {
    try {
      this.deps.releases.delete(release.id);
      rmSync(join(paths.releasesDir, release.id), {
        recursive: true,
        force: true,
      });
      log(`removed release ${release.id} after failed activation`);
    } catch (error) {
      log(`failed to remove release ${release.id}: ${errorMessage(error)}`);
    }
  }

  private pruneReleases(
    appId: string,
    paths: AppPaths,
    log: (line: string) => void,
  ): void {
    try {
      const pruned = this.deps.releases.prune(appId, {
        retain: this.releaseRetention,
      });
      for (const release of pruned) {
        rmSync(join(paths.releasesDir, release.id), {
          recursive: true,
          force: true,
        });
      }
      if (pruned.length > 0) {
        log(
          `pruned ${pruned.length} old release${
            pruned.length === 1 ? "" : "s"
          } (keeping the last ${this.releaseRetention}): ${pruned
            .map((release) => release.id)
            .join(", ")}`,
        );
      }
    } catch (error) {
      log(`failed to prune old releases: ${errorMessage(error)}`);
    }
  }

  private appendFailureLogs(
    app: App,
    environment: EnvironmentName,
    slot: ColorSlot | undefined,
    log: (line: string) => void,
  ): void {
    const lines =
      this.options.supervisor.failureLogs?.(app, environment, slot, 60) ?? [];
    if (lines.length === 0) return;
    log("runtime output from the failed start:");
    for (const line of lines) log(line);
  }

  private runSpec(
    app: App,
    environment: Environment,
    release: Release,
    paths: AppPaths,
    overrides: { port?: number; slot?: ColorSlot } = {},
  ): RunSpec {
    const releaseDir = join(paths.releasesDir, release.id);
    const bunfigPath = join(releaseDir, "app", "bunfig.toml");
    const dataDir = envDataDir(paths, environment.name);
    // A bundled app.js serves its HTML assets relative to the bundle, so it
    // runs from the release dir; source and AOT releases run from DATA_DIR.
    const bundled =
      !release.artifactPath.endsWith(".aot") &&
      dirname(release.artifactPath) === releaseDir;
    // Source releases keep the build tree at releases/<id>/app; bundle and
    // AOT releases put their entry beside the release directory itself.
    const sourceRelease = !bundled && !release.artifactPath.endsWith(".aot");
    const appRoot = sourceRelease ? join(releaseDir, "app") : releaseDir;
    return {
      app,
      environment,
      release,
      port: overrides.port ?? environment.port,
      dataDir,
      envDir: paths.envDir,
      bunPath:
        this.options.runtimes?.bunPathForVersion(release.bunVersion) ??
        this.options.bunPath,
      extraEnv: this.extraEnvFor(app.id, environment.name),
      slot: overrides.slot,
      bunfigPath: existsSync(bunfigPath) ? bunfigPath : null,
      publicDir: serverPublicDir(releaseDir),
      // Run from the app root so relative app files (imports, migrations,
      // public/, data/app.db) behave like local `bun <entry>`; data/ maps to
      // DATA_DIR and the rest of the release tree stays read-only.
      workingDir: appRoot,
      appRoot,
    };
  }

  private async startInstance(
    app: App,
    environment: EnvironmentName,
    slot: ColorSlot | undefined,
    spec: RunSpec,
    context: { log: (line: string) => void; signal: AbortSignal },
  ): Promise<void> {
    this.deps.runtimeLogs?.reset({
      appId: app.id,
      appName: app.name,
      environment,
      slot,
    });
    await this.options.supervisor.start(spec, {
      log: context.log,
      output: this.outputFor(app, environment, slot),
      signal: context.signal,
    });
  }

  private outputFor(
    app: App,
    environment: EnvironmentName,
    slot?: ColorSlot,
  ): (line: string) => void {
    const runtimeLogs = this.deps.runtimeLogs;
    if (!runtimeLogs) return () => {};
    const target = {
      appId: app.id,
      appName: app.name,
      environment,
      slot,
    };
    return (line) => {
      runtimeLogs.append(target, line);
    };
  }

  restoreFrontDoors(): void {
    for (const app of this.deps.apps.list()) {
      for (const environment of app.environments) {
        if (environment.releaseId === null) continue;
        try {
          const release = this.deps.releases.get(environment.releaseId);
          if (!release) continue;
          const staticRoot = staticRootOf(release);
          if (staticRoot !== null) {
            this.frontDoor.routeStatic({
              appId: app.id,
              appName: app.name,
              environment: environment.name,
              port: environment.port,
              root: staticRoot,
            });
            continue;
          }
          if (environment.name !== "production") continue;
          this.frontDoor.route({
            appId: app.id,
            appName: app.name,
            environment: "production",
            port: environment.port,
            targetPort: colorPort(environment.port, environment.activeColor),
          });
        } catch (error) {
          console.error(
            `[frontdoor] failed to restore ${app.name}/${environment.name}: ${errorMessage(error)}`,
          );
        }
      }
    }
  }

  async afterAppDeleted(app: AppWithEnvironments): Promise<void> {
    await this.frontDoor.closeApp(app.id);
  }

  async shutdown(): Promise<void> {
    await this.frontDoor.closeAll();
  }

  private extraEnvFor(
    appId: string,
    environment: EnvironmentName,
  ): Record<string, string> {
    return this.deps.envs?.valuesFor(appId, environment) ?? {};
  }

  private async installDependencies(
    buildRoot: string,
    workspace: string,
    context: DeployContext,
    bunPath: string,
  ): Promise<void> {
    if (!existsSync(join(buildRoot, "package.json"))) {
      context.log("no package.json; skipping bun install");
      return;
    }

    const frozen = existsSync(join(buildRoot, "bun.lock"));
    if (!frozen) {
      context.log(
        "bun.lock not found; running bun install without --frozen-lockfile",
      );
    }
    context.log(`running bun install${frozen ? " --frozen-lockfile" : ""}`);

    const result = await runCommand(
      this.builder.wrap([
        bunPath,
        "install",
        ...(frozen ? ["--frozen-lockfile"] : []),
      ]),
      {
        cwd: buildRoot,
        env: this.buildEnv(workspace),
        signal: context.signal,
        timeoutMs: this.commandTimeoutMs,
        log: context.log,
      },
    );
    if (result.code !== 0) {
      throw new Error(`bun install failed with exit code ${result.code}`);
    }
  }

  private async runBuildScript(
    buildRoot: string,
    workspace: string,
    context: DeployContext,
    bunPath: string,
  ): Promise<void> {
    if (!hasBuildScript(buildRoot)) {
      context.log("no build script; skipping bun run build");
      return;
    }
    context.log("running bun run build");
    const result = await runCommand(
      this.builder.wrap([bunPath, "run", "build"]),
      {
        cwd: buildRoot,
        env: this.buildEnv(workspace),
        signal: context.signal,
        timeoutMs: this.commandTimeoutMs,
        log: context.log,
      },
    );
    if (result.code !== 0) {
      throw new Error(`bun run build failed with exit code ${result.code}`);
    }
  }

  private copyAppFiles(
    buildRoot: string,
    releaseDir: string,
    outputDirectory: string | null,
    log: (line: string) => void,
  ): void {
    const outputRoot =
      outputDirectory === null ? null : resolve(buildRoot, outputDirectory);
    for (const entry of readdirSync(buildRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      if (NON_RUNTIME_DIRS.has(entry.name)) continue;
      const source = join(buildRoot, entry.name);
      if (outputRoot !== null && resolve(source) === outputRoot) continue;
      cpSync(source, join(releaseDir, entry.name), { recursive: true });
      log(`copied ${entry.name}/ into the release`);
    }
  }

  private copyOutput(
    buildRoot: string,
    releaseDir: string,
    outputDirectory: string,
    log: (line: string) => void,
  ): void {
    const source = resolve(buildRoot, outputDirectory);
    const prefix = buildRoot.endsWith(sep) ? buildRoot : `${buildRoot}${sep}`;
    if (!source.startsWith(prefix)) {
      throw new Error(
        `outputDirectory '${outputDirectory}' escapes the build root`,
      );
    }
    if (!isDirectory(source)) {
      throw new Error(
        `Build output directory '${outputDirectory}' was not found after the build`,
      );
    }
    cpSync(source, join(releaseDir, "public"), { recursive: true });
    log(
      `copied build output ${outputDirectory} to public/ (${formatBytes(directoryBytes(source))})`,
    );
  }

  private async activate(
    app: App,
    environment: Environment,
    release: Release,
    paths: AppPaths,
    context: DeployContext,
  ): Promise<void> {
    const staticRoot = staticRootOf(release);
    if (environment.name === "production") {
      if (staticRoot !== null) {
        await this.flipStaticProduction(
          app,
          environment,
          release,
          staticRoot,
          context,
        );
        return;
      }
      await this.flipProduction(app, environment, release, paths, context);
      return;
    }
    context.log("snapshotting staging SQLite data before switching staging");
    try {
      const snapshot = this.deps.snapshots.create(app.id, {
        reason: "pre-staging",
        environment: "staging",
      });
      context.log(
        `snapshot ${snapshot.id} taken: ${describeSnapshot(snapshot)}`,
      );
    } catch (error) {
      context.log(`snapshot failed: ${errorMessage(error)}`);
      throw error;
    }
    if (staticRoot !== null) {
      await this.activateStaticStaging(
        app,
        environment,
        release,
        staticRoot,
        context,
      );
      return;
    }
    const previous =
      environment.releaseId === null
        ? null
        : this.deps.releases.get(environment.releaseId);
    const specFor = (candidate: Release): RunSpec =>
      this.runSpec(app, environment, candidate, paths);

    try {
      await this.startInstance(
        app,
        environment.name,
        undefined,
        specFor(release),
        { log: context.log, signal: context.signal },
      );
      await waitForHealth({
        port: environment.port,
        path: app.healthPath,
        timeoutMs: this.healthTimeoutMs,
        pollMs: this.healthPollMs,
        signal: context.signal,
      });
    } catch (error) {
      this.appendFailureLogs(app, environment.name, undefined, context.log);
      context.log(`activation failed: ${errorMessage(error)}`);
      await this.options.supervisor
        .stop(app, environment.name)
        .catch((stopError: unknown) => {
          context.log(
            `failed to stop release ${release.id}: ${errorMessage(stopError)}`,
          );
        });

      if (previous === null) {
        context.log("no previous release to roll back to");
        throw error;
      }

      context.log(`rolling back to release ${previous.id}`);
      try {
        await this.startInstance(
          app,
          environment.name,
          undefined,
          specFor(previous),
          { log: context.log, signal: context.signal },
        );
        await waitForHealth({
          port: environment.port,
          path: app.healthPath,
          timeoutMs: this.healthTimeoutMs,
          pollMs: this.healthPollMs,
          signal: context.signal,
        });
        context.log(`rolled back to release ${previous.id}`);
      } catch (rollbackError) {
        context.log(`rollback failed: ${errorMessage(rollbackError)}`);
      }
      throw error;
    }
  }

  private async buildArtifact(options: {
    mode: "bundle" | "aot";
    buildRoot: string;
    workspace: string;
    context: DeployContext;
    bunPath: string;
    entry: string;
    releaseDir: string;
    outfile: string;
    outputDirectory: string | null;
    log: (line: string) => void;
  }): Promise<void> {
    const script = join(options.workspace, "bunstation-artifact.ts");
    writeFileSync(script, ARTIFACT_SCRIPT_SOURCE);
    let assets =
      options.mode === "aot" &&
      options.outputDirectory === null &&
      isDirectory(join(options.buildRoot, "public"))
        ? ["public"]
        : [];
    if (assets.length > 0) {
      options.log(`embedding app assets: ${assets.join(", ")}`);
    }
    const label = options.mode === "aot" ? "bun compile" : "bun build";
    for (let attempt = 0; attempt < 2; attempt++) {
      const warned = new Set<string>();
      const result = await runCommand(
        this.builder.wrap([
          options.bunPath,
          script,
          options.mode,
          options.entry,
          options.releaseDir,
          options.outfile,
          ...assets,
        ]),
        {
          cwd: options.buildRoot,
          env: this.buildEnv(options.workspace),
          signal: options.context.signal,
          timeoutMs: this.commandTimeoutMs,
          log: (line) => {
            options.log(line);
            for (const asset of assetWarningPaths(line)) warned.add(asset);
          },
        },
      );
      if (result.code !== 0) {
        throw new Error(`${label} failed with exit code ${result.code}`);
      }
      if (!existsSync(options.outfile)) {
        throw new Error(`${label} exited 0 but wrote no artifact`);
      }
      if (options.mode !== "aot") return;
      const extra = [...warned].filter(
        (asset) =>
          !assets.includes(asset) &&
          isInsideDirectory(options.buildRoot, asset) &&
          existsSync(join(options.buildRoot, asset)),
      );
      if (extra.length === 0) return;
      assets = [...assets, ...extra];
      options.log(`embedding app assets: ${assets.join(", ")}`);
    }
  }

  private async installProductionDependencies(
    appDir: string,
    workspace: string,
    context: DeployContext,
    bunPath: string,
  ): Promise<void> {
    if (!existsSync(join(appDir, "package.json"))) {
      context.log("no package.json; skipping production bun install");
      return;
    }
    const lock = existsSync(join(appDir, "bun.lock"));
    // Drop what the build installed; only production dependencies run.
    rmSync(join(appDir, "node_modules"), { recursive: true, force: true });
    context.log(
      `installing production dependencies${lock ? " (frozen lockfile)" : ""}`,
    );
    const result = await runCommand(
      this.builder.wrap([
        bunPath,
        "install",
        "--production",
        ...(lock ? ["--frozen-lockfile"] : []),
      ]),
      {
        cwd: appDir,
        env: this.buildEnv(workspace),
        signal: context.signal,
        timeoutMs: this.commandTimeoutMs,
        log: context.log,
      },
    );
    if (result.code !== 0) {
      throw new Error(
        `bun install --production failed with exit code ${result.code}`,
      );
    }
  }

  private buildEnv(workspace: string): Record<string, string> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? workspace,
      NODE_ENV: "production",
    };
    if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
    if (process.env.BUN_INSTALL_CACHE_DIR !== undefined) {
      env.BUN_INSTALL_CACHE_DIR = process.env.BUN_INSTALL_CACHE_DIR;
    }
    return { ...env, ...this.builder.env() };
  }
}

function logEnvTemplate(
  template: EnvTemplate | null,
  app: App,
  environment: Environment,
  envs: EnvVarsService | undefined,
  log: (line: string) => void,
): string[] {
  if (template === null) return [];
  const suggested = template.keys.filter((item) => !item.optional);
  const optional = template.keys.filter((item) => item.optional);
  const keys = suggested.map((item) => item.key);
  const optionalKeys = optional.map((item) => item.key);
  log(
    keys.length === 0
      ? `env template: ${template.file} has no app env keys`
      : `env template: ${template.file} suggests ${keys.join(", ")}${
          optionalKeys.length === 0
            ? ""
            : ` (optional: ${optionalKeys.join(", ")})`
        }`,
  );
  const values = envs?.valuesFor(app.id, environment.name) ?? {};
  const missing = missingTemplateKeys(template, values).map((item) => item.key);
  if (missing.length > 0) {
    log(`env check: missing ${missing.join(", ")} on ${environment.name}`);
  }
  return missing;
}

function hasBuildScript(buildRoot: string): boolean {
  const packagePath = join(buildRoot, "package.json");
  if (!existsSync(packagePath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as unknown;
    if (!isRecord(parsed)) return false;
    const scripts = parsed.scripts;
    return (
      isRecord(scripts) &&
      typeof scripts.build === "string" &&
      scripts.build.trim() !== ""
    );
  } catch {
    return false;
  }
}

function directoryBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += directoryBytes(path);
    else if (entry.isFile()) total += statSync(path).size;
  }
  return total;
}

function serverPublicDir(releaseDir: string): string | null {
  const copied = join(releaseDir, "public");
  if (isDirectory(copied)) return copied;
  const nitro = join(releaseDir, "app", ".output", "public");
  if (isDirectory(nitro)) return nitro;
  return null;
}

function resolveBuildRoot(
  sourceRoot: string,
  rootDirectory: string | null,
): string {
  const root = resolve(sourceRoot);
  if (!isDirectory(root)) {
    throw new Error(`Source root is not a directory: ${sourceRoot}`);
  }
  if (rootDirectory === null) return root;

  const candidate = resolve(root, rootDirectory);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (candidate !== root && !candidate.startsWith(prefix)) {
    throw new Error(`rootDirectory '${rootDirectory}' escapes the source root`);
  }
  if (!isDirectory(candidate)) {
    throw new Error(
      `rootDirectory '${rootDirectory}' was not found in the repository`,
    );
  }
  return candidate;
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

interface HealthOptions {
  port: number;
  path: string;
  timeoutMs: number;
  pollMs: number;
  signal: AbortSignal;
}

function staticRootOf(release: Release): string | null {
  try {
    return statSync(release.artifactPath).isDirectory()
      ? release.artifactPath
      : null;
  } catch {
    return null;
  }
}

async function checkStaticHealth(options: {
  root: string;
  path: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<void> {
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      development: false,
      fetch: (request) => staticFileResponse(options.root, request),
    });
  } catch (error) {
    throw new Error(
      `Health check failed to start for static release: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const url = `http://127.0.0.1:${server.port}${options.path}`;
  try {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        url,
        Math.max(1, options.timeoutMs),
        options.signal,
      );
    } catch (error) {
      throw new Error(
        `Health check ${url} failed after ${options.timeoutMs} ms: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    const status = response.status;
    await response.body?.cancel();
    if (status < 200 || status >= 300) {
      throw new Error(
        `Health check ${url} failed after ${options.timeoutMs} ms (last status ${status})`,
      );
    }
  } finally {
    await server.stop(true);
  }
}

async function waitForHealth(options: HealthOptions): Promise<void> {
  const url = `http://127.0.0.1:${options.port}${options.path}`;
  const deadline = Date.now() + options.timeoutMs;
  let lastStatus: number | null = null;
  let lastError: string | null = null;

  while (Date.now() < deadline) {
    if (options.signal.aborted) throw new Error("Deploy aborted");
    const remaining = deadline - Date.now();
    try {
      const response = await fetchWithTimeout(
        url,
        Math.min(1000, Math.max(1, remaining)),
        options.signal,
      );
      lastStatus = response.status;
      if (response.status >= 200 && response.status < 300) return;
      await response.body?.cancel();
    } catch (error) {
      if (options.signal.aborted) {
        throw new Error("Deploy aborted", { cause: error });
      }
      lastError = errorMessage(error);
    }

    const waitMs = Math.min(options.pollMs, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await Bun.sleep(waitMs);
  }

  const detail =
    lastStatus !== null
      ? ` (last status ${lastStatus})`
      : lastError !== null
        ? `: ${lastError}`
        : "";
  throw new Error(
    `Health check ${url} failed after ${options.timeoutMs} ms${detail}`,
  );
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  parentSignal: AbortSignal,
): Promise<Response> {
  if (parentSignal.aborted) throw new Error("Aborted");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const onAbort = (): void => controller.abort();
  parentSignal.addEventListener("abort", onAbort, { once: true });
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onAbort);
  }
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Deploy aborted");
}

// AOT compiles warn "This reads ..., but the executable has no file at that
// path. Embed it with --asset <path>" for files an app reads from its own tree
// (import.meta.dir in a compiled program is /$bunfs). Embed them so `bun run
// start` and the compiled release see the same files.
function assetWarningPaths(line: string): string[] {
  const paths: string[] = [];
  for (const match of line.matchAll(
    /Embed (?:it |the folder )?with --asset (\S+)/g,
  )) {
    const path = match[1];
    if (path !== undefined) paths.push(path.replace(/[,;]+$/, ""));
  }
  return paths;
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const base = resolve(root);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return resolve(base, candidate).startsWith(prefix);
}

function describeSnapshot(snapshot: SnapshotInfo): string {
  if (snapshot.files.length === 0) return "no SQLite databases in app data";
  const count = snapshot.files.length;
  return `${count} SQLite file${count === 1 ? "" : "s"}, ${formatBytes(snapshot.totalBytes)}`;
}
