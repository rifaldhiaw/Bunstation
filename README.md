# Bunstation

Push-to-deploy or CI deploys for Bun 1.5 apps on one small VPS: push `main`
(or call the deploy API from CI) → staging, promote staging → production in the
dashboard. Choose the trigger per app. Many apps per VPS, one shared Bun
runtime, no Docker, SQLite by default.

## What it does

- **Deploy pipeline:** GitHub source archive (token zipball API, codeload for
  public repos) or local directory → `bun install` → `bun run build` (if defined)
  → release → health check → rollback; logs stored and streamed live over SSE.
  Bun servers run on the shared Bun runtime (on the build tree, no compile step):
  Nitro builds (`.output/server/index.mjs`) are detected and run as-is. Static
  sites (Vite/SPA output folder) are served directly by the agent with
  `index.html` fallback, no extra process.
- **Staging vs production:** staging restarts in place. Production is blue-green
  behind an in-agent front door (units/ports `-blue`/`-green` for servers, a
  static root swap for static sites), health-checked before the flip. Promotion
  reuses a staging-live release without rebuilding; rollback picks an older
  prod-live release.
- **Dashboard:** React 19 app embedded in the agent at `127.0.0.1:7777` (SSH
  tunnel), or at `bunstation.<zone>` behind Cloudflare Access when you turn it
  on in the Cloudflare view. Deploys, live logs, env vars, deploy tokens,
  SQLite snapshots (restore, drill, S3-compatible upload), custom domains,
  Cloudflare/GitHub connections, Bun runtime installs/rebuilds, VPS health,
  failed-deploy webhooks and agent DB/env backups.
- **Cloudflare Tunnel & GitHub:** API mode manages one zone (generated
  hostnames, `hooks.<zone>`, custom domains in any zone of the account); token
  mode stores only a tunnel token. A GitHub token creates/adopts/removes one push
  webhook per app set to deploy on push (`deployMode: "push"`, the default);
  apps set to `"ci"` get no webhook and deploy with a deploy token instead. The
  deploy API and webhook listen on `127.0.0.1:7778`; only `hooks.<zone>` is
  public (`/github`, `/api/v1/deploy*`).
- **Supervision & security:** apps run as unprivileged `app-<name>` systemd
  units with sandboxing; on systemd VPS builds run as a separate `builder` user
  in a capped scope. Tokens and env values are encrypted at rest
  (`secrets.key`, 0600); deploy tokens are stored hashed.
- **Data safety:** `VACUUM INTO` snapshots before production switches (manual,
  `Bun.cron` scheduled, restore, `PRAGMA integrity_check` drill, S3 upload);
  agent DB + env backups; old snapshots and releases pruned.
- **App data:** each environment has its own `DATA_DIR` (`apps/<app>/data/production`
  and `.../staging`), so staging never touches production's SQLite files.

## Requirements

Bun 1.5.0. macOS or Linux for development; VPS target Linux with systemd
(x86_64 or aarch64), root SSH, and access to GitHub and Cloudflare.

## Install and upgrade on a VPS

`https://rifaldhiaw.github.io/bunstation/` serves the landing page and
installer. The installer is idempotent and restarts only the agent:

```sh
curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<vps> bash
# or pin a release:
curl -fsSL https://rifaldhiaw.github.io/bunstation/install.sh | ssh root@<vps> "BUNSTATION_RELEASE=v0.2.0 bash"
```

It installs Bun 1.5.0 at `/opt/bun/versions/1.5.0/bun`, cloudflared,
`/opt/bunstation/bunstation.aot`, `bunstation.service` and
`/etc/bunstation/agent.env` (0600). Optional first-install vars:
`BUNSTATION_RELEASE`, `BUNSTATION_WEBHOOK_SECRET`, `BUNSTATION_GITHUB_TOKEN`.
Later edits go in `/etc/bunstation/agent.env` then
`systemctl restart bunstation`; apps and the tunnel keep running. Never expose
port `7777` directly — reach the dashboard through the SSH tunnel, or turn on
dashboard access in the Cloudflare view (Cloudflare Access on `bunstation.<zone>`).

On systemd, the dashboard's Apps screen offers an **Upgrade** button that
downloads and verifies `SHA256SUMS`, keeps a `.prev` copy and rolls back
automatically if health or version checks fail. The installer records
`BUNSTATION_REPO` so forks use their own releases.

## Usage

Connect GitHub in the dashboard (or add `https://hooks.<zone>/github` with
`BUNSTATION_WEBHOOK_SECRET`). Push to the staging branch (`main` by default)
→ staging deploy; promote or roll back in **Versions**. Production only moves
to a staging-live release (or back to an older prod-live one). Tags are ignored.

For CI, create a deploy token in the app's **Deploy tokens** (staging only):

```sh
curl -fsS -X POST http://127.0.0.1:7778/api/v1/deploy \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"app":"hello","ref":"refs/heads/main","sha":"<40-hex-sha>"}'
```

Returns `202 { "deployment": ... }`; poll `GET /api/v1/deployments/<id>` until
`live` or `failed`. Through Cloudflare Tunnel the deploy API is
`https://hooks.<zone>/api/v1/deploy`. Errors are `{ "error": { "code", "message" } }`.

Local demo without GitHub or Cloudflare:
`BUNSTATION_SOURCE_DIR=./examples/hello bun run agent`.

