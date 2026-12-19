# Bunstation: push-to-deploy for a Bun-only VPS

Design notes for a Coolify/Dokploy-style wrapper built around Bun 1.5:
`main` → staging, promote → prod, many apps per VPS, one shared Bun runtime,
Bun SQLite only. MVP is Bun-only: no Docker, no managed addons.

## Verdict

Yes, this is doable, and Bun 1.5 makes it materially different from a
"containers without Docker" clone. The key primitive is
`bun compile --no-compile-runtime`, which turns a Bun app into a ~0.6 MB
program file that runs on a single shared `bun` binary on the VPS:

```sh
# on the VPS, using the pinned /opt/bun/versions/<ver>/bun
bun compile --no-compile-runtime ./server.ts --outfile app.aot
# at runtime, on the same Bun version and platform
/opt/bun/versions/<ver>/bun --aot-program-file app.aot
```

`--aot-program-file` must be the first argument; everything after it is
passed to the app. The program file is not portable across Bun versions or
platforms ("another version or platform refuses the file"), so the design
below pins the runtime and builds on the VPS.

Published Bun 1.5 numbers that matter here:

- Compiled Express server: 3.5x faster startup, 39% less memory, 2.7x as
  many requests in the first second; steady-state throughput is ~11% slower
  than warmed-up JIT (Fastify ~20% slower). Hono is roughly even.
- Ten different compiled servers sharing one runtime: 65 MiB total vs
  228 MiB as separate executables.
- `bun compile --trim` hello world: 19.4 MB vs 160.5 MB for
  `bun build --compile`. With a shared runtime you do not need `--trim`.
- Idle servers use 71–91% less CPU (Hono/Elysia ~25 ms vs ~280 ms over two
  idle minutes with a 10 s health check).
- `Bun.serve()` defaults to production in 1.5; dev only with `--hot`.
- Built in and used by the wrapper: `bun:sqlite` (control DB + app DBs),
  `Bun.cron` (scheduled snapshots/pruning), `Bun.Archive` (zip/tar
  releases), `Bun.password` (the low-entropy bootstrap token hash),
  `Bun.CSRF`,
  `Bun.spawn`/`Bun.$` (`systemctl`, `cloudflared`), `Bun.TOML`/`YAML`
  (`deploy.toml`, later), `Bun.Glob`, `Bun.diff`. `Bun.S3Client` is used
  for optional snapshot uploads to S3-compatible storage.

So the MVP product is three moving parts: a small Bun agent, systemd, and
`cloudflared`. One runtime, one control DB, one tunnel. No Docker, no
managed addons, no extra databases, no reverse proxy.

## MVP scope

In scope:

- Bun-only apps (`bun compile --no-compile-runtime` + shared runtime).
- Storage: SQLite via `bun:sqlite`. `DATA_DIR` for app data, snapshots
  with `VACUUM INTO`.
- Triggers: GitHub push webhook for staging, an authenticated deploy API
  for staging CI, and dashboard promotion for production (no rebuild).
- Cloudflare Tunnel in token and API modes; one hostname per app
  environment, staging on `staging.<domain>`.
- One system user per app, systemd units, health checks, deploy logs,
  rollback, promote, env vars.

Out of MVP (later, once the core is boring):

- Managed Postgres/Redis or any addon catalog.
- Direct domains with automatic HTTPS; MVP is tunnel-only.
- Staging belongs to v1 as restart-based; blue-green is built for
  production (see "Zero-downtime").
- Offsite backups, PR preview environments, teams, non-Bun builds,
  container runtimes anywhere.

## The model

Three nouns, like Coolify/Dokploy:

- **App**: a name, a GitHub repo, a root directory, a build contract.
- **Release**: an immutable compiled artifact built from one commit:
  `app.aot` + assets + `manifest.json` (git SHA, ref, Bun version, build
  time, sizes, entry). Build once, run the same release in many places.
- **Environment**: staging or production. Points at a release, has its own
  env file, stored env vars, data dir, port, domains and systemd unit.

```
git push main ─────▶ webhook ────▶ build ──▶ Release R123 ──▶ staging points to R123
promote (dashboard) ─────────────────────▶ R123 ──▶ production points to R123
own GitHub Action ─▶ deploy API ─▶ build ──▶ Release R125 ──▶ staging or chosen environment
dashboard Deploy ────────────────▶ build ──▶ Release R126 ──▶ staging
```

Production only moves by promoting a release that was live on staging, or
by rolling back to a release that was live in production. Promoting and
rolling back re-point production at that release without rebuilding; the
release's artifact is already compiled and health-checked. Rollback can
re-point an environment at an older release.

