# Bunstation

Push-to-deploy for Bun 1.5 apps on a small VPS: push `main` → staging,
promote staging → production from the dashboard, many apps per VPS, one
shared Bun runtime, no Docker, SQLite by default.

This repository is the prototype. Design: [docs/design.md](docs/design.md).
M0 spike results: [docs/m0.md](docs/m0.md). Decisions:
[docs/decisions.md](docs/decisions.md). Task tracker:
[docs/tasks.md](docs/tasks.md). Dashboard design notes:
[apps/ui/DESIGN.md](apps/ui/DESIGN.md).

## Status

Working today:

- Bun agent serving two loopback HTTP servers: management API and
  dashboard on `127.0.0.1:7777`, deploy API and GitHub webhook on
  `127.0.0.1:7778`.
- **Dashboard** at the management port (open it through your SSH tunnel on
  a VPS): a top bar with an app switcher, staging and production cards,
  versions list with promote and rollback, manual staging deploys with
  logs, deploy tokens, global activity, Cloudflare connection view, and
  the add/delete app forms. The dashboard is served through Bun's HTML
  import route and embedded in the agent's program file;
  `BUNSTATION_UI_DEV=1` (set by `bun run agent`) turns on Bun's fullstack
  dev server with HMR and per-request bundling for dashboard work.
- **Typed API contract:** `packages/api` defines the management API and
  the deploy API as an oRPC v2 contract for every `/api/v1` route. The
  agent serves both through `OpenAPIHandler`, keeping the same REST
  paths, status codes, JSON error envelope and 405s documented below;
  the dashboard calls the management API through a typed `OpenAPILink`
  client. Only `POST /github` (raw-body HMAC verification) stays on the
  hand-written router.
- **Push-to-deploy to staging:** `POST /github` accepts GitHub push
  events for a branch (`main` by default), verifies
  `X-Hub-Signature-256` with the connected GitHub webhook secret (or
  `BUNSTATION_WEBHOOK_SECRET` for manual webhooks), and queues a staging
  deploy for matching apps.
- **Automatic GitHub webhooks:** connect a GitHub token in the dashboard
  (**GitHub** in the top bar; stored encrypted and never returned;
  fine-grained Contents: Read + Webhooks: Read and write, or classic
  `repo` + `admin:repo_hook`). Connecting creates a push webhook for
  every app repository at `https://hooks.<zone>/github` (or adopts one
  already pointing there), each new app gets its webhook automatically,
  deleting an app removes it, and syncing updates them when the
  Cloudflare zone changes. **Disconnect** removes the webhooks Bunstation
  created and forgets the token.
- **Production is a promotion:** the dashboard's Versions section lists
  every release with whether it is live on staging and production.
  Promoting starts the same artifact on production without rebuilding;
  production only moves to a release that has been live on staging.
  Rolling back picks an older release that was live in production.
- **Blue-green production:** production runs behind an in-agent front
  door on its environment port (the port Cloudflare Tunnel points at).
  Two units and ports (`-blue` = port + 10000, `-green` = port + 20000)
  take turns: a deploy, promote, rollback or env change starts the idle
  colour, waits for its health check, flips the front door to it, then
  stops the old colour, so production keeps serving through the switch.
  On a failed health check the new colour stops and the old one keeps
  the traffic. Staging stays restart-based on its own port. The front
  door comes back after an agent restart for every production release.
- **Cloudflare Tunnel:** connect in either mode: one Cloudflare zone
  with an API token (Bunstation creates/reuses the `bunstation-<zone>`
  tunnel, pushes ingress and keeps a proxied CNAME per app environment
  `<app>.<zone>` / `<app>-staging.<zone>` plus `hooks.<zone>`, all pointed
  at `<tunnelId>.cfargotunnel.com`), or a tunnel token pasted from the
  Zero Trust dashboard (Bunstation runs `cloudflared` with it; public
  hostname rules and DNS stay in Cloudflare). `cloudflared` runs as a
  local child process on dev machines or `bunstation-cloudflared.service`
  with systemd on a VPS. Tokens are encrypted at rest, app add/delete
  resyncs in API mode, and the dashboard can sync or disconnect.
  With an API token, **custom domains** in any zone of the same
  Cloudflare account can be pointed at an app's staging or production
  environment; the tunnel routes the hostname and the CNAME is created
  in that zone.
- **Builder user separation:** on a systemd VPS, builds run as a
  separate `builder` user in a transient systemd scope with
  `MemoryMax=512M` and `CPUQuota=50%` (`setpriv` drops privileges and
  sets no-new-privs). The agent creates the user on first build, gives
  the build workspace and release dir to `builder` while `bun install`
  and `bun compile` run with its own home and Bun cache, then hands the
  release dir back to root so it is read-only to the app. Local dev
  machines build as the agent user; `BUNSTATION_BUILDER_USER=off` turns
  it off on a VPS, and `BUNSTATION_BUILDER_HOME` moves the builder home
  (default `<dataDir>/builder`).
