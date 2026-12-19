# Bunstation task tracker

What is built and what is left, against [design.md](design.md), the
README and the landing page (`site/index.html`). Tick an item in the
same change that builds it, and keep the landing page's "Works today" /
"Next on the bench" lists in step when a change alters what users see.

Legend: `[x]` built and tested in this repo, `[ ]` not built yet.

## Built

### Agent, build and deploy

- [x] SQLite control DB (`bun:sqlite`, WAL) with apps, environments,
      releases, deployments, deploy logs, deploy tokens, data snapshots
      and the Cloudflare connection (`apps/agent/src/db.ts`).
- [x] App CRUD; each app gets `staging` and `production` environments
      with loopback ports from `20000–29999` (`apps.ts`).
- [x] Build pipeline: fetch source, `bun install`, `bun compile
--no-compile-runtime`, release manifest, start on the shared Bun
      runtime, health check, roll back on failure (`pipeline.ts`,
      `source.ts`, `build-config.ts`).
- [x] Deploy queue: one active deploy per app-environment, a newer
      queued deploy supersedes the pending one, failures recorded,
      interrupted deploys failed on startup (`deploy-queue.ts`).
- [x] Push-to-deploy to staging from the GitHub push webhook with
      HMAC-SHA-256 verification (`server.ts` `/github`).
- [x] Production is a promotion: promote the staging-live release or
      roll back to a production-live release without rebuilding
      (`server.ts` `/promote`, `releases.ts`).
- [x] Blue-green production deploys: the environment's port is a stable
      in-agent front door (`frontdoor.ts`) proxying to the active colour
      on port + 10000 (`-blue`) or + 20000 (`-green`); deploy, promote,
      rollback and env change start the idle colour, wait for health,
      flip the front door, record the active colour and per-colour
      release, then stop the old colour; a failed health check stops
      the new colour and keeps the old one serving; production units
      and env files are per colour, staging stays restart-based, and
      `restoreFrontDoors()` resumes the front door after an agent
      restart (`pipeline.ts`, `supervisor.ts`, `systemd.ts`).
- [x] Deploy API and deploy tokens scoped to one app, a ref prefix,
      staging only, stored hashed (`deploy-tokens.ts`, `/api/v1/deploy`).
- [x] Deploy logs stored in SQLite and shown in the dashboard, streamed
      live over SSE through an oRPC `AsyncIteratorObject`
      (`GET /api/v1/deployments/:id/logs/stream`): catch-up lines then
      new lines as they are written, `Last-Event-ID` resume with an id
      per line, closing when the deploy reaches a terminal status
      (`logs.ts` subscribers, `rpc.ts` `streamLogs`). The dashboard's
      Deployments log view consumes the stream instead of polling, and
      the streaming request disables Bun's request idle timeout.
- [x] oRPC v2 migration: contract-first REST contract in `packages/api`
      for every management endpoint and the deploy API, served through
      `OpenAPIHandler` inside the existing `/api/v1` routes with the same
      REST paths, statuses, JSON error envelope and 405s; the
      dashboard's `api.ts` calls the management API through a typed
      `OpenAPILink` client (oRPC 2.0.0-beta.55 pinned, type-only schemas
      so validation stays in the services). Only `POST /github` stays on
      the hand-written router. Measured: AOT 6.0 MB (from 3.5 MB),
      dashboard JS 0.31 MB (from 0.27 MB).

### Data and config

- [x] Env vars per app and environment, encrypted at rest with
      `secrets.key`, injected into the unit env file or child process,
      restart on save with env rollback on failed health (`env-vars.ts`).
- [x] SQLite data snapshots: `VACUUM INTO` of every `*.db` in
      `DATA_DIR` before a production release switch, manual snapshots,
      restore (with a `pre-restore` snapshot) and per-app retention
      (`snapshots.ts`, `BUNSTATION_SNAPSHOT_RETENTION`).