```
app: "api"
  releases/
    R124 (sha 9f3c…, bun 1.5.0)   ← production, staging
    R123 (sha 71aa…, bun 1.5.0)
    R122 (sha 0c12…, bun 1.5.0)
```

## What lives on the VPS

```
/opt/bun/versions/1.5.0/bun                  pinned Bun runtime, shared by all apps
/opt/bun/versions/1.5.1/bun                  only while an upgrade is rolling out
/opt/bunstation/bunstation.aot               agent + embedded dashboard (AOT program file)
/etc/bunstation/agent.env                    0600, agent env and secrets
/etc/bunstation/cloudflared.env              0600, tunnel token while connected
/etc/systemd/system/bunstation.service       agent unit
/var/lib/bunstation/bunstation.db            control DB (bun:sqlite, WAL)
/var/lib/bunstation/secrets.key               0600, encrypts stored secrets
/var/lib/bunstation/apps/<app>/releases/<id>/ app.aot, assets, manifest.json
/var/lib/bunstation/apps/<app>/snapshots/<id>/ SQLite snapshots (VACUUM INTO) + manifest
/var/lib/bunstation/apps/<app>/env/staging.env       0600, systemd reads it as root
/var/lib/bunstation/apps/<app>/env/production.env
/var/lib/bunstation/apps/<app>/data/         persistent data, owned by app-<name>
/var/lib/bunstation/apps/<app>/logs/
```

Services:

| Unit                                  | Runs as      | Job                                              |
| ------------------------------------- | ------------ | ------------------------------------------------ |
| `bunstation.service`                  | root         | dashboard + API + webhook + deploy API + queue   |
| `bunstation-cloudflared.service`      | root         | named tunnel, ingress → app loopback ports       |
| `bunstation-app-<name>-<env>.service` | `app-<name>` | one app environment, `Restart=always`, sandboxed |

One system user per app (`useradd --system --user-group --no-create-home
app-<name>`), created by the agent on the first deploy; root only for the
agent in the prototype (a separate builder user is not built yet). Ports
are allocated from 20000–29999 and bound to 127.0.0.1; the firewall lets
in only 22. Everything else is reached outbound through the tunnel, so
apps that forget to set `hostname: "127.0.0.1"` and bind 0.0.0.0 still
are not publicly exposed. The app units and tunnel unit are enabled at
boot and keep running when the agent restarts; deleting an app stops and
disables its units and removes their unit and env files (releases and
data stay on disk), while `Disconnect` stops, disables and removes the
tunnel unit and its token file.

### Generated systemd unit (restart-based deploy)

```ini
[Unit]
Description=Bunstation api (production)
After=network.target

[Service]
User=app-api
Group=app-api
WorkingDirectory=/var/lib/bunstation/apps/api/data
EnvironmentFile=/var/lib/bunstation/apps/api/env/production.env
ExecStart=/opt/bun/versions/1.5.0/bun --aot-program-file /var/lib/bunstation/apps/api/releases/R124/app.aot
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ReadWritePaths=/var/lib/bunstation/apps/api/data
MemoryMax=256M
CPUQuota=50%
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
```

The env file holds the runtime env and the app's stored env vars (0600,
root-owned): `PORT`, `HOST`, `DATA_DIR`, `APP_NAME`, `APP_ENV`,
`GIT_SHA`, `RELEASE_ID`, `NODE_ENV=production`, `HOME`, `PATH` and the
custom vars. The agent regenerates the unit on deploy (the Bun version
and release path are per release), creates and owns the app user and data
directory, runs `systemctl daemon-reload`, then `systemctl enable` and
`systemctl restart`. Saving env vars for a live environment rewrites the
env file and restarts the unit; a failed health check restores the
previous env and restarts with it. systemd owns restarts, boot ordering,
logs (journald), env and cgroup limits — the parts a homegrown supervisor
would have to reimplement.

## Deploy pipeline