- **Runtime upgrades:** **Runtime** in the dashboard lists the Bun
  versions installed for builds. Installing a version downloads
  `bun-<os>-<arch>.zip` and `SHASUMS256.txt` from the Bun GitHub
  release, verifies the SHA-256 checksum, unpacks it to
  `<versions dir>/<version>/bun` (default `/opt/bun/versions/<ver>/bun`
  on a VPS, `.data/bun/versions` on a dev machine) and makes it the
  build runtime for new releases; existing releases keep running on the
  `bunVersion` recorded with them. **Rebuild apps on Bun <version>**
  queues a staging rebuild (trigger `rebuild`) for every app whose
  staging release uses an older runtime; the queue runs them one at a
  time with health checks and production flips blue-green. A version
  can be removed only when it is not the agent's runtime, not the build
  runtime, no release in the control DB uses it and no systemd unit
  points at it.
- **systemd supervisor on a VPS:** `bunstation.service` runs the agent;
  each app environment is a generated
  `bunstation-app-<name>-<env>.service` running as `app-<name>` with
  `Restart=always`, a root-owned env file (0600), `ProtectSystem=strict`
  and write access only to its data directory. Apps and the tunnel keep
  running when the agent restarts and come back after a reboot. Deleting
  an app stops and disables its units and removes their unit and env
  files; release files, snapshots and app data stay on disk. Dev machines
  use local child processes instead.
- **Env vars:** per app and environment (`staging` / `production`) in
  the dashboard. Values are encrypted at rest with `secrets.key`,
  injected into the systemd env file (0600) or local child process, and
  returned only through the loopback management API. `PORT`, `HOST`,
  `DATA_DIR`, `APP_NAME`, `APP_ENV`, `GIT_SHA`, `RELEASE_ID`,
  `NODE_ENV`, `HOME` and `PATH` are reserved. Saving env vars for a live
  environment rewrites its env file and restarts the release; if the
  health check fails, the previous env is restored and the environment
  restarts with it.
- **SQLite data snapshots:** `VACUUM INTO` copies of every `*.db` in
  an app's `DATA_DIR`, kept per app (the last 5 by default,
  `BUNSTATION_SNAPSHOT_RETENTION`). Bunstation takes one
  automatically before production switches releases, and Settings can
  take one on demand or restore any snapshot. Restoring stops the
  running environments, saves the current SQLite files as a
  `pre-restore` snapshot, replaces them with the snapshot (removing
  databases created since) and starts the app again on its current
  releases. **Drill** runs SQLite `PRAGMA integrity_check` on every
  file in a snapshot and reports its table count (Settings button,
  `POST /api/v1/apps/:appId/snapshots/:snapshotId/drill`, CLI
  `drill`). **Upload** copies a snapshot's manifest and SQLite files to
  S3-compatible object storage (`BUNSTATION_S3_BUCKET`,
  `BUNSTATION_S3_ACCESS_KEY_ID`, `BUNSTATION_S3_SECRET_ACCESS_KEY`,
  optional `BUNSTATION_S3_ENDPOINT`, `BUNSTATION_S3_REGION` and
  `BUNSTATION_S3_PREFIX`, default `bunstation`) through `Bun.S3Client`;
  without that config upload returns `409 STORAGE_NOT_CONFIGURED`. Two
  `Bun.cron` jobs run inside the agent: a scheduled
  snapshot of every app (`BUNSTATION_SNAPSHOT_CRON`, default
  `0 3 * * *`, reason `scheduled`) and a cleanup job
  (`BUNSTATION_CLEANUP_CRON`, default `30 3 * * *`) that prunes
  snapshots beyond retention and removes orphaned snapshot directories.
  Set either variable to `off` to disable that job; a failed scheduled
  snapshot is logged and skipped.
- **Agent backups:** `bunstation backup` (or API
  `POST /api/v1/agent-backups`) copies the agent's own control DB
  with `VACUUM INTO` and every app's `env/*.env` files (including
  blue-green colour env files) into `<dataDir>/backups/<id>/` with a
  `manifest.json`. The last 5 are kept (`BUNSTATION_AGENT_BACKUP_RETENTION`,
  or `GET /api/v1/agent-backups` / CLI `bunstation backups` to list
  them). A `Bun.cron` job takes one every day at 04:00
  (`BUNSTATION_AGENT_BACKUP_CRON`; set to `off` to disable). There is no
  restore command for agent backups yet; stop the agent and copy
  `bunstation.db` back from a backup directory if you need one.