For Cloudflare, connect with an API token plus zone name, or paste a tunnel
token. API tokens need DNS: Edit + Zone: Read, and Cloudflare Tunnel: Edit.
Generated hostnames are `<app>.<zone>` (production) and
`<app>-staging.<zone>` (staging); rename them per environment in Settings, or
use `@` for the zone root.

Dashboard access is optional and off by default: the dashboard stays on your
SSH tunnel until you turn it on in the Cloudflare view. It needs the Zone and
API token connection, one extra Account permission (`Access: Apps and Policies:
Edit`), and Cloudflare Zero Trust opened once on the account to accept the free
plan (the one manual step). Bunstation then routes `bunstation.<zone>` to
`127.0.0.1:7777` behind a Cloudflare Access application that only lets members
of your Cloudflare account sign in (24 hour sessions). The hostname is editable
in the Cloudflare view like an app subdomain: any free label, or `@` for the
zone root.

## Development

```sh
bun install
bun run agent   # agent + dashboard dev server, HMR
bun run build   # -> dist/bunstation.aot (~3.8 MB)
bun run start   # bun --aot-program-file dist/bunstation.aot
bun test
bun check --no-script && bun lint && bun fmt --check
bash -n scripts/install.sh
```

For real systemd/Linux testing use the Lima VM (`brew install lima`, needs
network): `./scripts/vm.sh up|test|smoke|upgrade|shell|logs|down`.

## Release

Tag from `main` with a clean tree:

```sh
bun run release            # bump patch, commit, tag v<version>, push
bun run release minor      # or major, or an explicit version
bun run release --dry-run
```

Pushing the tag runs the Release workflow and publishes
`bunstation-linux-{x64,arm64}.aot` and `SHA256SUMS`.

## Env vars and migrations

Env vars are stored per environment, encrypted in the control DB, and written
root-owned (0600) into the app's env file. `PORT`, `HOST`, `DATA_DIR`,
`APP_NAME`, `APP_ENV`, `GIT_SHA`, `RELEASE_ID`, `NODE_ENV`, `HOME`, `PATH` are
set by Bunstation. Every deploy scans the source for
`.env.example`/`.env.sample`/`.env.template` and lists missing keys as a
checklist; missing keys only warn.

Bunstation does not run migrations. Apps migrate themselves at startup before
listening; the health check only passes once the schema is ready, and a throwing
migration keeps the old production colour serving. Because production is
blue-green, keep migrations expand/contract: add first, backfill, drop or rename
only in a later deploy; versioned, idempotent and transactional; finished
within `BUNSTATION_HEALTH_TIMEOUT_MS`; kept as `*.db` files in `DATA_DIR` (the
only writable path on systemd).

Snapshots are per environment. Rollback changes the release only, never data.
Restore replaces that environment's `*.db` files, removes newer DBs and restarts
only that environment. Restores and env changes return `409 DEPLOY_IN_PROGRESS`
during an active deploy, and a production restore returns
`409 RESTORE_RELEASE_MISMATCH` until production runs the snapshot's release.
To recover from a bad migration: roll back the release, then restore the
`pre-production` snapshot.

App releases default to **Source** (build tree on shared Bun runtime); **Bundle**
and **AOT** ship smaller releases (see [AGENTS.md](AGENTS.md) for details).

## Configuration

Core: `BUNSTATION_DATA_DIR` (`./.data`), `BUNSTATION_HOST` (`127.0.0.1`),
`BUNSTATION_PORT` (`7777`), `BUNSTATION_DEPLOY_PORT` (`7778`),
`BUNSTATION_SUPERVISOR` (`auto`), `BUNSTATION_BUN`,
`BUNSTATION_HEALTH_TIMEOUT_MS` (`15000`),
`BUNSTATION_COMMAND_TIMEOUT_MS` (`300000`), `BUNSTATION_CLOUDFLARED`.

Dev/GitHub: `BUNSTATION_UI_DEV`, `BUNSTATION_SOURCE_DIR`,
`BUNSTATION_GITHUB_TOKEN`, `BUNSTATION_WEBHOOK_SECRET`.

Retention/schedules (`off` disables a cron):
`BUNSTATION_SNAPSHOT_RETENTION` (`5`), `BUNSTATION_SNAPSHOT_CRON`
(`0 3 * * *`), `BUNSTATION_CLEANUP_CRON` (`30 3 * * *`),
`BUNSTATION_RELEASE_RETENTION` (`5`), `BUNSTATION_AGENT_BACKUP_RETENTION`
(`5`), `BUNSTATION_AGENT_BACKUP_CRON` (`0 4 * * *`).

Runtimes/builder: `BUNSTATION_BUN_VERSIONS_DIR`, `BUNSTATION_BUILDER_USER`,
`BUNSTATION_BUILDER_HOME`.

Snapshot upload: `BUNSTATION_S3_BUCKET`, `BUNSTATION_S3_ACCESS_KEY_ID`,
`BUNSTATION_S3_SECRET_ACCESS_KEY`, `BUNSTATION_S3_ENDPOINT`,
`BUNSTATION_S3_REGION`, `BUNSTATION_S3_PREFIX`.

Installer/upgrade: `BUNSTATION_RELEASE`, `BUNSTATION_BUN_VERSION`
(`1.5.0`), `BUNSTATION_REPO`.

## Docs

- [AGENTS.md](AGENTS.md): repo map, architecture, invariants, testing and
  contribution rules.
- [apps/ui/DESIGN.md](apps/ui/DESIGN.md): dashboard visual direction.