1. **Trigger.** Three front doors, one queue:
   - **GitHub webhook (default).** Push events arrive at
     `https://hooks.<domain>/github` (through the same `cloudflared`
     tunnel), verified with HMAC-SHA-256 (`X-Hub-Signature-256`). The
     dashboard's GitHub connection creates the webhook for each app
     through the GitHub API (and removes it on delete); adding it by hand
     with `BUNSTATION_WEBHOOK_SECRET` still works. Pushes to
     `refs/heads/main` (or the app's `stagingBranch`) deploy to staging.
     Other branches and tags are ignored.
   - **Deploy API (bring your own CI).** The user's own GitHub Action —
     or any CI — calls `POST https://hooks.<domain>/api/v1/deploy` with a
     scoped bearer token and `{ "app", "ref", "sha" }`; tokens deploy to
     staging only. See "Bring your own GitHub Actions" below.
   - **Dashboard.** The staging Deploy button builds and enqueues a
     staging deploy through the loopback API. The production strip and
     the Versions list promote the staging live release (or roll back to
     an older production-live release) with a new queue entry that
     already names the release.
2. **Queue.** One deploy per app-environment at a time; a newer push
   supersedes a pending one. Build concurrency is capped (default 1–2 on a
   small VPS) and builds run under a transient systemd scope with
   `MemoryMax=`/`CPUQuota=` so `bun install` + compile cannot starve the
   running apps.
3. **Fetch.** Download the commit zip from
   `codeload.github.com/<owner>/<repo>/zip/<sha>` (a bearer token is
   needed for private repos) and extract with `Bun.Archive`; no `git`
   needed on the VPS. The extracted source goes in a per-deploy temp
   dir; monorepos use the app's `rootDirectory`.
4. **Install + build.** Run with the pinned Bun binary (as the `builder`
   user in a capped transient systemd scope on a VPS; the agent user on
   local dev):
   - `bun install --frozen-lockfile` (global Bun cache, `bun pm cache` is
     shared across apps); skipped when there is no `package.json`.
   - The build command. Zero-config default for a plain Bun server:
     `bun compile --no-compile-runtime <entry> --outfile app.aot`.
     The entry comes from the app's `entry`, else from `package.json`
     `bin`/`module`/`main`, else common entry files. The health path is
     the app's `healthPath` (default `/`). Custom flags/commands in
     `deploy.toml` (such as `--asset` embeds, `--tsconfig-raw` or
     `--define`) come later; the wrapper never invents flags beyond the
     default.
   - Type errors stop `bun compile` (exit 1, no artifact written). That is
     the deploy gate for free; surface the type error in the deploy log.
   - A build that writes no `app.aot` fails the deploy; the previous
     environment is untouched.
   - **Builder user (built).** On a systemd VPS, `bun install` and
     `bun compile` run as a separate `builder` user in a transient
     systemd scope: `systemd-run --scope --quiet -p MemoryMax=512M -p
CPUQuota=50% -- setpriv --reuid=<uid> --regid=<gid> --init-groups
--no-new-privs -- <command>` (`builder.ts`). The agent creates the
     user on first use, chowns the workspace and release dir to it, and
     gives the commands a builder HOME/TMPDIR/Bun cache
     (`<dataDir>/builder` by default); after compile it chowns the
     release dir back to root so the app cannot write it. Local dev
     machines build as the agent user; `BUNSTATION_BUILDER_USER=off`
     disables it.
5. **Release.** Move `app.aot`, assets and `manifest.json` into
   `/var/lib/bunstation/apps/<app>/releases/<id>/`; record it in the
   control DB. The release directory is root-owned and read-only to the
   app.
   - **Promotion and rollback (no build).** When a deploy already names a
     release (`releaseId`), skip fetch, install, build and release steps.
     Activate that existing artifact on the target environment with its
     port, env and data dir. Production only accepts a release that has
     been live on staging, or one that was live in production (rollback).
     A failed activation restores the previous release.
6. **Activate.** Two modes, chosen per environment:
   - **Restart-based (default, v1).** Write the unit for the new release,
     `systemctl restart` it, then wait for the health check (HTTP 200 on
     the configured path, or TCP connect) with a timeout. There is a
     brief gap (~100–500 ms) while the old process exits and the new one
     binds. On failure or timeout, write the unit back to the previous
     release, restart, and report the failed deploy.
   - **Blue-green (built for production).** Production has two units and
     two ports (`-blue` = environment port + 10000, `-green` = +20000)
     and stays restart-based only in staging. The environment's `port`
     is a stable in-agent front door (`frontdoor.ts`, a loopback
     `Bun.serve` proxy); a deploy, promote, rollback or env change
     starts the idle colour on the new release and env, waits for
     health, flips the front door to the new port, records the active
     colour and per-colour release in `environments`, then stops the old
     colour. On failure, stop the new colour and keep the old one
     serving. Production units are `-production-blue` / `-production-green`
     with matching env files; the agent calls `restoreFrontDoors()` on
     startup so the front door resumes for running releases.
7. **Finish.** Keep the last N releases per app (default 5,
   `BUNSTATION_RELEASE_RETENTION`; built: old release rows and
   directories are pruned after a deploy finishes, never one an
   environment points at or an in-flight deploy names), run post-deploy
   commands (migrations), write the deploy record and log path, notify
   the dashboard over SSE (deploy logs stream over SSE; deploy status
   still polls).

Build and run must use the same Bun version, so a release's manifest
records its runtime path and the unit's `ExecStart` points at that exact
`/opt/bun/versions/<ver>/bun`.

## Bring your own GitHub Actions (deploy API)

Yes — this is possible and cheap to support, because the webhook does
almost nothing: it maps a push to `{ app, environment, ref, sha }` and
enqueues a staging deploy. The user's GitHub Action replaces the webhook
as the staging trigger; production is still promoted in the dashboard
(or with the promote endpoint) from the staging live release. The build
still runs on the VPS (AOT cannot cross-compile).

How it works:

1. In the dashboard, create a **staging deploy token** for one app.
   Tokens are shown once, stored hashed (SHA-256; the token is 256-bit
   random), scoped to the deploy action + one app + an allowed ref
   prefix, and revocable. They deploy to staging only and default to
   `refs/heads/<stagingBranch>`; a custom prefix (or `refs/`) can be
   passed instead. Production has no deploy tokens; it is promoted from
   the staging live release.
2. The Action calls the deploy API through the same tunnel hostname used
   for webhooks. No dashboard access, no SSH key, no GitHub write access
   is needed. If the user prefers not to expose the API, the same call
   can be made over SSH with a restricted deploy key instead.
3. The API returns `202 { "deployment": { "id": ... } }` immediately and
   the Action polls `GET /api/v1/deployments/<id>` until it is `live` or
   `failed`, exiting non-zero on failure. The deployment payload includes
   the failure reason.
4. Put the token in a GitHub Environment secret; production promotion
   is a dashboard action (or `POST /api/v1/apps/:id/promote`), so its
   approval gate lives on the station.

Minimal workflow (private repos work as long as the wrapper already has
a GitHub token to fetch the source):

```yaml
name: deploy
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy to staging via Bunstation
        env:
          BUN_DEPLOY_URL: https://hooks.example.com
          BUN_DEPLOY_TOKEN: ${{ secrets.BUN_DEPLOY_TOKEN }}
        run: |
          id=$(curl -fsS -X POST "$BUN_DEPLOY_URL/api/v1/deploy" \
            -H "Authorization: Bearer $BUN_DEPLOY_TOKEN" \
            -H "Content-Type: application/json" \
            -d "{\"app\":\"api\",\"ref\":\"$GITHUB_REF\",\"sha\":\"$GITHUB_SHA\"}" |
            jq -r .deployment.id)
          while :; do
            status=$(curl -fsS "$BUN_DEPLOY_URL/api/v1/deployments/$id" \
              -H "Authorization: Bearer $BUN_DEPLOY_TOKEN" | jq -r .deployment.status)
            case "$status" in
              live) exit 0 ;;
              failed) echo "deploy $id failed"; exit 1 ;;
            esac
            sleep 2
          done
```

Notes:

- The example sends the full ref (`$GITHUB_REF`) and the commit SHA
  (`$GITHUB_SHA`) to staging. The wrapper records the ref and builds the
  SHA; the GitHub webhook does the same with the push's `ref` and
  `after`. Other CI systems can call the same endpoint with a branch ref,
  tag ref, or commit SHA.
- Production is not triggered by tags, and deploy tokens deploy to
  staging only. Promote the release that is live on staging from the
  dashboard; the Versions list also lets you roll back to an older
  release that was live in production. Automation can call
  `POST /api/v1/apps/<app>/promote` on the management API.
- Deploy tokens cannot read the dashboard or other apps. The webhook HMAC
  secret and deploy tokens are separate credentials.
- The Action is only a trigger in the MVP. A later option is "build in
  Action, upload artifact": the runner builds `app.aot` and uploads it
  with its manifest, and the wrapper only verifies and activates it. That
  requires the runner to use the exact same Bun version and
  platform/libc as the VPS (x64/arm64), so it is not the default.
- Because the deploy API is a plain HTTPS endpoint, GitLab CI, CircleCI,
  or a local script can use the same thing; nothing GitHub-specific is
  in the API.

## Runtime upgrades

Never run `bun upgrade` in place over the shared binary: every existing
program file would refuse to start under the new version. Instead:

1. Download the new Bun into `/opt/bun/versions/<new>/bun` (checksummed,
   platform-matched to the VPS). Built in `runtimes.ts`: `POST /runtimes`
   downloads `bun-<os>-<arch>.zip` and `SHASUMS256.txt`, verifies the
   SHA-256, unpacks with `Bun.Archive`, checks `<bun> --version`, and
   stores it under `<versionsDir>/<version>/bun` (default
   `/opt/bun/versions` on systemd, `<dataDir>/bun/versions` on dev),
   making it the build runtime for new releases.
2. New builds use the new version; each release records its build
   `bunVersion` and runs with that version's binary. To move an app over,
   trigger a rebuild (push, or "Rebuild apps on Bun <version>" in the
   Runtime view: `POST /runtimes/{version}/rebuild` queues a staging
   rebuild for every app whose staging release is behind), serially,
   with health checks and the blue-green production flip. Old releases
   keep running on the old runtime.
3. Delete an old runtime version only when no release in the control DB
   references it, no unit points at it, it is not the build runtime and
   it is not the agent's own runtime (`DELETE /runtimes/{version}`,
   409 `RUNTIME_IN_USE` otherwise).