- **Failed deploy notifications:** set a webhook URL in **Activity** and
  Bunstation POSTs JSON (`event: "deploy.failed"` with the deployment,
  app, environment, ref, sha, trigger and error) when a deploy fails.
  Delivery failures are logged and never fail a deploy; **Send test**
  posts a `test` payload. The URL is stored in the control DB and
  cleared by saving it empty.
- **Release pruning:** after a deploy finishes, releases beyond the last
  5 per app (`BUNSTATION_RELEASE_RETENTION`) are pruned from the control
  DB and disk. A release an environment still points at or an in-flight
  deploy needs is kept.
- **Installer, CI and releases:** `scripts/install.sh` installs pinned
  Bun 1.5.0, cloudflared, the release AOT program file and
  `bunstation.service` on a systemd Linux VPS. GitHub Actions runs checks
  and tests, publishes `linux-x64` and `linux-arm64` AOT assets on `v*`
  tags, and deploys the landing page and installer to GitHub Pages.
- SQLite control DB (`bun:sqlite`, WAL) with apps, environments,
  releases, deployments, deploy logs, deploy tokens, data snapshots, the
  Cloudflare connection, the GitHub connection and its app webhooks.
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
- App supervisor: each app environment runs on `127.0.0.1:<port>` with
  injected `PORT`, `HOST`, `DATA_DIR`, `APP_NAME`, `APP_ENV`, `GIT_SHA`,
  `RELEASE_ID`, `NODE_ENV=production` — as a systemd unit on a VPS or a
  local child process on a dev machine.
- Deploy logs stored in SQLite (`deployment_logs`, last 2000 returned)
  and streamed to the dashboard live over SSE through an oRPC
  `AsyncIteratorObject`: catch-up lines first, then new lines as they
  are written, resumable with `Last-Event-ID`, closing when the deploy
  reaches a terminal status. `GET /api/v1/deployments/:id/logs` still
  returns the stored lines; deployment status still polls while a deploy
  runs.

Every v1 item in the tracker is built; out-of-v1 ideas (container
runtimes, managed add-ons, direct-domain HTTPS, teams, PR previews,
autoscaling, non-Bun builds) are listed in `docs/tasks.md`, and the two
open questions closed for v1 are recorded in `docs/decisions.md`.

## Requirements

- Bun 1.5.0 (`bun --version`). The AOT compiler and shared runtime are
  the reason this project exists.
- macOS or Linux for development. The VPS target is Linux with systemd
  (x86_64 or aarch64), root SSH, and outbound access to GitHub and
  Cloudflare.
- Network access to GitHub from the agent when using GitHub source.

## Install on a VPS

GitHub Pages is enabled for this repository (**Settings → Pages → Source:
GitHub Actions**) and serves the landing page and installer at
`https://rifaldhiaw.github.io/bunstation/`. Push a release tag so the
binary exists:

```sh
git tag v0.1.0
git push origin v0.1.0
```

The Release workflow builds the agent on Linux and attaches
`bunstation-linux-x64.aot` and `bunstation-linux-arm64.aot` with a
`SHA256SUMS` file to the GitHub Release. Release assets on a public
repository are public: no GitHub login is needed to download them.
(Actions artifacts are different: they expire and need an authenticated
API call, so the installer uses Release assets, not Actions artifacts.)

On a Linux VPS with systemd and root SSH:

```sh
curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<vps> bash
```

The installer installs pinned Bun 1.5.0 at
`/opt/bun/versions/1.5.0/bun`, cloudflared at
`/usr/local/bin/cloudflared`, the latest agent at
`/opt/bunstation/bunstation.aot`, and systemd unit
`bunstation.service` with `/etc/bunstation/agent.env` (0600). It starts
the agent and leaves apps and the tunnel as systemd units. Re-running the
installer updates the agent and restarts only the agent; optional
`BUNSTATION_RELEASE=v0.1.0` pins a release, and
`BUNSTATION_WEBHOOK_SECRET` / `BUNSTATION_GITHUB_TOKEN` are written to
the env file on first install. To change them later, edit
`/etc/bunstation/agent.env` and run `systemctl restart bunstation`.

Open the dashboard through SSH:

```sh
ssh -N -L 7777:127.0.0.1:7777 root@<vps>
open http://127.0.0.1:7777/
```

The landing page is at
`https://rifaldhiaw.github.io/bunstation/` and the installer script is
served from the same Pages site.

### Local CLI

`bin/bunstation` is a small Bun CLI for your own machine. It talks JSON
to the agent over SSH (nothing new is exposed publicly) and can hold the
dashboard tunnel open:

