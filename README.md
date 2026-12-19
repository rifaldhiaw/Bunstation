# Bunstation

Push-to-deploy for Bun 1.5 apps on a small VPS: push `main` → staging,
promote staging → production from the dashboard, many apps per VPS, one
shared Bun runtime, no Docker, SQLite by default.

This repository is the prototype. Design: [docs/design.md](docs/design.md).
M0 spike results: [docs/m0.md](docs/m0.md). Dashboard design notes:
[apps/ui/DESIGN.md](apps/ui/DESIGN.md).

## Status

Working today:

- Bun agent serving two loopback HTTP servers: management API and
  dashboard on `127.0.0.1:7777`, deploy API and GitHub webhook on
  `127.0.0.1:7778`.
- **Dashboard** at the management port (open it through your SSH tunnel on
  a VPS): app rail, environment strips, versions list with promote and
  rollback, manual staging deploys with logs, deploy tokens, global
  activity, Cloudflare connection view, and the add/delete app forms. The
  dashboard is embedded in the agent's program file; a static directory is
  only a development override.
- **Push-to-deploy to staging:** `POST /github` accepts GitHub push
  events for a branch (`main` by default), verifies
  `X-Hub-Signature-256` with `BUNSTATION_WEBHOOK_SECRET`, and queues a
  staging deploy for matching apps.
- **Production is a promotion:** the dashboard's Versions section lists
  every release with whether it is live on staging and production.
  Promoting starts the same artifact on production without rebuilding;
  production only moves to a release that has been live on staging.
  Rolling back picks an older release that was live in production.
- **Cloudflare Tunnel (prototype):** connect one Cloudflare zone with an
  API token; BunStation creates/reuses the `bunstation-<zone>` tunnel,
  runs `cloudflared` as a local child process, pushes tunnel ingress and
  keeps a proxied CNAME per app environment (`<app>.<zone>` and
  `<app>-staging.<zone>`) pointed at `<tunnelId>.cfargotunnel.com`.
  Connection tokens are encrypted at rest, app add/delete resyncs
  automatically, and the dashboard can sync or disconnect.
- SQLite control DB (`bun:sqlite`, WAL) with apps, environments,
  releases, deployments, deploy logs, deploy tokens and the Cloudflare
  connection.
- App CRUD; each new app gets `staging` and `production` environments
  with unique loopback ports assigned from `20000–29999`.
- Deploy tokens scoped to one app and a ref prefix; they deploy to
  staging only, are stored hashed, shown once, revocable.
- Deploy queue: one active deploy per app-environment, a newer queued
  deploy supersedes the pending one, failures are recorded, interrupted
  deploys are failed on startup.
- **Real build pipeline:** fetch source → `bun install` (when there is a
  `package.json`) → `bun compile --no-compile-runtime` → release manifest
  → start on the shared Bun runtime → health check → rollback to the
  previous release on failure.
- Source fetching from GitHub's `codeload.github.com` zip endpoint
  (public repos; `BUNSTATION_GITHUB_TOKEN` for private), or a
  development override that uses a local directory.
- Local app supervisor for development: each app environment runs as a
  child process (`bun --aot-program-file`) on `127.0.0.1:<port>` with
  injected `PORT`, `HOST`, `DATA_DIR`, `APP_NAME`, `APP_ENV`, `GIT_SHA`,
  `RELEASE_ID`, `NODE_ENV=production`.
- Deploy logs stored in SQLite (`deployment_logs`, last 2000 returned)
  and shown in the dashboard; active deploys poll while they run.

Not yet built: SSH tunnel helper, systemd units (including a VPS
`cloudflared.service`) and the VPS supervisor, Cloudflare token mode and
custom domains, runtime upgrades, per-app env var editor and secrets,
blue-green deploys, release pruning, crash auto-restart, app restart after
an agent reboot, automatic GitHub webhook creation (add the webhook by
hand for now), and live log streaming (polling for now).

## Requirements

- Bun 1.5.0 (`bun --version`). The AOT compiler and shared runtime are
  the reason this project exists.