- [x] Scheduled snapshots and cleanup: `Bun.cron` jobs inside the agent
      take a `scheduled` snapshot of every app
      (`BUNSTATION_SNAPSHOT_CRON`, default `0 3 * * *`) and prune old
      snapshots plus orphaned snapshot directories
      (`BUNSTATION_CLEANUP_CRON`, default `30 3 * * *`); either can be
      set to `off`, failures are logged, and the snapshots table CHECK
      migrates existing DBs (`schedules.ts`, `snapshots.ts` `cleanup`).
- [x] Local CLI and SSH tunnel helper: `bin/bunstation` opens the
      dashboard tunnel (`dashboard` / `tunnel`, waits for health, opens
      a browser unless `--no-open`) and talks JSON to the agent over SSH
      (`status`, `apps`, `deploy <app> --sha [--ref] [--wait]`, `logs
<id>`), shell-quoting the remote command; exit codes 0/1/2
      (`scripts/bunstation-cli.ts`).
- [x] Builder user separation: on a systemd VPS, `bun install` and
      `bun compile` run as a separate `builder` user in a transient
      systemd scope with `MemoryMax`/`CPUQuota` (`systemd-run --scope` + `setpriv`), with its own HOME/TMPDIR/Bun cache; the agent
      creates the user on first build, chowns the workspace and release
      dir to it, and hands the release dir back to root after compile.
      Local dev builds as the agent user; `BUNSTATION_BUILDER_USER=off`
      disables it (`builder.ts`).
- [x] Runtime upgrades: install Bun versions under
      `<versionsDir>/<version>/bun` (`/opt/bun/versions` on systemd,
      `<dataDir>/bun/versions` on dev) from the GitHub release zip after
      checking `SHASUMS256.txt` and `<bun> --version`; new builds and
      releases record and use the build runtime, old releases keep
      their own; `POST /runtimes/{version}/rebuild` queues staging
      rebuilds (trigger `rebuild`) for apps behind it; removal refuses
      the agent's runtime, the build runtime, releases in the control
      DB and systemd units that point at it (`runtimes.ts`, Runtime
      view, management API).
- [x] Snapshot restore drill and S3-compatible upload: drill opens
      every snapshot SQLite file read-only, runs `PRAGMA integrity_check`
      and reports table counts (`POST .../snapshots/:id/drill`, Settings,
      CLI `drill`); upload writes the manifest and files through
      `Bun.S3Client` to `BUNSTATION_S3_BUCKET` / endpoint / key env vars
      with prefix `BUNSTATION_S3_PREFIX` (`storage.ts`,
      `POST .../snapshots/:id/upload`, CLI `upload`, 409 when
      unconfigured).
- [x] Backups of the agent's own DB and `apps/<app>/env/*.env`: copy
      the control DB with `VACUUM INTO` and every app's env files into
      `<dataDir>/backups/<id>/` with a manifest; keep the last 5
      (`BUNSTATION_AGENT_BACKUP_RETENTION`), schedule daily at 04:00
      (`BUNSTATION_AGENT_BACKUP_CRON`), list/create/remove through
      `/api/v1/agent-backups` and the CLI (`backups.ts`, `backups`).
- [x] Notifications on failed deploys: the deploy queue posts a JSON
      webhook (`event: "deploy.failed"` with the deployment, app,
      environment, ref, sha, trigger and error) to the URL set in
      Activity (`GET/PUT /notifications`, `POST /notifications/test`);
      delivery failures are logged and never fail a deploy
      (`notifications.ts`, `deploy-queue.ts` `onFailed`, `settings`).
- [x] Release pruning: after a deploy finishes, releases beyond the last
      `BUNSTATION_RELEASE_RETENTION` (default 5) per app are deleted from
      the control DB and disk, keeping any release an environment points
      at or an in-flight deploy names (`releases.ts` `prune`,
      `pipeline.ts` `pruneReleases`).

### Networking

- [x] Cloudflare Tunnel API mode: connect one zone with an API token,
      create/reuse the tunnel, run `cloudflared`, push ingress and DNS
      for `<app>.<zone>`, `<app>-staging.<zone>` and `hooks.<zone>`,
      sync and disconnect (`cloudflare.ts`, `cloudflared.ts`).