```sh
./bin/bunstation dashboard --host root@<vps>   # ssh tunnel + open browser
./bin/bunstation tunnel --host root@<vps>      # tunnel, print URL
./bin/bunstation status --host root@<vps>      # GET /api/v1/health over SSH
./bin/bunstation apps --host root@<vps>        # apps, ports, live releases
./bin/bunstation deploy api --sha <40-hex> --wait --host root@<vps>
./bin/bunstation logs <deployment-id> --host root@<vps>
./bin/bunstation backup --host root@<vps>       # back up agent DB + env files
./bin/bunstation backups --host root@<vps>      # list agent backups
./bin/bunstation drill api <snapshot-id> --host root@<vps>
./bin/bunstation upload api <snapshot-id> --host root@<vps>
```

`BUNSTATION_HOST` can replace `--host`; `--ssh-port` passes `ssh -p`,
`--local-port` moves the dashboard tunnel, and `--ref` overrides the
staging branch ref. `deploy` builds staging (same as the dashboard's
Deploy button, with the staging branch as the default ref) and `--wait`
polls until the deployment is live or failed. Commands exit `0` on
success, `1` when the agent or SSH fails, and `2` on bad arguments.

## Run the agent and dashboard

For the single artifact (agent and dashboard in one program file):

```sh
bun install
bun run build   # -> dist/bunstation.aot
bun run start   # bun --aot-program-file dist/bunstation.aot
```

For UI iteration, `bun run agent` sets `BUNSTATION_UI_DEV=1`, which turns
on Bun's fullstack dev server for the dashboard: edits under
`apps/ui/src/` re-bundle on the next page load, React components hot
update with HMR (React Fast Refresh), and browser console logs echo to
the terminal. There is no separate UI build or watch step, and the
compiled artifact serves the same HTML route from its embedded manifest
in production mode.

Open `http://127.0.0.1:7777/` on your machine, or through
`ssh -N -L 7777:127.0.0.1:7777 root@<vps>` on a VPS. The agent prints
where the dashboard comes from, where the DB lives, and whether the
GitHub webhook is configured. `bun run build` measured 6.1 MB and about
340 ms for the compile step with React, the dashboard, its fonts and the
oRPC contract and handlers included.