- macOS or Linux for development. The VPS target is Linux + systemd.
- Network access to GitHub from the agent when using GitHub source.

## Run the agent and dashboard

For the single artifact (agent and dashboard in one program file):

```sh
bun install
bun run build   # -> dist/bunstation.aot
bun run start   # bun --aot-program-file dist/bunstation.aot
```

For UI iteration:

```sh
bun run ui:watch    # rebuild apps/ui/dist while you edit
bun run agent       # dev: serves apps/ui/dist as a static override
```

`bun run agent` sets `BUNSTATION_UI_DIR=apps/ui/dist`; if that folder has
no `index.html`, the agent falls back to the embedded dashboard, so it
works from a fresh clone too. The compiled artifact always embeds the
dashboard, so there is no UI directory or UI build step on the VPS.

Open `http://127.0.0.1:7777/` on your machine, or through
`ssh -N -L 7777:127.0.0.1:7777 root@<vps>` on a VPS. The agent prints
where the dashboard comes from, where the DB lives, and whether the
GitHub webhook is configured. `bun run build` measured 3.3 MB and about
170 ms with React, the dashboard and its fonts included.

| Variable                        | Default            | Meaning                                                                                    |
| ------------------------------- | ------------------ | ------------------------------------------------------------------------------------------ |
| `BUNSTATION_DATA_DIR`           | `./.data`          | data directory; DB is `<dir>/bunstation.db`                                                |
| `BUNSTATION_HOST`               | `127.0.0.1`        | bind address; keep loopback                                                                |
| `BUNSTATION_PORT`               | `7777`             | management API + dashboard port                                                            |
| `BUNSTATION_DEPLOY_PORT`        | `7778`             | deploy API + GitHub webhook port                                                           |
| `BUNSTATION_UI_DIR`             | unset              | **development only:** serve the dashboard from this directory instead of the embedded UI   |
| `BUNSTATION_BUN`                | `process.execPath` | Bun binary used to install/compile/run apps                                                |
| `BUNSTATION_SOURCE_DIR`         | unset              | **development only:** copy this directory as every app's source instead of fetching GitHub |
| `BUNSTATION_GITHUB_TOKEN`       | unset              | bearer token sent to `codeload.github.com` for private repos                               |
| `BUNSTATION_WEBHOOK_SECRET`     | unset              | GitHub webhook secret; when unset `POST /github` returns 503                               |
| `BUNSTATION_CLOUDFLARED`        | `cloudflared`      | binary used for the Cloudflare Tunnel child process                                        |
| `BUNSTATION_HEALTH_TIMEOUT_MS`  | `15000`            | how long to wait for `healthPath` after starting a release                                 |
| `BUNSTATION_COMMAND_TIMEOUT_MS` | `300000`           | timeout for `bun install` and `bun compile`                                                |

Do not bind the management port to a public interface; the SSH tunnel is
its authentication. The current supervisor is a local child-process
supervisor; systemd is the next supervisor.

## Push to staging, promote to production

For GitHub:

1. Add the webhook to your repository: payload URL
   `https://hooks.<zone>/github` (the Cloudflare tunnel routes
   `hooks.<zone>` to the deploy API port, `7778`), content type
   `application/json`, the same secret as `BUNSTATION_WEBHOOK_SECRET`,
   and push events. For local testing, the webhook URL is
   `http://127.0.0.1:7778/github`.