Multiple versions on disk during a rollout is still "one runtime per
version"; it is what keeps rollbacks and in-flight releases working.

## Notifications

Built: a failed deploy calls `NotificationsService.notifyDeployFailed`
from the queue (after the deployment is recorded failed), which POSTs
JSON `{ event: "deploy.failed", deploymentId, appId, environment, ref,
sha, trigger, error, startedAt, finishedAt, sentAt }` to the webhook URL
stored in `settings` (`PUT /notifications` validates http(s) URLs; empty
or `null` clears it). The Activity view sets the URL and sends a test
payload (`POST /notifications/test`). Delivery errors and non-2xx
responses are logged and never fail a deploy; the request times out
after 5 seconds. Recovery of deployments interrupted by an agent
restart does not notify.

## App contract

What an app can rely on, injected by the wrapper at runtime (never baked
into the build):

- `PORT` (assigned), `HOST=127.0.0.1` — read these in `Bun.serve`.
- `NODE_ENV=production`, `APP_ENV=staging|production`, `APP_NAME`.
- `DATA_DIR=/var/lib/<app>/data` — the only writable path
  (`ReadWritePaths`); put SQLite there with WAL enabled and a
  `busy_timeout`. Do not put a DB inside the release directory.
- `GIT_SHA`, `RELEASE_ID`.
- The app's stored env vars, via the unit's `EnvironmentFile` (0600, read
  by systemd as root) and edited per environment in the dashboard. Values
  are encrypted at rest in the control DB with `secrets.key` and returned
  only through the loopback management API. `PORT`, `HOST`, `DATA_DIR`,
  `APP_NAME`, `APP_ENV`, `GIT_SHA`, `RELEASE_ID`, `NODE_ENV`, `HOME` and
  `PATH` are reserved and set by Bunstation. Compiled executables do not
  read `.env` by default, so config must come from the environment.
  Build-time secrets should not be used; `--env` inlining is a deliberate
  choice per app.