| Variable                            | Default                                                     | Meaning                                                                                                                         |
| ----------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `BUNSTATION_DATA_DIR`               | `./.data`                                                   | data directory; DB is `<dir>/bunstation.db`                                                                                     |
| `BUNSTATION_HOST`                   | `127.0.0.1`                                                 | bind address; keep loopback                                                                                                     |
| `BUNSTATION_PORT`                   | `7777`                                                      | management API + dashboard port                                                                                                 |
| `BUNSTATION_DEPLOY_PORT`            | `7778`                                                      | deploy API + GitHub webhook port                                                                                                |
| `BUNSTATION_SUPERVISOR`             | `auto`                                                      | `auto` uses systemd on Linux with systemd, else child processes; `local` or `systemd` forces one                                |
| `BUNSTATION_UI_DEV`                 | unset                                                       | **development only:** enable Bun's fullstack dev server for the dashboard (HMR, per-request bundling); `bun run agent` sets `1` |
| `BUNSTATION_BUN`                    | `process.execPath`                                          | Bun binary used to install/compile/run apps (resolved with `Bun.which` when not a path)                                         |
| `BUNSTATION_SOURCE_DIR`             | unset                                                       | **development only:** copy this directory as every app's source instead of fetching GitHub                                      |
| `BUNSTATION_GITHUB_TOKEN`           | unset                                                       | bearer token sent to `codeload.github.com` for private repos                                                                    |
| `BUNSTATION_WEBHOOK_SECRET`         | unset                                                       | webhook secret for manual webhooks; when unset and GitHub is not connected `POST /github` returns 503                           |
| `BUNSTATION_CLOUDFLARED`            | `cloudflared`                                               | cloudflared path; resolved with `Bun.which`, or `/usr/local/bin/cloudflared` in systemd mode                                    |
| `BUNSTATION_HEALTH_TIMEOUT_MS`      | `15000`                                                     | how long to wait for `healthPath` after starting a release                                                                      |
| `BUNSTATION_COMMAND_TIMEOUT_MS`     | `300000`                                                    | timeout for `bun install` and `bun compile`                                                                                     |
| `BUNSTATION_SNAPSHOT_RETENTION`     | `5`                                                         | SQLite data snapshots kept per app; older ones are pruned                                                                       |
| `BUNSTATION_SNAPSHOT_CRON`          | `0 3 * * *`                                                 | `Bun.cron` schedule (minute hour day month weekday) for snapshots of every app; `off` disables it                               |
| `BUNSTATION_CLEANUP_CRON`           | `30 3 * * *`                                                | `Bun.cron` schedule for pruning old snapshots and orphaned snapshot dirs; `off` disables it                                     |
| `BUNSTATION_RELEASE_RETENTION`      | `5`                                                         | releases kept per app; older ones are pruned unless live or in flight                                                           |
| `BUNSTATION_BUN_VERSIONS_DIR`       | `/opt/bun/versions` (`systemd`) or `<dataDir>/bun/versions` | where installed Bun runtimes live; each version is `<dir>/<version>/bun                                                         |
| `BUNSTATION_BUILDER_USER`           | `builder` (`systemd` only)                                  | run builds as this user in a capped transient systemd scope; `off` builds as the agent user                                     |
| `BUNSTATION_BUILDER_HOME`           | `<dataDir>/builder`                                         | builder user's HOME, TMPDIR and Bun cache directory                                                                             |
| `BUNSTATION_AGENT_BACKUP_CRON`      | `0 4 * * *`                                                 | `Bun.cron` schedule for agent DB + env-file backups; `off` disables it                                                          |
| `BUNSTATION_AGENT_BACKUP_RETENTION` | `5`                                                         | agent backups kept in `<dataDir>/backups`; older ones are pruned                                                                |
| `BUNSTATION_S3_BUCKET`              | unset                                                       | S3-compatible bucket for snapshot uploads; upload needs bucket + access key + secret                                            |
| `BUNSTATION_S3_ACCESS_KEY_ID`       | unset                                                       | S3 access key id                                                                                                                |
| `BUNSTATION_S3_SECRET_ACCESS_KEY`   | unset                                                       | S3 secret access key                                                                                                            |
| `BUNSTATION_S3_ENDPOINT`            | unset                                                       | S3-compatible endpoint (Cloudflare R2, MinIO, AWS); leave unset for AWS default                                                 |
| `BUNSTATION_S3_REGION`              | `auto`                                                      | S3 region                                                                                                                       |
| `BUNSTATION_S3_PREFIX`              | `bunstation`                                                | key prefix for uploaded snapshots                                                                                               |

Do not bind the management port to a public interface; the SSH tunnel is
its authentication. On a Linux VPS with systemd the agent generates and
manages app units automatically; set `BUNSTATION_SUPERVISOR=local` to
force the child-process supervisor for debugging. Installer-only env:
`BUNSTATION_RELEASE`, `BUNSTATION_BUN_VERSION` (default `1.5.0`),
`BUNSTATION_REPO`.

## Push to staging, promote to production

For GitHub:

1. Connect GitHub in the dashboard (**GitHub** in the top bar) and add
   your app: its push webhook is created for you at
   `https://hooks.<zone>/github` (the Cloudflare tunnel routes
   `hooks.<zone>` to the deploy API port, `7778`). Or add the webhook to
   the repository by hand: same payload URL, content type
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

For UI work while iterating, use
`BUNSTATION_SOURCE_DIR=./examples/hello bun run agent`: the dashboard
runs through Bun's dev server and hot reloads as you edit, without
restarting the agent.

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
open **Cloudflare** in the top bar and connect the zone:

1. In Cloudflare, create an API token with **Account → Cloudflare
   Tunnel: Edit**, **Zone → DNS: Edit** and **Zone → Zone: Read**. The
   zone's nameservers must already point at Cloudflare.
2. Paste the token and the zone name in the dashboard. The agent verifies
   the token, finds the zone, creates (or reuses) the
   `bunstation-<zone>` tunnel, encrypts both the API token and the tunnel
   token with `<BUNSTATION_DATA_DIR>/secrets.key` (0600, AES-256-GCM),
   starts cloudflared (as a child process on a dev machine, or as
   `bunstation-cloudflared.service` with the token in
   `/etc/bunstation/cloudflared.env` (0600) on a systemd VPS), pushes
   ingress rules to the tunnel and creates the DNS records.
3. Each app environment gets one hostname, one level under the zone:
   `<app>.<zone>` for production and `<app>-staging.<zone>` for staging.
   Both are proxied CNAMEs to `<tunnel-id>.cfargotunnel.com`; ingress
   points them at `http://127.0.0.1:<port>` with a catch-all
   `http_status:404`. The one-level shape stays under Cloudflare's
   Universal SSL certificate (`*.<zone>`), so no custom certificate is
   needed. Custom domains can be deeper or in another zone of the same
   Cloudflare account; they may need a certificate that covers them.
4. The same tunnel routes `hooks.<zone>` to the deploy API port
   (`7778`): the GitHub webhook URL is
   `https://hooks.<zone>/github` and the deploy API is
   `https://hooks.<zone>/api/v1/deploy`. Both are shown on the
   Cloudflare view with copy buttons; connect GitHub in the dashboard to
   create a webhook for each app automatically. `hooks` is reserved as an
   app name.