- [x] Custom domains outside one Cloudflare zone: add a hostname for an
      app's staging or production environment in any zone of the same
      Cloudflare account; the agent finds the zone by longest suffix,
      creates the proxied CNAME there, adds it to the tunnel ingress
      and removes the CNAME and row on remove or app delete. API mode
      only (token mode has no API access); duplicates, generated and
      `hooks` hostnames are rejected (`cloudflare.ts` `addCustomDomain`,
      `removeCustomDomain`, `beforeAppDeleted`, settings UI section).
- [x] Cloudflare Tunnel token mode: connect with a tunnel token from the
      Zero Trust dashboard (`mode: "token"`, `tunnelToken`); BunStation
      stores it encrypted, runs cloudflared with it and leaves public
      hostname rules and DNS in Cloudflare. Status reports `mode` and no
      managed hostnames; sync restarts the connector; disconnect stops it
      and forgets the token (`cloudflare.mode` column migration).
- [x] Management API and dashboard on loopback `7777`; deploy API and
      webhook on loopback `7778` (`server.ts`).
- [x] Automatic GitHub webhooks: connect a GitHub token in the dashboard
      (encrypted with `secrets.key`, never returned); connecting, app
      add/delete and Cloudflare zone changes sync one push webhook per
      app repository through the GitHub API (`github.ts`), adopting
      hooks already pointing at `hooks.<zone>/github`, patching URL or
      secret changes, recreating deleted hooks and deleting hooks on app
      delete and disconnect. Hooks use a station-generated webhook
      secret; `POST /github` accepts the stored secret or
      `BUNSTATION_WEBHOOK_SECRET`.

### Supervisor and installer

- [x] systemd supervisor on a VPS: `bunstation.service`, one
      `bunstation-app-<name>-<env>.service` per environment as
      `app-<name>` with sandboxing and a root-owned 0600 env file
      (`systemd.ts`).
- [x] Local child-process supervisor for dev machines (`supervisor.ts`).
- [x] `scripts/install.sh` for a systemd Linux VPS, CI checks,
      `v*` release workflow for `linux-x64` / `linux-arm64` AOT assets,
      GitHub Pages workflow for the landing page and installer.

### Dashboard

- [x] React dashboard embedded in the agent AOT: app switcher, staging
      and production cards, versions with promote and rollback, deploy
      form and logs, activity, Cloudflare view, env editor, deploy
      tokens, data snapshots with restore (manual and scheduled),
      custom domains, Runtime view with Bun installs and rebuilds,
      Activity notifications webhook, add/delete app; `bin/bunstation`
      local CLI for the SSH tunnel and deploy
      (`apps/ui/src/`).
- [x] Dashboard dev loop uses Bun's fullstack dev server: the HTML import
      route is shared with production, `BUNSTATION_UI_DEV=1` (set by
      `bun run agent`) enables HMR with React Fast Refresh and
      per-request bundling, and the old `ui:build` / `ui:watch` static
      override is gone.

### Docs and pages

- [x] README, `docs/design.md`, `docs/m0.md`,
      `docs/decisions.md`, `apps/ui/DESIGN.md`, this tracker.
- [x] GitHub Pages is live at `https://rifaldhiaw.github.io/bunstation/`
      (source: GitHub Actions); `.github/workflows/pages.yml` deploys the
      landing page and installer from `site/` and `scripts/install.sh` on
      push to `main`.

## Decisions (closed for v1)

- [x] API schemas vs service validation: stay type-only; validation
      stays in the services with the error envelope. Zod (~0.7 MB) or
      Valibot (~1 MB) would grow the AOT for a check that the build
      already type-checks and the services enforce. Revisit only if a
      schema-rich OpenAPI document is needed
      ([decisions.md](decisions.md#api-schemas-stay-type-only-for-v1)).
- [x] "Separate per-env secret files": covered by the per-environment
      root-owned env files (including blue-green colour files) plus the
      agent DB/env-file backup; no separate secret-file mechanism in v1
      ([decisions.md](decisions.md#separate-per-env-secret-files-covered-by-env-files--backups)).

## Out of v1 (per design)

Container runtimes, managed Postgres/Redis addons, direct-domain HTTPS
outside the tunnel, one-click service catalog, teams and roles, PR
preview environments, autoscaling, non-Bun builds.