Behaviour changes to document for app authors (Bun's compiled-mode
compatibility list):

- `bun compile` type-checks; type errors fail the deploy.
- `import()` only loads code that was in the build unless
  `--aot-allow-code-from-disk`.
- Files read with `node:fs`/`Bun.file` are not embedded; embed with
  `--asset` or ship them in the release dir and pass absolute paths in
  env. Persistent data/files under `DATA_DIR` are read from disk as usual.
- No JIT: untyped hot code can be slower than `bun run`; typed TS can be
  faster. Compiled binaries also cannot be built for another platform
  (unless `--no-aot`), so the build runs on the VPS.
- Macros are disabled in compiled code (`TS100053`); an app that uses them
  needs `--no-aot` (or a build that accepts the slower JIT path). Loader
  hooks and `require.cache` do not reach compiled modules.
- `process.execPath` is `bun` in shared-runtime mode; self-restarts use
  `fork(process.argv[1])`; Bun flags go in `BUN_OPTIONS`.
- `--trim` is not used with the shared runtime; the full runtime has
  every API.

## Dashboard and first-run DX

The dev's flow:

```sh
# 1. on the fresh VPS, one line (installs pinned Bun 1.5.0, cloudflared,
#    the release agent, and systemd units)
curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<ip> bash

# 2. from the dev's PC, open the dashboard through an SSH tunnel
ssh -N -L 7777:127.0.0.1:7777 root@<ip>
open http://127.0.0.1:7777
```

