# Bunstation

Push-to-deploy for Bun 1.5 apps on one small VPS: push `main` → staging, promote
staging → production in the dashboard. Many apps per VPS, one shared Bun runtime,
no Docker, SQLite by default.

## Features

- **Deploy pipeline:** GitHub source archive (zipball API with a token, codeload
  for public repos) or local directory → `bun install` → `bun run build` (when
  the package has a build script) → release (build tree with production
  dependencies) → health check → rollback; logs stored and streamed live over
  SSE. Bun server apps run with the shared Bun runtime, no compile step: a
  Nitro build (`.output/server/index.mjs`) is detected and served as-is, and
  native modules, `{ dir }` routes and `import.meta.dir` work as under
  `bun run start`. A Vite or React Router SPA deploys as a static site: set
  its build output folder (`dist`, `build/client`) and Bunstation serves it
  directly from the agent — no extra process, `index.html` fallback for SPA
  routes. Staging is restart-based for Bun servers. Production is blue-green
  behind an in-agent front door (units and ports `-blue`/`-green` for Bun
  servers, a static root swap for static sites; health-checked before the
  flip); promotion reuses a staging-live release without rebuilding, rollback
  picks an older prod-live one.
- **Dashboard:** React 19 app embedded in the agent (`127.0.0.1:7777`, SSH tunnel
  only): deploy/promote/rollback, live deploy and running app logs, env vars,
  deploy tokens, SQLite snapshots (restore, drill, S3-compatible upload), custom
  domains, Cloudflare/GitHub connections, Bun runtime installs/rebuilds, VPS
  health (CPU, memory, disk, and per-app RAM and storage),
  failed-deploy webhooks and agent DB/env backups.
- **Cloudflare Tunnel and GitHub:** API mode manages one zone (generated
  hostnames, `hooks.<zone>`, plus custom domains in any zone of the account);
  token mode stores only a tunnel token and leaves hostname rules in Cloudflare.
  A GitHub token creates/adopts/removes one push webhook per app automatically.
  The deploy API and webhook listen on `127.0.0.1:7778`; only `hooks.<zone>` is
  public (`/github`, `/api/v1/deploy*`).
- **Supervision and security:** apps run as unprivileged `app-<name>` systemd
  units with sandboxing (child processes on dev); on systemd VPS builds run as a
  separate `builder` user in a capped transient scope. Tokens and env values are
  encrypted at rest (`secrets.key`, 0600); deploy tokens are stored hashed.
- **Data safety:** `VACUUM INTO` SQLite snapshots before production switches
  (manual, `Bun.cron` scheduled, restore, `PRAGMA integrity_check` drill,
  S3-compatible upload); agent DB + `apps/<app>/env/*.env` backups (manual and
  daily); old snapshots and releases pruned.