5. Adding or deleting an app resyncs the tunnel ingress and DNS
   automatically. **Sync DNS and tunnel** re-applies everything and
   starts `cloudflared` again if it stopped.
6. **Disconnect** stops cloudflared (and on systemd stops, disables and
   removes `bunstation-cloudflared.service` with its token file) and
   forgets the stored tokens. The tunnel and DNS records stay in
   Cloudflare; delete them there if you no longer want them.

**Custom domains** (API mode only): in an app's Settings, add a
hostname and the environment it routes to. Bunstation finds the matching
zone in the same Cloudflare account (the longest suffix wins, so
`api.other.org` can use a separate `other.org` zone), creates a proxied
CNAME to the tunnel there, and adds the hostname to the tunnel ingress.
Removing a custom domain deletes its CNAME and ingress rule; deleting
the app removes its custom domains too. Token mode has no API access, so
custom domains need an API token connection.

Existing records for a hostname that do not match the expected proxied
CNAME fail the sync with a message naming the hostname; rename the app or
remove that record first. Hostnames are not reachable until `cloudflared`
is running; the connector status on the Cloudflare view shows whether it
is. The management dashboard stays on the SSH tunnel and is not routed
through Cloudflare.

On a systemd VPS the tunnel is `bunstation-cloudflared.service`, enabled
at boot and owned by systemd; the agent leaves it (and app units) running
when it restarts. In **token mode** (paste a tunnel token from Zero Trust
→ Networks → Tunnels → Configure → Token, or send `mode: "token"` with
`tunnelToken`), Bunstation only stores the token encrypted, runs
cloudflared, and reports `mode: "token"` with no managed hostnames; add
public hostname rules in Cloudflare pointing at each app environment's
`127.0.0.1:<port>`. Wildcard hostnames come later.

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
  persistent data directory), `GIT_SHA`, `RELEASE_ID`, `HOME`, `PATH`
  and the app's stored env vars. The first ten are reserved and set by
  Bunstation; the dashboard edits the stored vars per environment.
- Compiled program files do not autoload `.env`; use the environment.
- The compiled artifact, manifest and data live under
  `<BUNSTATION_DATA_DIR>/apps/<app>/releases/<releaseId>/` and
  `<BUNSTATION_DATA_DIR>/apps/<app>/data/` (`/var/lib/bunstation` on a
  VPS). Each environment also has a root-owned
  `<BUNSTATION_DATA_DIR>/apps/<app>/env/<env>.env` (0600 on systemd) with
  the runtime env. Build workspaces are removed when the deploy finishes,
  whether it succeeds or fails. Promoting does not create a new release
  or touch the build workspace.
- Every `*.db` file under `DATA_DIR` is treated as SQLite: Bunstation
  snapshots them with `VACUUM INTO` (consistent while the app writes,
  WAL included) and stores each snapshot under
  `<BUNSTATION_DATA_DIR>/apps/<app>/snapshots/<snapshotId>/` with a
  `manifest.json`. Snapshots are taken before a production release
  switch, from Settings, and before a restore; restoring replaces those
  `*.db` files in `DATA_DIR` (removing databases created since) and
  leaves other files alone. Deleting an app leaves releases, snapshots
  and data on disk.
- After a deploy finishes, releases older than the last
  `BUNSTATION_RELEASE_RETENTION` (default 5) are pruned: their rows leave
  the control DB and their release directories leave disk. Releases an
  environment still points at or an in-flight deploy names are kept, so
  production and staging always keep their current release; older
  deployments keep their record with no release.

## API

Management API (`127.0.0.1:7777`, no auth; SSH tunnel is the auth). It
also serves the dashboard through the HTML import route for non-`/api/`
requests (SPA fallback to `index.html`). Both API tables below are the
oRPC contract in `packages/api` served through `OpenAPIHandler`; REST
paths, statuses and `{ "error": { "code", "message" } }` bodies are
unchanged from the hand-written router.