The installer is built as `scripts/install.sh` and deployed with the
landing page at `https://rifaldhiaw.github.io/bunstation/` on GitHub
Pages; the GitHub Release workflow publishes the
agent AOT files for Linux x64 and arm64 with `SHA256SUMS`. It is
idempotent, keeps an existing `/etc/bunstation/agent.env`, and accepts
`BUNSTATION_RELEASE`, `BUNSTATION_WEBHOOK_SECRET` and
`BUNSTATION_GITHUB_TOKEN` from the environment. The agent binds two
loopback ports: `7777` for the dashboard and management API, and `7778`
for the webhook + deploy API. The SSH tunnel
(`ssh -N -L 7777:127.0.0.1:7777 root@<ip>`) reaches the dashboard, so the
SSH key is the authentication; the only public surface is
`hooks.<zone>` through `cloudflared`, which forwards to `7778` and only
serves `/github` and `/api/v1/deploy*`. No public control plane, no
signup, no TLS certificate needed for the dashboard, and no bootstrap
token yet.

Dashboard pages: system overview (CPU/memory/disk, Bun versions),
apps (add from repo, auto-create webhook via GitHub API), environments
(staging/prod release, domains, health check), live deploy logs (SSE),
env vars, releases (rollback, promote staging → prod), deploy tokens
(for your own GitHub Actions), SQLite backups, Cloudflare Tunnel.

Local CLI (built, `bin/bunstation` + `scripts/bunstation-cli.ts`): a
small Bun command on the dev's PC that opens the SSH tunnel
(`dashboard`/`tunnel`, waits for `/api/v1/health` and opens a browser),
and talks JSON to the agent over SSH (`status`, `apps`, `deploy <app>
--sha --wait` on staging with the app's staging branch as default ref,
and `logs <id>`). Remote commands are shell-quoted; SSH is the only
authentication; the dashboard stays a web UI through the tunnel.

## Domains and Cloudflare Tunnel

One Cloudflare zone and one named tunnel. API mode is the default and the
only mode built so far:

- **API mode (built as the local prototype).** The dev provides a scoped
  Cloudflare API token (Account → Cloudflare Tunnel: Edit; Zone → DNS:
  Edit; Zone: Read) and the zone name. The agent verifies the token,
  finds the zone, creates or reuses the `bunstation-<zone>` tunnel
  (`config_src: "cloudflare"`), stores the API token and tunnel token
  encrypted (AES-256-GCM with `<dataDir>/secrets.key`, 0600), starts
  `cloudflared tunnel --no-autoupdate run --token …` as a child process
  on dev machines or as the systemd unit `bunstation-cloudflared.service`
  (token in `/etc/bunstation/cloudflared.env`, 0600) on a VPS, and
  manages the tunnel through the API: it pushes ingress rules
  (`<app>.<zone>`, `<app>-staging.<zone>` and `hooks.<zone>` →
  `http://127.0.0.1:<port>`, plus a `http_status:404` catch-all) and
  creates a proxied CNAME to `<tunnel-id>.cfargotunnel.com` per
  hostname. Hostnames stay one level under the zone (`<app>.<zone>` for
  production, `<app>-staging.<zone>` for staging) so Cloudflare's
  Universal SSL (`*.<zone>`) covers them. The same tunnel routes
  `hooks.<zone>` to the deploy API port (`7778`), serving the GitHub
  webhook at `/github` and the deploy API at `/api/v1/deploy`; `hooks`
  is reserved as an app name. Adding or removing an app resyncs ingress
  and DNS; sync is idempotent and fails clearly when an existing DNS
  record for a hostname does not match. Disconnect stops (and on systemd
  disables and removes) the tunnel unit, deletes its token file, and
  forgets the stored tokens; the tunnel and DNS records stay in
  Cloudflare. The agent leaves the tunnel and app units running when it
  restarts.
- **Token mode (built).** The dev creates a tunnel in the Cloudflare Zero
  Trust dashboard and pastes its token; the wrapper stores it encrypted
  and runs `cloudflared` with it. Hostname rules then live in Cloudflare,
  not in the wrapper; status reports `mode: "token"` and no managed
  hostnames.

No reverse proxy is needed: `cloudflared` dials each app's loopback port
directly. The tunnel is the only public ingress in the MVP; the VPS
firewall only opens port 22, and the management dashboard stays on the
SSH tunnel. Custom domains point a hostname in any zone of the same
Cloudflare account at an app environment: the agent finds the zone by
longest suffix, creates the proxied CNAME there and adds the hostname to
the tunnel ingress (API mode only). Direct HTTPS and wildcard hostname
routing come later, once the tunnel path is solid.

## Zero-downtime

- **v1 (default): restart-based.** `systemctl restart` swaps to the new
  release in one unit; expect a ~100–500 ms gap while the new process
  binds and warms up. Acceptable for staging and small internal apps;
  Cloudflare may briefly return 502.