2. Push to `main` (or the app's `stagingBranch`). The webhook queues a
   staging deploy with the new commit; the artifact is built and started
   on staging.
3. Open the app in the dashboard when staging is **Live**. The Versions
   section shows that release as **Live now** on staging; choose
   **Promote to production** (also on the production strip when
   production is behind staging).
4. Confirm. Production starts the same artifact on its port with
   `APP_ENV=production`; nothing is rebuilt. If the health check fails,
   production returns to its previous release.
5. To roll back, open **Versions** and choose **Roll back to this** on an
   older release that was live in production.

Production only moves to a release that has been live on staging, or
back to a release that was live in production. Tags are ignored by the
webhook; the release records the commit SHA and ref (`refs/heads/main`).

Try it locally with the bundled example app (no GitHub or webhook):

```sh
bun run build
BUNSTATION_SOURCE_DIR=./examples/hello bun run start
```

For UI work while iterating, keep `bun run ui:watch` running and use
`BUNSTATION_SOURCE_DIR=./examples/hello bun run agent` instead, so a
dashboard rebuild shows up on refresh without restarting the agent.

Open `http://127.0.0.1:7777/`, choose **New app**, and enter:

- App name: `hello`
- Repo URL: `https://github.com/acme/hello` (ignored while the local
  source override is set)
- Health path: `/health`

On **Staging**, choose **Deploy to staging**, keep `refs/heads/main`, and
paste any 40-character hex SHA (for example
`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`; with `BUNSTATION_SOURCE_DIR`
the SHA is only a label). The deploy opens its log automatically. When
it reaches **Live**, the production strip offers **Promote staging
release**; confirm it, and production starts the same artifact on port
`20001`. The app answers on `http://127.0.0.1:20000/health` and
`http://127.0.0.1:20001/health`.

Use **Deploy tokens** to create a staging token for your own CI; the raw
token appears once, with a copy button. Tokens deploy to staging; use
**Versions** to promote to production. **Activity** lists every deploy
across your apps. For a real GitHub repo, unset `BUNSTATION_SOURCE_DIR`
and use the repo's real URL; public repos work without a token, private
repos need `BUNSTATION_GITHUB_TOKEN`.

## Cloudflare Tunnel

The prototype integrates one Cloudflare zone directly. In the dashboard,
open **Cloudflare** in the rail and connect the zone:

1. In Cloudflare, create an API token with **Account → Cloudflare
   Tunnel: Edit**, **Zone → DNS: Edit** and **Zone → Zone: Read**. The
   zone's nameservers must already point at Cloudflare.
2. Paste the token and the zone name in the dashboard. The agent verifies
   the token, finds the zone, creates (or reuses) the
   `bunstation-<zone>` tunnel, encrypts both the API token and the tunnel
   token with `<BUNSTATION_DATA_DIR>/secrets.key` (0600, AES-256-GCM),
   starts `cloudflared tunnel --no-autoupdate run --token …` as a child
   process, pushes ingress rules to the tunnel and creates the DNS
   records.
3. Each app environment gets one hostname, one level under the zone:
   `<app>.<zone>` for production and `<app>-staging.<zone>` for staging.
   Both are proxied CNAMEs to `<tunnel-id>.cfargotunnel.com`; ingress
   points them at `http://127.0.0.1:<port>` with a catch-all
   `http_status:404`. The one-level shape stays under Cloudflare's
   Universal SSL certificate (`*.<zone>`), so no custom certificate is
   needed.
4. The same tunnel routes `hooks.<zone>` to the deploy API port
   (`7778`): the GitHub webhook URL is
   `https://hooks.<zone>/github` and the deploy API is
   `https://hooks.<zone>/api/v1/deploy`. Both are shown on the
   Cloudflare view with copy buttons. `hooks` is reserved as an app name.
5. Adding or deleting an app resyncs the tunnel ingress and DNS
   automatically. **Sync DNS and tunnel** re-applies everything and
   starts `cloudflared` again if it stopped.
6. **Disconnect** stops the local `cloudflared` process and forgets the
   stored tokens. The tunnel and DNS records stay in Cloudflare; delete
   them there if you no longer want them.

Existing records for a hostname that do not match the expected proxied
CNAME fail the sync with a message naming the hostname; rename the app or
remove that record first. Hostnames are not reachable until `cloudflared`
is running; the connector status on the Cloudflare view shows whether it
is. The management dashboard stays on the SSH tunnel and is not routed
through Cloudflare.

On a VPS the next step is the systemd `cloudflared.service` unit instead
of the local child process; the current runner is the development
prototype. Token mode (paste a tunnel token created in the Zero Trust
dashboard), custom domains and wildcard hostnames come later.

## App build contract

- The repository (plus `rootDirectory`, if configured) must contain a
  Bun 1.5 entry point. The entry is picked from the app's `entry`, else
  `package.json` `bin`/`module`/`main` (if the file exists), else common
  files such as `src/index.ts`, `src/server.ts`, `server.ts`,
  `index.ts`, `src/index.html` and `index.html`.
- If a `package.json` exists, the pipeline runs `bun install`
  (`--frozen-lockfile` when `bun.lock` exists). Otherwise install is
  skipped.
- The compiled program must serve HTTP on `HOST` and `PORT` from the
  environment and return 2xx on the app's `healthPath`.
- Possible env vars at runtime: `PORT`, `HOST=127.0.0.1`,
  `NODE_ENV=production`, `APP_NAME`, `APP_ENV`, `DATA_DIR` (the only
  persistent data directory), `GIT_SHA`, `RELEASE_ID`. Per-app env vars
  come later.
- Compiled program files do not autoload `.env`; use the environment.
- The compiled artifact, manifest and data live under
  `.data/apps/<app>/releases/<releaseId>/` and
  `.data/apps/<app>/data/`. Build workspaces are removed when the deploy
  finishes, whether it succeeds or fails. Promoting does not create a
  new release or touch the build workspace.

## API

Management API (`127.0.0.1:7777`, no auth; SSH tunnel is the auth). It
also serves the built dashboard for non-`/api/` GETs when
`apps/ui/dist/index.html` exists.

| Method   | Path                                                | Purpose                                                                                                    |
| -------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/health`                                    | health                                                                                                     |
| `GET`    | `/api/v1/meta`                                      | agent version, Bun version, data dir, ports                                                                |
| `GET`    | `/api/v1/apps`                                      | list apps with environments and ports                                                                      |
| `POST`   | `/api/v1/apps`                                      | create app (`name`, `repoUrl`; optional `rootDirectory`, `entry`, `healthPath`, `stagingBranch`)           |
| `GET`    | `/api/v1/apps/:appId`                               | get app with environments and ports                                                                        |
| `DELETE` | `/api/v1/apps/:appId`                               | delete app and cascade DB rows                                                                             |
| `GET`    | `/api/v1/apps/:appId/versions`                      | releases with staging/production live and current flags                                                    |
| `POST`   | `/api/v1/apps/:appId/promote`                       | promote the staging release to production (`releaseId` optional); an older prod-live release is a rollback |
| `POST`   | `/api/v1/apps/:appId/deploy-tokens`                 | create a staging deploy token (`label`, `refPrefix` optional)                                              |
| `GET`    | `/api/v1/apps/:appId/deploy-tokens`                 | list tokens (no secrets)                                                                                   |
| `DELETE` | `/api/v1/deploy-tokens/:tokenId`                    | revoke token                                                                                               |
| `GET`    | `/api/v1/apps/:appId/deployments`                   | list deployments (`?environment=` optional)                                                                |
| `POST`   | `/api/v1/apps/:appId/environments/:env/deployments` | manual deploy from a commit (`ref`, `sha`)                                                                 |
| `GET`    | `/api/v1/deployments`                               | recent deployments across all apps                                                                         |
| `GET`    | `/api/v1/deployments/:id`                           | get deployment                                                                                             |
| `GET`    | `/api/v1/deployments/:id/logs`                      | last 2000 deploy log lines                                                                                 |
| `GET`    | `/api/v1/cloudflare`                                | Cloudflare connection status, hostnames, connector state, last sync                                        |
| `POST`   | `/api/v1/cloudflare/connect`                        | connect a zone (`apiToken`, `zoneName`): verify token, create/reuse tunnel, start cloudflared, sync        |
| `POST`   | `/api/v1/cloudflare/sync`                           | re-apply tunnel ingress and DNS records                                                                    |
| `DELETE` | `/api/v1/cloudflare`                                | stop cloudflared and forget the connection (leaves the tunnel and DNS in Cloudflare)                       |

Deploy API + webhook (`127.0.0.1:7778`):

| Method | Path                      | Purpose                                                            |
| ------ | ------------------------- | ------------------------------------------------------------------ |
| `POST` | `/github`                 | GitHub push webhook; `main` / `stagingBranch` → staging            |
| `POST` | `/api/v1/deploy`          | enqueue a staging deploy (`app`, `ref`, `sha`) with a bearer token |
| `GET`  | `/api/v1/deployments/:id` | status for the token's app, staging deployments only               |

Errors are JSON: `{ "error": { "code": "...", "message": "..." } }`.
Tokens are 256-bit random values stored as SHA-256 hashes; the raw token
is only returned once at creation. Revoking a token makes it fail with
`401 INVALID_TOKEN`. Scope or ref mismatches return `403
TOKEN_SCOPE_MISMATCH` or `403 TOKEN_REF_FORBIDDEN`. Tokens deploy to
staging only and default to `refs/heads/<stagingBranch>`; a custom prefix
(or `refs/`) can be passed. Promotion in the dashboard does not use
tokens.

Deploying to staging from your own CI is a direct call:

```sh
curl -fsS -X POST http://127.0.0.1:7778/api/v1/deploy \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"app":"hello","ref":"refs/heads/main","sha":"<40-hex-sha>"}'
```

The response is `202 { "deployment": { ... } }`. Poll
`GET /api/v1/deployments/<id>` with the same token until `status` is
`live` or `failed`. Sending an `environment` other than `staging` returns
`400 TOKEN_STAGING_ONLY`; promote production in the dashboard. Through
Cloudflare Tunnel the deploy API is at
`https://hooks.<zone>/api/v1/deploy`; locally it is
`http://127.0.0.1:7778/api/v1/deploy`.

## Checks

```sh
bun check   # type check, Bun 1.5 built-in
bun lint    # lint, Bun 1.5 built-in
bun fmt     # format, Bun 1.5 built-in
bun test    # 51 tests across 11 files, including real compile/run/promote/rollback and Cloudflare sync with a fake API and fake cloudflared
bun run build          # dist/bunstation.aot, agent + dashboard in one program file
bun run ui:build       # dev static UI into apps/ui/dist (ui:watch uses this)
bun run spike          # M0 AOT spike; writes spikes/aot/.work/report.json
```

The package scripts do not use the names `check`, `lint`, `fmt` or
`compile`, so Bun's built-in commands are not shadowed. The intentional
type-error fixtures live in `spikes/aot/type-error/` and
`apps/agent/test/fixtures/type-error/` and are excluded from root
`bun check`; the spike and pipeline tests compile them to verify that the
build fails.

## Layout

```
apps/agent/src/       agent: Bun.serve servers, bun:sqlite, app service,
                      deploy tokens, deploy queue, release service, logs,
                      real pipeline, local supervisor, GitHub/directory
                      source, GitHub webhook, static dashboard serving,
                      Cloudflare tunnel service, local cloudflared child
                      process, secrets encryption
apps/agent/test/      bun:test tests for services, queue, HTTP API, logs,
                      source fetchers, webhook, static UI, versions and
                      promote/rollback, real compile/run/promote,
                      secrets, cloudflared, Cloudflare sync
apps/ui/src/          React 19 dashboard, custom CSS, self-hosted fonts,
                      Cloudflare connection view
apps/ui/DESIGN.md     dashboard design direction and tokens
examples/hello/       tiny Bun.serve app for the local pipeline demo
packages/shared/      shared API types
spikes/aot/           M0 AOT fixtures and runner
docs/design.md        architecture and roadmap
docs/m0.md            M0 measurements and findings
```

## M0 highlights

- A compiled `Bun.serve` app is only ~576–688 KB as a program file and
  runs on the shared Bun runtime (`bun --aot-program-file app.aot`).
- AOT program files are not portable across Bun versions/platforms, so
  builds run on the VPS and each release pins its Bun version.
- Type errors fail the build and write no artifact; that is the deploy
  gate.
- AOT program files inject env from the process environment and do not
  autoload `.env`; the runtime env source is the supervisor.
- `--aot-program-file` must be the first argument; Bun flags go in
  `BUN_OPTIONS`.

See [docs/m0.md](docs/m0.md) for the numbers and open items.