- **App data:** each environment has its own `DATA_DIR` (production
  `apps/<app>/data/production`, staging `apps/<app>/data/staging`), so staging
  never touches production's SQLite files. Apps migrate their own database at
  startup (see [App data and migrations](#app-data-and-migrations)).

## Requirements

- Bun 1.5.0. macOS or Linux for development; VPS target Linux with systemd
  (x86_64 or aarch64), root SSH, and access to GitHub and Cloudflare.

## Install on a VPS

`https://rifaldhiaw.github.io/bunstation/` serves the landing page and installer
(published on push to `main`). Push a `v*` tag to publish
`bunstation-linux-{x64,arm64}.aot` and `SHA256SUMS`, then install or update
(idempotent; restarts only the agent):

```sh
curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<vps> bash
```

If SSH is not on port 22, add `-p <port>` to ssh; the installer prints the
tunnel command with that port.

Once installed, upgrade the agent from your machine with the local CLI instead
of re-running the installer:

```sh
./bin/bunstation upgrade --host root@<vps>
./bin/bunstation upgrade --host root@<vps> --release v0.2.0   # pin a release
```

It downloads `bunstation-linux-<arch>.aot` and `SHA256SUMS` from GitHub on
the VPS, verifies the checksum, replaces
`/opt/bunstation/bunstation.aot`, restarts `bunstation.service` and waits for
`/api/v1/health` to answer. Apps, data, `/etc/bunstation/agent.env`, Bun and
cloudflared are left as they are, and it works even when the old agent is not
responding.

The dashboard's Apps screen also shows when a newer release exists and, on a
systemd install, offers an **Upgrade** button (confirm dialog): the agent runs
the same download, requires and verifies `SHA256SUMS`, keeps
`/opt/bunstation/bunstation.aot.prev` and rolls back automatically if the new
agent fails health checks or reports the wrong version. Local dev shows the
CLI command instead. The installer records `BUNSTATION_REPO` in
`/etc/bunstation/agent.env` so forks check and download their own releases.

This installs Bun 1.5.0 at `/opt/bun/versions/1.5.0/bun`, cloudflared,
`/opt/bunstation/bunstation.aot`, `bunstation.service` and
`/etc/bunstation/agent.env` (0600). Optional first-install variables:
`BUNSTATION_RELEASE=v0.1.0`, `BUNSTATION_WEBHOOK_SECRET`,
`BUNSTATION_GITHUB_TOKEN`. Edit `/etc/bunstation/agent.env` and run
`systemctl restart bunstation` to change them later. Apps and the tunnel keep
running when the agent restarts. Never expose port `7777`: the SSH tunnel is its
authentication.

## Local CLI

`./bin/bunstation` opens the SSH tunnel and talks JSON to the agent over SSH:

```sh
./bin/bunstation dashboard --host root@<vps>   # tunnel + open browser
./bin/bunstation dashboard --host root@<vps> --ssh-port 20142   # non-22 SSH port
./bin/bunstation tunnel --host root@<vps>
./bin/bunstation status --host root@<vps>
./bin/bunstation apps --host root@<vps>
./bin/bunstation deploy <app> --sha <40-hex> [--ref <ref>] [--wait] --host root@<vps>
./bin/bunstation logs <deployment-id> --host root@<vps>
./bin/bunstation upgrade [--release <tag>] --host root@<vps>
./bin/bunstation drill <app> <snapshot-id> --host root@<vps>
./bin/bunstation upload <app> <snapshot-id> --host root@<vps>
./bin/bunstation backup --host root@<vps>
./bin/bunstation backups --host root@<vps>
```

`BUNSTATION_HOST` replaces `--host`; `--ssh-port` adds `ssh -p` for servers
whose SSH is not on port 22; `--local-port` moves the tunnel (default `7777`);
`--no-open` skips the browser; `--release` pins the GitHub release for
`upgrade` (default latest). Exit codes: `0` ok, `1` agent or SSH failure,
`2` bad arguments.

## Development and usage

```sh
bun install
bun run agent   # dashboard dev server (BUNSTATION_UI_DEV=1), HMR
bun run build   # -> dist/bunstation.aot (agent + dashboard, ~3.8 MB)
bun run start   # bun --aot-program-file dist/bunstation.aot
bun test        # 185 tests across 34 files
bun check --no-script && bun lint && bun fmt --check
bash -n scripts/install.sh
```

For real systemd/Linux testing locally, use the Lima VM harness
(`brew install lima`; needs network):

```sh
./scripts/vm.sh up             # Ubuntu 24.04 VM with systemd and Bun 1.5.0
./scripts/vm.sh test           # fmt/check/lint/test/build inside the VM
./scripts/vm.sh smoke          # local build as bunstation.service + HTTP/CORS checks
./scripts/vm.sh upgrade v0.2.4 v0.2.4   # real installer + dashboard upgrade
./scripts/vm.sh shell          # interactive shell in the synced tree
./scripts/vm.sh logs upgrade   # bunstation-upgrade journal
./scripts/vm.sh down           # stop the VM
```

`scripts/vm.sh` syncs the working tree (without `node_modules`, `dist` or
`.data*`) into the VM's home; `smoke` and `upgrade` run the real
`bunstation.service` unit and loopback API, and `upgrade` waits for a new
systemd invocation/version after `POST /system/upgrade`.

Local demo without GitHub or Cloudflare:
`BUNSTATION_SOURCE_DIR=./examples/hello bun run agent`, add app `hello` with
health path `/health` and repo `https://github.com/acme/hello` (ignored), deploy
`refs/heads/main` with any 40-hex SHA on staging, then promote.

On a fresh station with no apps, the Apps screen walks through the one-time
setup in order: connect Cloudflare, connect GitHub, then add the first app
(runtime installs and failed-deploy alerts are linked as optional extras).

Connect GitHub in the dashboard (or add a webhook to `https://hooks.<zone>/github`
with `BUNSTATION_WEBHOOK_SECRET`). Private repos fetch with the connected GitHub
token, or with `BUNSTATION_GITHUB_TOKEN` in `/etc/bunstation/agent.env` when no
GitHub connection is stored. Push to an app's staging branch (`main` by
default) → staging deploy; promote or roll back in **Versions**. Production only
moves to a staging-live release (or back to an older prod-live one). Tags are
ignored; releases record the SHA and ref.

Deploy API for CI (staging only; create a token in the app's **Deploy tokens**):

```sh
curl -fsS -X POST http://127.0.0.1:7778/api/v1/deploy \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"app":"hello","ref":"refs/heads/main","sha":"<40-hex-sha>"}'
```

Returns `202 { "deployment": ... }`; poll `GET /api/v1/deployments/<id>` with
the token until `live` or `failed`. Through Cloudflare Tunnel the deploy API is
`https://hooks.<zone>/api/v1/deploy`. Errors are
`{ "error": { "code", "message" } }` (`401 INVALID_TOKEN`,
`400 TOKEN_STAGING_ONLY`, `403 TOKEN_SCOPE_MISMATCH` /
`TOKEN_REF_FORBIDDEN`). Tokens default to `refs/heads/<stagingBranch>`; `refs/`
allows any ref.

For Cloudflare, open **Cloudflare** and connect with an API token plus zone
name, or paste a tunnel token from Zero Trust. The API token needs a Zone
policy for the domain with DNS & Zones → DNS: Edit and Zone: Read, and an
Account policy with Cloudflare Tunnel: Edit. In API mode each app environment
gets a generated hostname one level under the zone (production `<app>.<zone>`,
staging `<app>-staging.<zone>`); name its subdomain per environment in the app's
Settings, or use `@` for the zone root (for example `acme.com` and
`staging.acme.com`). Custom domains (API mode only) are added per app in
Settings; the longest matching zone in the account gets the proxied CNAME and
tunnel ingress. Only existing A/AAAA/CNAME records at a hostname that do not
match a proxied CNAME to the tunnel fail with `409 DNS_RECORD_CONFLICT`, naming
the record; TXT and MX records at an apex are left alone.

## Release

Tag a release from `main` with a clean tree:

```sh
bun run release            # bump patch, commit, tag v<version>, push
bun run release minor      # or major, or an explicit version like 0.2.0
bun run release --dry-run  # show the plan without changing anything
```

It bumps from the higher of `AGENT_VERSION` in
`apps/agent/src/lib/version.ts` and the latest `v*` tag, runs the checks
(`--skip-checks` skips them), commits `dev: release v<version>`, tags
`v<version>` and pushes `main` and the tag. Pushing the tag runs the Release
workflow, which publishes `bunstation-linux-{x64,arm64}.aot` and
`SHA256SUMS`.

## Env vars and templates

Env vars are stored per environment, encrypted at rest in the control DB and
written root-owned (0600) into the app's env file. `PORT`, `HOST`, `DATA_DIR`,
`APP_NAME`, `APP_ENV`, `GIT_SHA`, `RELEASE_ID`, `NODE_ENV`, `HOME` and `PATH`
are set by Bunstation. Saved env changes restart a live staging app or flip
production if the app is running; otherwise they apply on the next deploy.

When you add an app, Bunstation checks the repo (through the GitHub API, with
the connected token when there is one) for `.env.example`, `.env.sample` or
`.env.template`. Step 2 shows the suggested keys prefilled with safe defaults:
secret-looking keys get a **Generate** button (32 random bytes, base64url),
URL keys suggest the environment's public URL when Cloudflare is connected, and
keys Bunstation injects (`PORT`, `HOST`, `DATA_DIR`, …) are skipped. Optional
lines from the template (`# KEY=...`) can be added with one click. Values you
fill are saved with the app; leave a value empty to skip it for now.

Every deploy rescans the checked-out source for the template, stores it on the
app and logs `env template:` / `env check: missing … on <env>`. The **Env vars**
section shows the latest template as a checklist with **Add missing**,
**Generate**, **Copy from staging** and placeholder/localhost warnings. Missing
keys only warn by default; they never fail a deploy on their own. When a deploy
fails, common causes are turned into `Hint:` lines on the deploy error and in
its log (for example `EROFS` beside the read-only release, better-auth's
default-secret error, or an origin mismatch). Only template key names and
defaults are stored — never secret values, and a committed `.env` is ignored.

## App data and migrations

Each environment has its own `DATA_DIR`: production uses
`/var/lib/bunstation/apps/<app>/data/production`, staging uses
`/var/lib/bunstation/apps/<app>/data/staging`. Both sit under the app data
directory that snapshots cover. Staging and production never share a database
file.

Bunstation does not run migrations. The pipeline installs, builds, starts the
release and waits for its health path, so your app migrates itself at startup
before it starts listening: the health check only passes once the schema is
ready, and a migration that throws keeps the old production colour serving.

Bun server apps run from the release with the shared Bun runtime (started with
`--smol` to keep each app's memory floor low): the pipeline moves the built
tree (with production dependencies only) into `releases/<id>/app` and runs its
entry with `bun`, passing the app's `bunfig.toml` (`--config`) so
`[serve.static]` plugins such as Tailwind match `bun run dev`. `import.meta.dir` is the real release directory, so files beside
your code and `Bun.serve` routes with `{ dir }` work as they do under
`bun run start`. Persistent writes belong in `DATA_DIR`: the release tree is
read-only to apps. As a compatibility for apps that keep `data/` beside their
code (`releases/<id>/app/data`, or `releases/<id>/data` for Bundle and AOT),
Bunstation maps an empty or missing `data/` path (or a folder that only has
`.gitkeep`-style placeholders) to the environment's `DATA_DIR` (systemd units
bind-mount it in their own namespace; local dev symlinks it). Files a release
ships in `data/` are copied into `DATA_DIR` without overwriting existing files
first, so seeds arrive once and later writes stay. `data/app.db` therefore
lands in `DATA_DIR` and snapshots cover it.
Without an explicit entry, a build that writes
`.output/server/index.mjs` (Nitro) runs that server; otherwise an
`outputDirectory` makes it a static site, served directly by the agent with an
`index.html` fallback for paths without a file extension (and passed to the app
as `PUBLIC_DIR` when it does have an entry).

In App settings, **Artifact** picks how a server release is produced: Source
(default) runs the build tree with the shared Bun runtime as above; Bundle
pre-bundles the entry (with `[serve.static]` plugins) into one `app.js` plus any
HTML assets and runs it from the release directory; AOT compiles an
experimental program file with `Bun.build` (`compile: { aot: true, runtime:
false }`) that embeds `public/` and runs with `bun --aot-program-file`. Use
Source when an app needs native modules, dynamic requires, or files beside its
code; Bundle and AOT ship a smaller release. Static sites ignore this setting.

Production is blue-green: the old colour keeps serving the same database while
the new colour starts and migrates, and rollback runs an older release against
the current schema. Migrations must be expand/contract:

- add first (tables, nullable columns), backfill, and drop or rename only in a
  later deploy, once no production-live release uses the old shape;
- versioned, idempotent and transactional, with WAL and a `busy_timeout`;
- finished within the health timeout (`BUNSTATION_HEALTH_TIMEOUT_MS`, 15000 ms);
- kept as `*.db` files inside `DATA_DIR`, the only writable path on systemd and
  the only thing snapshots save.

Snapshots are per environment: a snapshot copies only that environment's
`DATA_DIR`. Rollback changes the release only and never touches data. Restore
replaces that environment's `*.db` files with the snapshot's, removes databases
created since in that environment, and restarts only that environment. Restore
and env changes are refused (`409 DEPLOY_IN_PROGRESS`) while a deploy for that
environment is queued or running.

Every staging deploy takes a staging `pre-staging` snapshot first, every
production switch takes a production `pre-production` snapshot first, and every
restore takes a `pre-restore` snapshot of the same environment first; the newest
`pre-production` and `pre-staging` snapshots survive pruning. To recover from a
bad migration, roll back the release and then restore the `pre-production`
snapshot: a production restore is
refused (`409 RESTORE_RELEASE_MISMATCH`) until production runs the release the
snapshot was taken on, because restoring while the bad release is active would
start it again and re-run its migration. Other files in `DATA_DIR`, such as
uploads, are not in snapshots.

## Configuration

Core: `BUNSTATION_DATA_DIR` (`./.data`, DB `<dir>/bunstation.db`),
`BUNSTATION_HOST` (`127.0.0.1`), `BUNSTATION_PORT` (`7777`),
`BUNSTATION_DEPLOY_PORT` (`7778`), `BUNSTATION_SUPERVISOR` (`auto`; `local` or
`systemd`), `BUNSTATION_BUN` (`process.execPath`),
`BUNSTATION_HEALTH_TIMEOUT_MS` (`15000`), `BUNSTATION_COMMAND_TIMEOUT_MS`
(`300000`), `BUNSTATION_CLOUDFLARED` (`cloudflared`; systemd mode uses
`/usr/local/bin/cloudflared`).

Dev/GitHub: `BUNSTATION_UI_DEV=1`, `BUNSTATION_SOURCE_DIR`,
`BUNSTATION_GITHUB_TOKEN`, `BUNSTATION_WEBHOOK_SECRET`.

Retention/schedules (set a cron variable to `off` to disable):
`BUNSTATION_SNAPSHOT_RETENTION` (`5`), `BUNSTATION_SNAPSHOT_CRON`
(`0 3 * * *`), `BUNSTATION_CLEANUP_CRON` (`30 3 * * *`),
`BUNSTATION_RELEASE_RETENTION` (`5`), `BUNSTATION_AGENT_BACKUP_RETENTION` (`5`),
`BUNSTATION_AGENT_BACKUP_CRON` (`0 4 * * *`).

Runtimes/builder: `BUNSTATION_BUN_VERSIONS_DIR` (`/opt/bun/versions` on systemd,
`<dataDir>/bun/versions` on dev), `BUNSTATION_BUILDER_USER` (`builder` on
systemd; `off` disables), `BUNSTATION_BUILDER_HOME` (`<dataDir>/builder`).

Snapshot upload: `BUNSTATION_S3_BUCKET`, `BUNSTATION_S3_ACCESS_KEY_ID`,
`BUNSTATION_S3_SECRET_ACCESS_KEY`, `BUNSTATION_S3_ENDPOINT` (optional),
`BUNSTATION_S3_REGION` (`auto`), `BUNSTATION_S3_PREFIX` (`bunstation`).

Installer/upgrade: `BUNSTATION_RELEASE`, `BUNSTATION_BUN_VERSION` (`1.5.0`),
`BUNSTATION_REPO` (also honored by `bunstation upgrade`). Package scripts do
not shadow Bun's built-in `check`, `lint`, `fmt` or `compile`.

## Docs

- [AGENTS.md](AGENTS.md): repo map, architecture, invariants, testing and
  contribution rules for agents and contributors.
- [apps/ui/DESIGN.md](apps/ui/DESIGN.md): dashboard visual direction and tokens.