- **Built: blue-green for prod.** Production has two units/ports
  (`-blue` = port + 10000, `-green` = port + 20000) and the agent's
  `port` is a stable in-agent front door proxy. Start the idle colour
  on the new release, wait for `/health`, flip the route to the new
  port, stop the old colour; rollback is the reverse flip. Staging
  stays restart-based.

## SQLite, data and backups

- Default storage is SQLite via `bun:sqlite`, at a path under
  `DATA_DIR` chosen by the app. Wrapper enables WAL/`busy_timeout` only in
  its own DB; app DB settings are the app's job (document WAL +
  `busy_timeout`, and `PRAGMA optimize`).
- Before a prod release switch, snapshot every `*.db` in `DATA_DIR` with
  `VACUUM INTO '<backup>'` (consistent while the app is running, WAL
  included) and keep the last few (built: last 5 per app,
  `BUNSTATION_SNAPSHOT_RETENTION`; a failed snapshot fails the switch
  before production is touched). Settings takes snapshots on demand and
  restores one: stop the running environments → save the current files
  as a `pre-restore` snapshot → replace the `*.db` files (removing
  databases created since) → start the app on its current release.
  Uploading snapshots to object storage is a post-MVP option (built:
  `storage.ts` signs and writes through `Bun.S3Client` to
  `BUNSTATION_S3_BUCKET`/endpoint/keys with prefix `bunstation`, keyed
  `apps/<app>/snapshots/<id>/manifest.json` and per file;
  `POST .../snapshots/<id>/upload`, CLI `upload`). A restore drill
  (`POST .../snapshots/<id>/drill`, Settings, CLI `drill`) opens every
  snapshot file read-only, runs `PRAGMA integrity_check`, and reports
  its table count before a real restore.
- `Bun.cron()` inside the agent drives scheduled snapshots and cleanup
  (built): snapshots of every app with reason `scheduled`
  (`BUNSTATION_SNAPSHOT_CRON`, default `0 3 * * *`) and a cleanup job
  (`BUNSTATION_CLEANUP_CRON`, default `30 3 * * *`) that prunes
  snapshots beyond retention and removes orphaned snapshot dirs. Both
  five-field cron expressions can be set to `off`; a failure is logged
  and does not stop the other apps or jobs. Release pruning still runs
  after each deploy.
- Back up the agent's own DB and
  `/var/lib/bunstation/apps/<app>/env/*.env` (encrypted at rest) the same
  way (built: `backups.ts` runs `VACUUM INTO` on the control DB and
  copies every app's env files into `<dataDir>/backups/<id>/` with a
  manifest; last 5 kept via `BUNSTATION_AGENT_BACKUP_RETENTION`,
  scheduled daily at 04:00 with `BUNSTATION_AGENT_BACKUP_CRON`, and
  listed/created/removed through `/api/v1/agent-backups` and the CLI).
- SQLite is the only datastore in the MVP: no Postgres, Redis, or addon
  catalog. Apps that need an external service can point at one via env
  vars; managed addons come later.

## Security model

- The agent runs as root (it writes systemd units and files under
  `/var/lib`). It binds two loopback ports: `7777` for the dashboard and
  management API (reached only through the SSH tunnel) and `7778` for the
  webhook and deploy API (the only paths routed publicly by the tunnel).
  Cloudflare API and tunnel tokens, and the GitHub token and webhook
  secret from the dashboard connection, are encrypted at rest with the
  agent's `secrets.key` (AES-256-GCM, 0600) and never returned by the
  API.
- Builds run as the separate `builder` user in a transient systemd
  scope with `MemoryMax=512M` and `CPUQuota=50%` on a systemd VPS (the
  agent user on dev machines), so they cannot starve running apps and
  release dirs go back to root ownership; each app runs as its own
  unprivileged `app-<name>` user in a systemd unit with
  `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`,
  `PrivateTmp=yes`, `PrivateDevices=yes`, write access only to its
  `DATA_DIR`, and cgroup memory/CPU caps.
- Env files are 0600 root-owned; systemd reads them before dropping
  privileges. App env values are encrypted in the control DB with
  `secrets.key` and returned only through the loopback management API.
  Release dirs are root-owned and read-only to the app.