| Method   | Path                                                | Purpose                                                                                                                     |
| -------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/health`                                    | health                                                                                                                      |
| `GET`    | `/api/v1/meta`                                      | agent version, Bun version, data dir, ports                                                                                 |
| `GET`    | `/api/v1/apps`                                      | list apps with environments and ports                                                                                       |
| `POST`   | `/api/v1/apps`                                      | create app (`name`, `repoUrl`; optional `rootDirectory`, `entry`, `healthPath`, `stagingBranch`)                            |
| `GET`    | `/api/v1/apps/:appId`                               | get app with environments and ports                                                                                         |
| `DELETE` | `/api/v1/apps/:appId`                               | delete app and cascade DB rows                                                                                              |
| `GET`    | `/api/v1/apps/:appId/versions`                      | releases with staging/production live and current flags                                                                     |
| `POST`   | `/api/v1/apps/:appId/promote`                       | promote the staging release to production (`releaseId` optional); an older prod-live release is a rollback                  |
| `POST`   | `/api/v1/apps/:appId/deploy-tokens`                 | create a staging deploy token (`label`, `refPrefix` optional)                                                               |
| `GET`    | `/api/v1/apps/:appId/deploy-tokens`                 | list tokens (no secrets)                                                                                                    |
| `GET`    | `/api/v1/apps/:appId/env`                           | env vars for staging and production (values decrypted over loopback)                                                        |
| `PUT`    | `/api/v1/apps/:appId/environments/:env/env`         | replace env vars for one environment (`vars`: `[{ key, value }]`); restarts a live release, rolls back env on failed health |
| `GET`    | `/api/v1/apps/:appId/snapshots`                     | SQLite data snapshots, newest first (paths and sizes, no file contents)                                                     |
| `POST`   | `/api/v1/apps/:appId/snapshots`                     | take a manual snapshot of every `*.db` in `DATA_DIR`                                                                        |
| `POST`   | `/api/v1/apps/:appId/snapshots/:snapshotId/restore` | stop running environments, replace SQLite files with the snapshot and start them again                                      |
| `POST`   | `/api/v1/apps/:appId/snapshots/:snapshotId/drill`   | SQLite `integrity_check` and table count for every file in a snapshot                                                       |
| `POST`   | `/api/v1/apps/:appId/snapshots/:snapshotId/upload`  | upload a snapshot's manifest and SQLite files to S3-compatible storage (202)                                                |
| `DELETE` | `/api/v1/deploy-tokens/:tokenId`                    | revoke token                                                                                                                |
| `GET`    | `/api/v1/apps/:appId/deployments`                   | list deployments (`?environment=` optional)                                                                                 |
| `POST`   | `/api/v1/apps/:appId/environments/:env/deployments` | manual deploy from a commit (`ref`, `sha`)                                                                                  |
| `GET`    | `/api/v1/deployments`                               | recent deployments across all apps                                                                                          |
| `GET`    | `/api/v1/deployments/:id`                           | get deployment                                                                                                              |
| `GET`    | `/api/v1/deployments/:id/logs`                      | last 2000 deploy log lines                                                                                                  |
| `GET`    | `/api/v1/deployments/:id/logs/stream`               | live deploy logs over SSE (`text/event-stream`); catch-up then follow until terminal, resume with `Last-Event-ID`           |
| `GET`    | `/api/v1/cloudflare`                                | Cloudflare connection status, hostnames, connector state, last sync                                                         |
| `POST`   | `/api/v1/cloudflare/connect`                        | connect with `apiToken` + `zoneName`, or `mode: "token"` + `tunnelToken`: store encrypted, start cloudflared, sync          |
| `POST`   | `/api/v1/cloudflare/sync`                           | re-apply tunnel ingress and DNS records                                                                                     |
| `GET`    | `/api/v1/apps/:appId/domains`                       | custom domains for the app                                                                                                  |
| `POST`   | `/api/v1/apps/:appId/domains`                       | add a custom domain (`environment`, `hostname`) in its Cloudflare zone; API mode only                                       |
| `DELETE` | `/api/v1/domains/:domainId`                         | remove a custom domain and its DNS record                                                                                   |
| `GET`    | `/api/v1/runtimes`                                  | installed Bun runtimes, build runtime and release counts                                                                    |
| `POST`   | `/api/v1/runtimes`                                  | install a Bun version (`version`) with checksum and make it the build runtime                                               |
| `POST`   | `/api/v1/runtimes/:version/rebuild`                 | queue staging rebuilds on the build runtime for apps behind it                                                              |
| `DELETE` | `/api/v1/runtimes/:version`                         | remove an unused Bun runtime                                                                                                |
| `GET`    | `/api/v1/notifications`                             | failed deploy notification webhook status                                                                                   |
| `PUT`    | `/api/v1/notifications`                             | set or clear the notification webhook (`webhookUrl`)                                                                        |
| `POST`   | `/api/v1/notifications/test`                        | send a test payload to the configured webhook                                                                               |
| `GET`    | `/api/v1/agent-backups`                             | list backups of the agent DB and app env files                                                                              |
| `POST`   | `/api/v1/agent-backups`                             | back up the agent DB (`VACUUM INTO`) and every `env/*.env` file                                                             |
| `DELETE` | `/api/v1/agent-backups/:backupId`                   | delete an agent backup                                                                                                      |
| `DELETE` | `/api/v1/cloudflare`                                | stop cloudflared and forget the connection (leaves the tunnel and DNS in Cloudflare)                                        |
| `GET`    | `/api/v1/github`                                    | GitHub connection status and managed app webhooks                                                                           |
| `POST`   | `/api/v1/github/connect`                            | connect a GitHub token (`token`): verify, store encrypted, sync app webhooks                                                |
| `POST`   | `/api/v1/github/sync`                               | re-apply push webhooks for every app                                                                                        |
| `DELETE` | `/api/v1/github`                                    | remove the webhooks Bunstation created and forget the token                                                                 |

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
bun test    # 122 tests across 24 files, including real compile/run/promote/rollback/env-change, SQLite snapshots and restore, release pruning, typed oRPC management and deploy clients, SSE deploy log streaming, GitHub webhook sync with a fake API, Cloudflare API and token modes with a fake API, custom domains in a second zone with a fake API, blue-green production flips through the front door, scheduled snapshots and cleanup on a fake scheduler, Bun runtime installs/rebuilds and removal checks with fake downloads, failed deploy notifications with a fake webhook, the systemd builder wrapper, agent backups with env files, snapshot drills and uploads with a fake storage client, the local CLI over a fake SSH, and systemd unit generation with a fake runner
bun run build          # dist/bunstation.aot, agent + dashboard in one program file
bun run spike          # M0 AOT spike; writes spikes/aot/.work/report.json
bash -n scripts/install.sh   # installer syntax check
```

GitHub Actions runs the same checks in `.github/workflows/ci.yml`.
Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds the
agent on Linux x64 and arm64 and attaches `bunstation-linux-*.aot` and
`SHA256SUMS` to the GitHub Release. Pushing to `main` deploys the landing
page and installer script from `site/` and `scripts/install.sh` to
`https://rifaldhiaw.github.io/bunstation/` with
`.github/workflows/pages.yml`. Use Release assets for the quick install,
not Actions artifacts: Release assets on a public repository are
public and permanent, while Actions artifacts expire and need an
authenticated API download.

The package scripts do not use the names `check`, `lint`, `fmt` or
`compile`, so Bun's built-in commands are not shadowed. The intentional
type-error fixtures live in `spikes/aot/type-error/` and
`apps/agent/test/fixtures/type-error/` and are excluded from root
`bun check`; the spike and pipeline tests compile them to verify that the
build fails.

## Layout

```
.github/workflows/     CI checks/tests, release builds (v* tags), Pages
apps/agent/src/       agent: Bun.serve servers, bun:sqlite, app service,
                      deploy tokens, deploy queue, release service, logs,
                      env vars service, SQLite data snapshots, real
                      pipeline, in-agent front door for blue-green
                      production, Bun.cron snapshot/cleanup schedules,
                      Bun runtime installs and rebuilds, failed deploy
                      notifications, agent DB/env backups, systemd
                      builder user sandbox, local and systemd supervisors,
                      GitHub/directory source, GitHub webhook, static
                      dashboard serving, oRPC OpenAPI handlers for the
                      management and deploy APIs, GitHub webhook service,
                      Cloudflare tunnel service, local and systemd
                      cloudflared, secrets encryption
apps/agent/test/      bun:test tests for services, queue, HTTP API, logs,
                      source fetchers, webhook, static UI, versions,
                      promote/rollback and release pruning, blue-green
                      flips and the front door, scheduled snapshots,
                      runtime installs, notifications, agent backups,
                      snapshot drill/upload, builder wrapper, real
                      compile/run/promote/env apply, snapshots and
                      restore, secrets, cloudflared, Cloudflare sync,
                      GitHub webhook sync (fake GitHub API), systemd
apps/ui/src/          React 19 dashboard, custom CSS, self-hosted fonts,
                      Cloudflare connection view, GitHub connection view,
                      env vars editor, custom domains section,
                      snapshots section with restore
apps/ui/DESIGN.md     dashboard design direction and tokens
bin/bunstation        local CLI: SSH dashboard tunnel, status, apps,
                      deploy and logs over SSH
scripts/bunstation-cli.ts  CLI implementation and argument helpers
scripts/install.sh    VPS installer: Bun 1.5.0, cloudflared, agent AOT,
                      systemd agent unit, env file
site/                 GitHub Pages landing page (self-hosted fonts)
examples/hello/       tiny Bun.serve app for the local pipeline demo
packages/api/         oRPC v2 contract for the management and deploy APIs
packages/shared/      shared API types
spikes/aot/           M0 AOT fixtures and runner
docs/design.md        architecture and roadmap
docs/tasks.md         what is built and what is left
docs/decisions.md     decisions closed for v1
docs/m0.md            M0 measurements and findings
docs/tasks.md         what is built and what is left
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