- Anyone who can push to a connected repo — or holds a deploy token —
  can run code as that app's user on the VPS. That is the intended trust
  model (the dev's own apps, not a multi-tenant PaaS). Deploy tokens are
  scoped to an app, a ref prefix, staging, and the deploy action only;
  they are shown once, stored hashed (SHA-256; 256-bit random tokens),
  and revocable. The webhook HMAC secret and GitHub token are
  stored encrypted (AES-GCM with `/var/lib/bunstation/secrets.key`, 0600);
  only the bootstrap token's hash is stored.
- Firewall defaults to 22 only.

## What to build first

1. **M0 spike (validate the risky primitives).** On a Linux x64 test VPS:
   compile a Bun.serve + bun:sqlite app with
   `bun compile --no-compile-runtime`; run it with
   `bun --aot-program-file` under systemd as an unprivileged user; verify
   env injection (and whether `.env` autoload must be disabled), a type
   error failing the build, a second Bun version refusing the old program
   file, assets via `--asset` vs on-disk files, and RSS/startup numbers.
2. **M1 agent + installer.** Built in the prototype: installer script,
   pinned Bun, control DB, app + environment model,
   build/activate/rollback, generated systemd units for the agent, app
   environments and cloudflared, deploy logs, dashboard/API on loopback,
   SSH tunnel manual flow, manual deploy button.
3. **M2 push-to-deploy.** GitHub webhook (`main` → staging),
   promote/rollback staging-tested releases to production from the
   dashboard, deploy API + tokens for staging CI, queue/supersede,
   private repo download.
4. **M3 tunnel + domains.** Cloudflare Tunnel API mode is built (connect
   with token + zone, per-app hostnames, `hooks.<zone>`, systemd
   `bunstation-cloudflared.service` on a VPS), the per-environment env
   vars editor is built (encrypted at rest, injected, restart with
   rollback on failed health), and SQLite data snapshots are built
   (`VACUUM INTO` before a production release switch, manual snapshots
   and restore from Settings, last 5 kept per app); token mode and
   custom domains are built (custom domains need API mode: a hostname in
   any zone of the same Cloudflare account gets a CNAME in its own zone
   and an ingress rule, removed with the domain or the app); blue-green
   production deploys are built (in-agent front door, two units/ports
   per production environment, flip after health, rollback as a flip);
   scheduled snapshots and cleanup are built (`Bun.cron`,
   `BUNSTATION_SNAPSHOT_CRON` / `BUNSTATION_CLEANUP_CRON`).
5. **M4 polish.** Notifications, runtime upgrade rollout, scheduled
   snapshots/cleanup, agent DB/env-file backups, builder user
   separation, the local CLI, blue-green prod deploys, snapshot restore
   drills and S3-compatible snapshot uploads are built. Release pruning
   is built (last 5 per app, `BUNSTATION_RELEASE_RETENTION`; live and
   in-flight releases kept).

Leave out of v1: container runtimes, managed database addons, direct
domain HTTPS, one-click service catalog, teams/roles, PR preview
environments, autoscaling, non-Bun builds. Those are where a project
like this usually drowns.

## Hard parts / tradeoffs

- Building on the VPS is required for the AOT win (no cross-compile), so
  VPS CPU is shared with builds; cap concurrency and memory, and don't
  deploy and build at the same moment on a tiny box.
- Type errors as a deploy gate are great for typed code and can annoy
  untyped JS projects. The escape hatches are `"noCheck": true` in
  `tsconfig.json`, `// @ts-expect-error` on a line, or an app build
  command that does not use `bun compile`. Decide early whether the
  default stays a hard gate; `bun check --aot` reports the same errors
  without building.
- Builds are not cached between deploys and `bun compile` takes longer
  than running the source. For small servers it is still seconds; run
  `bun install` with the shared cache and cap build concurrency so a
  rebuild storm does not starve running apps.
- Compiled apps are not byte-for-byte `bun run`: no runtime `.env`,
  dynamic imports from disk, file embedding rules, no JIT, some packages
  don't work (native addons / OpenTelemetry auto-instrumentation etc.).
  The contract and docs must be clear; a JIT fallback per app (run the
  source with the shared runtime) keeps the product from saying "no".
- Cloudflare Tunnel is a single point of failure and the only ingress in
  the MVP; direct-domain HTTPS is the escape hatch for apps that need to
  bypass Cloudflare or serve non-HTML content at scale.
- Isolation is process-level (same kernel, one user per app); fine for
  the dev's own apps on one VPS, not for untrusted third-party code.

## References

- Bun 1.5 release notes: https://bun.com/blog/bun-v1.5
- AOT compiler: https://bun.com/docs/compiler/aot
- Smaller executables / `--trim`: https://bun.com/docs/compiler/size
- Compiled-mode compatibility: https://bun.com/docs/compiler/compatibility
- `--explain`: https://bun.com/docs/compiler/explain
