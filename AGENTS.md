# AGENTS.md

Guide for agents/contributors on Bunstation. The code is the source of truth;
this file is the map, the rules that are easy to break, and how to check work.
All v1 items are built; there is no open tracker.

## Repo map

- `apps/agent/src/`: Bun agent. Read `index.ts` (wiring/env) and `server.ts`
  (`createCore`/servers) first. `api.ts` holds the REST routes and handlers;
  `lib/http.ts` has the small router (params, JSON body, 204/405/404, SSE).
  `lib/` has shared helpers (`config`, `db`, `errors`, `http`, `ids`, `paths`,
  `secrets`, `stream`, `validation`, `command-runner`, `env-template`).
  `services/` has the services (`apps`, `env-vars`, `env-templates`,
  `deploy-tokens`, `releases`, `logs`, `runtime-logs`, `runtimes`,
  `snapshots`, `backups`, `schedules`, `notifications`, `storage`,
  `system-health`, `updates`, `deploy-queue`). `deploy/` has
  the pipeline/runtime (`pipeline`, `builder`, `build-config`,
  `artifact-script`, `failure-hints`, `release-files`, `frontdoor`,
  `static-files`, `source`, `supervisor`, `systemd`).
  `integrations/` has `cloudflare`, `cloudflared`, `github`.
- `apps/agent/test/`: `bun:test` suites with fake fetch/run/scheduler/systemd;
  fixtures in `fixtures/`.
- `apps/ui/src/`: React 19 dashboard, no framework/CSS deps, self-hosted fonts.
  `lib/api.ts` is the only network layer; `views/` are the routed screens;
  `sections/` are the app detail sections; `setup/` is the first-run guide,
  new-app dialog and connect forms; `components/` holds shared UI;
  `DESIGN.md` is the visual direction.
- `packages/shared/src/types.ts`: shared JSON types.
  `packages/shared/src/api.ts`: typed REST route map (`ManagementRoutes`,
  `DeployRoutes`, path-param types) shared by the agent router and the
  dashboard client.
- `scripts/install.sh`: VPS installer. `scripts/release.ts` (via
  `bun run release`): bumps `AGENT_VERSION` in
  `apps/agent/src/lib/version.ts`, runs the checks, commits, tags `v*` and
  pushes `main` + the tag. `scripts/vm.sh`: local Ubuntu 24.04 Lima VM harness
  with `scripts/vm-smoke.sh` (local AOT as a systemd service) and
  `scripts/vm-upgrade.sh` (real installer + dashboard upgrade).
- `site/`: GitHub Pages landing page + installer (deployed on push to `main`).
  `index.html` links only `styles/main.css` (layered: `tokens`, `fonts`,
  `base`, `layout`, `components/` per landing section, `motion`, `utilities`;
  plain CSS `@import`, no build step). Edit the section file in
  `styles/components/` for CSS changes; `main.js` is the copy/progress/demo
  script; fonts stay in `site/fonts/`. keep it in sync with README/AGENTS when behavior changes.
- `examples/hello/`: local demo app.
- `dist/bunstation.aot`: generated, gitignored; do not edit.

## Commands

```sh
bun fmt && bun check --no-script && bun lint && bun test   # full check
bun test apps/agent/test/<file>.test.ts    # one suite
bun run build                               # dist/bunstation.aot (~3.8 MB)
bun run agent                               # agent + UI dev server (HMR)
bun run release --dry-run                   # show the release bump/tag/push plan
bash -n scripts/install.sh                  # installer syntax
./scripts/vm.sh test                        # suite + build in Lima Ubuntu VM
./scripts/vm.sh smoke                       # local AOT as a systemd service
./scripts/vm.sh upgrade [from] [to]         # real installer + dashboard upgrade
```

Run all before committing. Tests take ~5 s (real installs, builds and app
processes in `pipeline.test.ts`); keep them offline and deterministic.

## Architecture and invariants

- **Runtime:** Bun 1.5.0; agent + dashboard are one AOT program file. AOT is not
  portable across Bun versions/platforms; builds run on the target VPS. AOT does
  not autoload `.env`: config comes from process env (`BUNSTATION_*`). Deployed
  apps run with the shared Bun runtime; static sites are served by the agent.
- **HTTP:** management API + dashboard on `127.0.0.1:7777` (SSH tunnel, or
  `bunstation.<zone>` behind Cloudflare Access when enabled); deploy API +
  GitHub webhook on `127.0.0.1:7778`. Only `hooks.<zone>` and, with dashboard
  access on, the Access-gated `bunstation.<zone>` are public (`/github`,
  `/api/v1/deploy*`).
- **API:** plain REST on `/api/v1` through one small `Router` (`lib/http.ts`)
  and route tables in `api.ts` (`buildManagementApi`, `buildDeployApi`), typed
  by the shared route map (`packages/shared/src/api.ts`). Each table entry key
  is `"<METHOD> /path"` with `:param` segments; `createRouter<Routes>` checks
  every mapped route is registered, infers `params` from the path, and checks
  handler returns against the mapped response. Routes declare success status
  (200 by default, 201/202, or 204 with no body). The router parses JSON
  bodies (`INVALID_JSON`/`EMPTY_BODY`), merges path params, query and body
  into `input`, returns the JSON error envelope `{ "error": { "code",
"message" } }`, 405 `METHOD_NOT_ALLOWED` for a matched path with another
  method, and 404 `NOT_FOUND`. Mutating routes reject a present `Origin`
  header that does not match the request origin (`403 CROSS_ORIGIN`), so a web
  page cannot drive the loopback API through an open SSH tunnel; non-browser
  clients send no `Origin`. An `https` origin for the same host is accepted
  (Cloudflare Access terminates TLS and proxies to the loopback http hop with
  the Host header kept). The deploy port also serves `POST /github`
  (raw-body HMAC), hand-written in `server.ts`; the log stream route answers
  SSE (`text/event-stream`, `id:` + `data: {"line"}`). Validation stays in
  services (`lib/validation.ts`, `lib/errors.ts`).
- **Errors:** services throw `HttpError(status, code, message)` or
  `badRequest`/`notFound`/`conflict`; the router maps `HttpError` to the
  envelope and anything else to `500 INTERNAL_ERROR`.
- **Control DB:** `bun:sqlite`, `PRAGMA foreign_keys = ON`, WAL on files,
  `busy_timeout`. `lib/db.ts` is schema truth. New tables: `CREATE TABLE IF NOT
EXISTS` in `SCHEMA`. New columns: `ensureColumn(db, table, column,
definition)` (never only edit CREATE TABLE: existing DBs keep old schema).
  Changing a CHECK constraint needs an explicit migration (see
  `migrateSnapshotReasons`). Multi-row updates use `db.transaction`. Legacy
  releases backfill `artifact_kind` from their manifest or path
  (`migrateReleaseKinds`).
- **Deploy mode:** `App.deployMode` (`push` default, `ci`; column
  `apps.deploy_mode` added with `ensureColumn`, validated in `AppService`,
  `INVALID_DEPLOY_MODE`) decides what queues staging deploys. `push` apps get a
  GitHub push webhook (see GitHub below); `ci` apps get no webhook (any remote
  hook at the deploy URL is removed on sync, `POST /github` skips them) and
  deploy from CI with a deploy token. Production still moves only on promote.
  The dashboard add-app dialog asks for the deploy mode in its Deploy and
  environment step (defaulting to `ci` when GitHub or `hooks.<zone>` is not
  ready; the hint notes when push has to wait for GitHub or `hooks.<zone>`) and,
  for `ci`, creates a token right after the app and reveals it once.
  `PUT /apps/:appId` re-syncs webhooks when the mode changes.
- **Apps and ports:** each app gets `staging` and `production` environments;
  loopback ports `20000–29999` (configurable; span < 10000, `portEnd <= 45535`).
  Blue port = port + 10000, green = port + 20000. `apps.delete` cascades rows
  and removes `apps/<app>/` (releases, snapshots, data, env); uploaded S3
  snapshot copies stay. App names `hooks` and `bunstation` (the default
  dashboard label) are reserved, and so are those subdomain labels.
- **Deploy pipeline:** source fetch (GitHub archive: the zipball REST API with
  a token, codeload for public repos, or a local directory) → `bun install`
  (skipped without `package.json`, frozen when `bun.lock` exists) → `bun run
build` (when `package.json` has `scripts.build`) → `resolveReleasePlan`
  (`build-config.ts`): explicit `entry` → server; else explicit
  `App.startScript` (requires package.json `scripts.start`) → source server
  running `bun --bun run start`; else `.output/server/index.mjs|js` (Nitro,
  including Vite+Nitro) → server; else `outputDirectory` → static site; else
  React Router server build `build/server/index.js` with a start script →
  server; else package `module`/`main`/`bin` or common server entry → server;
  else built static `build/client/index.html` or `dist/index.html` → static
  site; else common HTML entry → server. A static site's build
  output is copied to `releases/<id>/public` (`artifactPath` is that folder,
  manifest `artifact: "public"`, `artifactMode: "source"`) and the agent's
  `FrontDoor` serves it (`static-files.ts`, health-checked on a temporary
  listener before switching, no child process or unit; unmatched extensionless
  routes use `__spa-fallback.html` when present, else `index.html`). A server release
  follows the app's `artifactMode` (default `source`): `source` moves the build
  tree to `releases/<id>/app`, drops dev deps and runs `bun install
--production` (frozen when `bun.lock` exists) there, copies `outputDirectory`
  to `releases/<id>/public` when set; manifest `artifact: "entry"` and
  `artifactPath` is the entry file. `bundle` runs `artifact-script.ts` with
  `Bun.build` (minify, `app-[name]-[hash].[ext]`, `publicPath: "/"`,
  `[serve.static]` plugins from bunfig — specifiers must export the plugin as
  default, malformed config fails the build), picks the server entry output
  from the
  metafile and renames it to `releases/<id>/app.js` (`app.html`
  for an HTML entry), copying `public/` or `outputDirectory` to
  `releases/<id>/public` (`artifact: "bundle"`). `aot` runs the same script
  with `compile: { aot: true, runtime: false, assets }`, embeds `public/` plus
  files the compiler warns are read (retrying once) and writes
  `releases/<id>/app.aot` (`artifact: "app.aot"`). Bundle and AOT releases also
  copy top-level runtime app entries (directories and files: migrations
  folders, `templates/`, config files, `data/` seeds; excluding `src/`,
  `node_modules/`, build output, tests, docs, hidden entries, `public/` and
  build metadata `package.json`/`bun.lock`/`bunfig.toml`/`tsconfig.json`) into
  `releases/<id>` so cwd-relative app files resolve at runtime. Each release
  stores `artifactKind` (`static`, `source`, `bundle`, `aot`), `startScript`
  (package `scripts.start` runner) and `artifactBytes` in `releases`
  (columns `artifact_kind`/`start_script`, legacy rows migrated/defaulted) and
  the manifest; start-script servers always use the source layout and
  `bun --smol --bun run start` with cwd the release app root. Runtime layout,
  supervisor command and static detection branch on the stored kind, never on
  path suffixes. Manifest + release row →
  activate → health check → rollback → prune releases. Logs stored (last 2000)
  and streamed over SSE (`deployments/:id/logs/stream`, `Last-Event-ID`
  resume, ends on terminal). One active deploy per app-env; newer queued
  supersedes; `recoverInterrupted` fails interrupted deploys.
- **Runtime logs:** `RuntimeLogService` keeps the last 500 stdout/stderr lines
  per app + environment in memory (production keyed by blue/green slot) and
  streams them over SSE at `GET /apps/:appId/environments/:env/logs/stream`
  (run-scoped `Last-Event-ID` resume; `GET .../logs` returns the tail).
  Production follows `activeColor` and emits a marker line on flip; the stream
  ends when the app is deleted or the client disconnects. `LocalSupervisor`
  forwards process output to both the deploy log and the runtime buffer;
  `SystemdSupervisor` follows `journalctl` for the unit while a viewer is
  connected (`followLogs`) and reads the last journal lines on failed starts
  (`failureLogs`), which the pipeline appends to the deploy log before
  rollback. Buffers and followers are cleared on app delete, agent shutdown
  and when a new release starts on that slot.
- **Env templates and deploy hints:** `lib/env-template.ts` parses
  `.env.example`/`.env.sample`/`.env.template` (dotenv keys, `export`,
  commented lines as optional, skips `RESERVED_ENV_KEYS`, placeholder
  defaults; never reads `.env`), detects the template in a build root and
  computes missing keys. `deploy/failure-hints.ts` turns startup failures into
  hints (`diagnoseDeploymentFailure`, mode-aware for source vs bundle/AOT).
  `EnvTemplateService`
  (`services/env-templates.ts`) stores the latest template per app in
  `env_templates` (`GET /apps/:appId/env-template`), scans a repo through the
  GitHub API for the add-app dialog
  (`POST /apps/env-template/scan`, fail-soft `{ template, reason }`; token from
  the GitHub connection, no token for public repos), inspects a repo for the
  add-app dialog (`POST /apps/inspect-repo`, fail-soft signals from
  package.json deps/scripts and config filenames plus the same env template;
  no config-file parsing, no clone) and records the template on
  every deploy after source fetch. Deploys log `env template:` and
  `env check: missing … on <env>`; failures append `Hint:` lines to the error
  and deploy log (`diagnoseDeploymentFailure`, which ignores those info lines
  and matches only real error evidence). `POST /apps` accepts optional
  per-env `env` vars atomically (rolls back the new app if env validation
  fails). `RESERVED_ENV_KEYS` lives in `packages/shared/src/util.ts`.
- **Apps and build output:** `apps/<app>/` holds releases, snapshots, data and
  env. An app may set `outputDirectory` (e.g. `dist`, `build/client`): after
  the build that folder is copied to `releases/<id>/public`, passed to the app
  as `PUBLIC_DIR`, and the release dir stays read-only to the app. Server apps
  run with the shared Bun runtime (`appCommand` in `supervisor.ts`:
  `bun --smol [--config=<release>/app/bunfig.toml] <entry>`, start-script
  apps `bun --smol --bun run start`, legacy `.aot`
  releases with `--aot-program-file`; `--smol` keeps each app's memory floor
  low), as the unprivileged app user. `App.artifactMode` (`source` default,
  `bundle`, `aot`; validated in `AppService`, `INVALID_ARTIFACT_MODE`, column
  `apps.artifact_mode` added with `ensureColumn`) picks the release layout:
  `source` runs from `releases/<id>/app` with cwd its app root; `bundle` runs
  `releases/<id>/app.js` with cwd at the release dir (its HTML manifest paths
  resolve from there); `aot` runs `releases/<id>/app.aot` with cwd its release
  dir. `App.startScript` (column `apps.start_script`, validated boolean)
  selects the package `scripts.start` runner, always in the source layout. `RunSpec.workingDir` is always `appRoot` so relative app files
  (migrations folders, `public/`, `data/app.db`) behave like local `bun <entry>`;
  `RunSpec.appRoot` (`releases/<id>/app` for source, `releases/<id>` for
  bundle/AOT) gets its `data/` path mapped to the environment's `DATA_DIR`
  (`BindPaths=<DATA_DIR>:<appRoot>/data` on systemd, a symlink in
  `LocalSupervisor`), so apps that write `data/app.db` beside their code stay
  in `DATA_DIR`; files the release ships in `data/` are seed-copied into
  `DATA_DIR` first (`copyMissingData`, never overwriting existing files). The
  rest of the release tree stays read-only.
  `PUBLIC_DIR` is `releases/<id>/public` or `releases/<id>/app/.output/public`
  when present. Without an explicit `entry`, a build that writes
  `.output/server/index.mjs|js` (Nitro) or `build/server/index.js` with a
  start script runs as a server; an `outputDirectory` otherwise or a detected
  `build/client/index.html`/`dist/index.html` is a static site served by the
  agent's front door directly from `releases/<id>/public` (no process,
  `__spa-fallback.html`/`index.html` fallback for paths without a file
  extension; staging and production both listen on the environment port, and
  `restoreFrontDoors` rebinds them after an agent restart). Server entry
  detection: package.json `module`/`main`/`bin`, then `src/index.ts|tsx`,
  `src/server.ts|tsx`, `server.ts|tsx`, `index.ts|tsx`, then HTML entries
  `src/index.html`, `index.html`.
- **Staging vs production:** each environment runs with its own `DATA_DIR`
  (`envDataDir` in `lib/paths.ts`: production `apps/<app>/data/production`,
  staging `apps/<app>/data/staging`). Staging restarts in place on its port. Production is
  blue-green: `FrontDoor` (`deploy/frontdoor.ts`) listens on the environment
  port and proxies to the active colour port; deploy/promote/rollback/env change
  starts the idle colour, waits for health, flips, records `activeColor` +
  colour release ids, stops the old colour; failed health stops the new colour
  and keeps the old serving. `restoreFrontDoors()` in `createCore` resumes
  listeners for running production releases. Take a pre-production snapshot
  before a production switch (fail the switch if snapshot fails). Apps own
  their migrations: run them at startup before listening, and keep them
  expand/contract (never drop/rename in the same deploy; the old colour serves
  the same DB during the switch and rollback runs older code). Rollback only
  swaps releases; only snapshot restore replaces DB files (roll back the
  release first, then restore).
- **Supervisors/units:** `LocalSupervisor` (dev child processes) and
  `SystemdSupervisor` (VPS). Staging/default unit
  `bunstation-app-<app>-<env>.service` + `apps/<app>/env/<env>.env`; production
  colours `...-production-blue.service` / `-green` + `production-blue.env` /
  `production-green.env`. Units run as unprivileged `app-<app>` users,
  `ProtectSystem=strict`, writable only `DATA_DIR` (plus each unit's
  `BindPaths=<DATA_DIR>:<appRoot>/data` mount, so staging and production can
  run the same release with separate data), env file root-owned 0600;
  release dirs root-owned and read-only to apps.
- **Builder:** on a systemd VPS, `SystemdBuilder` creates a `builder` user and
  runs build commands via `systemd-run --scope --quiet -p MemoryMax=512M -p
CPUQuota=50% -- setpriv --reuid ... --regid ... --init-groups
--no-new-privs -- <cmd>`, with builder HOME/TMPDIR/Bun cache; workspace and
  release dir chowned while building and assembling the release, release dir
  handed back to `0:0` after. Local dev builds as the agent user
  (`BUNSTATION_BUILDER_USER=off` disables on systemd).
- **Cloudflare:** API mode manages one zone + tunnel `bunstation-<zone>` with
  ingress for generated hostnames, `hooks`, custom domains and proxied CNAMEs.
  Token mode stores only the tunnel token, runs cloudflared and reports
  `mode: "token"`. Each app environment's generated hostname is
  `<subdomain>.<zone>`: the default label is the app name (production) or
  `<app>-staging` (staging), and `PUT /apps/:appId/environments/:env/subdomain`
  renames it (`@` puts it on the zone apex; conflicts with other generated
  hostnames, `hooks` or custom domains are `409 SUBDOMAIN_CONFLICT`; the old
  CNAME is removed on rename). Custom domains require API mode, match the
  longest zone suffix in the same account, reject duplicates/generated/`hooks`
  hostnames, and are deleted in `beforeAppDeleted` before the cascade. Only
  A/AAAA/CNAME records at a hostname conflict with the tunnel's proxied CNAME
  (TXT/MX at an apex are left alone); a conflicting record fails with
  `409 DNS_RECORD_CONFLICT` and leaves the old hostname serving. Cloudflare/
  GitHub tokens are encrypted with `SecretBox`; cloudflared runs locally or via
  `SystemdCloudflared`. Dashboard access is optional and off by default:
  `PUT /cloudflare/dashboard-access` `{ enabled }` (API mode only) routes
  `bunstation.<zone>` (the default label) to the management port through the
  same tunnel and gates it with a self-hosted Cloudflare Access application
  `Bunstation dashboard` plus a reusable allow policy for
  `cloudflare_account_member` (24h sessions).
  `PUT /cloudflare/dashboard-access/subdomain` `{ subdomain }` edits that
  hostname like an app subdomain (null = default label, `@` = zone apex, one
  DNS label, `409 SUBDOMAIN_CONFLICT` against app hostnames, custom domains
  and `hooks`);
  renaming while enabled routes the new hostname first, then replaces the
  Access app (a new app on the new hostname created before the old app and
  policy are deleted, so only create/delete calls are used) and removes the
  old CNAME, rolling the label back on failure. An app left on the legacy
  `dashboard.<zone>` hostname migrates to the current hostname on the next
  sync, which drops that stale CNAME unless an app, custom domain or `hooks`
  uses it; `index.ts` runs a cloudflare `trySync` at startup so upgrades and
  drift repair themselves, and sync errors are logged through the service
  `log` callback. App subdomain changes reject the current dashboard hostname,
  `pushIngress` fails with `SUBDOMAIN_CONFLICT` when a hostname is duplicated
  so the dashboard is never silently shadowed, and `addCustomDomain` rejects
  the dashboard hostname while access is on. The token needs Account → Access:
  Apps and Policies: Edit, and Zero Trust must have been opened once on the
  account to accept the free plan — that is the documented manual step;
  failures return `400 CLOUDFLARE_ACCESS_SETUP` with the hint and roll back.
  Sync verifies the Access app still exists and creates it before routing the
  hostname, so the dashboard is never exposed without its gate;
  disabling removes the ingress entry, the CNAME and the Access resources, and
  disconnect deletes them too. The status carries
  `dashboardAccess { enabled, subdomain, hostname, url }`.
- **GitHub:** encrypted token; one webhook per app with `deployMode: "push"` at
  `https://hooks.<zone>/github` via API (adopt existing, update on sync/zone
  change, delete on app delete/disconnect/switch to `ci`). `POST /github`
  verifies HMAC-SHA-256 with the stored secret or `BUNSTATION_WEBHOOK_SECRET`
  and queues staging for `main`/stagingBranch on `push` apps only.
- **Runtimes:** installed under `BUNSTATION_BUN_VERSIONS_DIR`
  (`/opt/bun/versions/<ver>/bun` on systemd). Install downloads
  `bun-<os>-<arch>.zip` + `SHASUMS256.txt`, verifies SHA-256, extracts with
  `Bun.Archive`, checks `<bun> --version`, sets `default_bun_version` in
  `settings`. Builds use the default runtime; releases record `bunVersion` and
  run on that runtime. Rebuild queues staging deploys (trigger `rebuild`) for
  apps behind the default runtime. Removal refuses the agent's runtime, default
  build runtime, releases referencing it, and units pointing at it
  (`RUNTIME_IN_USE`).
- **Snapshots:** `VACUUM INTO` every `*.db` in one environment's `DATA_DIR`
  (`envDataDir`: `apps/<app>/data/<environment>`) into
  `apps/<app>/snapshots/<id>/` with `manifest.json` and an `environment`
  column (`production` by default) and reasons `manual`, `pre-production`,
  `pre-staging`, `pre-restore`, `scheduled`; last N kept per environment,
  always keeping the newest `pre-production`/`pre-staging`. Scheduled snapshots
  cover both environments; staging deploys take a staging `pre-staging` snapshot
  and production switches a production `pre-production` one. Restore
  saves `pre-restore` for the same environment, stops it, replaces DB files
  (removing newer DBs in that environment), restarts only it. Restore and env
  changes return `409 DEPLOY_IN_PROGRESS` while that environment has an active
  deploy, and a production restore returns `409 RESTORE_RELEASE_MISMATCH` until
  production runs the snapshot's release. Drill opens copies
  read-only, runs `PRAGMA integrity_check`, counts tables. Upload writes manifest
  and files via `StorageService`/`Bun.S3Client` to `BUNSTATION_S3_BUCKET` with
  prefix (`409 STORAGE_NOT_CONFIGURED` without config). Cleanup prunes retention
  and orphan dirs.
- **Agent backups:** `VACUUM INTO` control DB + every `apps/<app>/env/*.env`
  into `<dataDir>/backups/<id>/` with manifest; last N kept. No restore command
  (stop agent, copy DB manually).
- **Schedules/notifications:** `Bun.cron` 5 fields (minute hour day month
  weekday; no seconds). Snapshot `0 3 * * *`, cleanup `30 3 * * *`, agent backup
  `0 4 * * *`; `off` disables; failures logged, never fatal. Failed-deploy
  webhook URL in `settings` (`PUT /notifications`, http/https or empty/null);
  Slack (`hooks.slack.com`) and Discord webhook URLs get `{ text }` /
  `{ content }` chat messages, other URLs POST
  `{ event: "deploy.failed", deploymentId, appId, environment, ref, sha,
trigger, error, startedAt, finishedAt, sentAt }` with 5 s timeout; delivery
  failures logged, never fail the deploy. Test posts `{ event: "test", ... }`
  or the chat test message.
- **VPS health:** `SystemHealthService` (`services/system-health.ts`) samples
  CPU (`/proc/stat` deltas, `os.cpus()` fallback), memory (`/proc/meminfo`
  MemAvailable, `os` fallback), `statfs` on `DATA_DIR`, the bytes under each
  `apps/<app>/` and each app's memory (`measureMemory`: cgroup
  `memory.current` of the app's units on systemd via `cgroupAppMemory`,
  child-process RSS locally). `GET /system/health` returns the latest sample
  (apps with `bytes` + `memoryBytes`) plus an in-memory ring buffer of the
  last 100 points (no DB writes, no timers); the dashboard polls every 3 s
  while the Health view is open.
- **Agent upgrades:** `UpdatesService` (`services/updates.ts`) checks
  GitHub `releases/latest` (stored GitHub token if connected, 5 min cache)
  and reports `GET /system/update` / `POST /system/update/check` with
  `upgrading` + `upgradeRelease` held for `busyMs` (5 min);
  `POST /system/upgrade` returns 202 and starts a detached
  `systemd-run --no-block --collect --unit bunstation-upgrade` bash script
  from `<dataDir>/upgrade.sh` (root 0600) with `Bun.spawnSync` failing on a
  non-zero `systemd-run` exit, only when `/meta` says `upgradeSupported`
  (root under systemd, `INVOCATION_ID` set, with
  `/opt/bunstation/bunstation.aot`). The script fails closed: asset +
  `SHA256SUMS` are required,
  checksum verified, `bunstation.aot` backed up to `.prev`, replaced with
  `install` + `mv`, restarted (a non-zero restart command still waits for
  health), wait for health with the new version, and roll back with an
  atomic `mv` of a copied `.prev` if health or the version check fails.
  `BUNSTATION_REPO` (default `rifaldhiaw/Bunstation`) is recorded in
  `agent.env` by `scripts/install.sh`. The dashboard station plate shows
  the available release, a confirm dialog (4 min wait), resumes the upgrade
  view from `upgrading` after a reload, and reloads when health reports the
  new version; otherwise it shows the installer command. Injection: `fetch`,
  `spawn`, `now`, `token`, `supported`, paths via `UpdatesServiceOptions`.
- **Secrets:** `SecretBox` AES-256-GCM (`secrets.key`, 0600) encrypts Cloudflare
  API/tunnel tokens, GitHub token/secret and app env values. Deploy tokens are
  random, stored only as SHA-256 hashes, shown once. Never log/return raw secrets.

## Testing rules

- Every feature has `bun:test` coverage in `apps/agent/test/`. Tests are offline:
  inject fake `fetch`/`run`/scheduler/supervisor via service options; never call
  real Cloudflare, GitHub, S3, systemd, SSH or `cloudflared`. `pipeline.test.ts`
  intentionally runs real `bun install`, `bun run build` and app processes with
  local fixtures.
- Reuse existing fakes (`FakeCloudflare`, `FakeGitHubApi`, fake `RunCommand`,
  `FakeSystem`, fake storage client/scheduler). Keep port ranges disjoint:
  pipeline `24000–24099`, systemd `25000–25099`, front door `27101+`; other
  suites use 20000/20500/21000/22000/23000 ranges. Use `mkdtempSync` dirs and
  clean up in `afterEach`/`finally`.
- `pipeline.test.ts`: `disposeHarness` calls `pipeline.shutdown()` (closes
  front-door listeners) and `supervisor.stopAll()`; keep this or the next test's
  front door fails to bind. Never leave servers, front doors or child processes
  running. HTML fixture tests fetch pages and resolve their script/stylesheet
  URLs against the page URL like a browser, across source, bundle and AOT.
- `expectHttpError` (`test/helpers.ts`) asserts status/code; `waitFor` waits for
  process conditions; server suites use `startTestStation` (`test/helpers.ts`)
  for the temp data dir, in-memory DB, core and both servers. `client.test.ts`
  drives `apps/ui/src/lib/api.ts` against the agent (and the GitHub webhook
  flow); `http.test.ts` pins REST paths, statuses, envelopes, 405s and SSE.

## Conventions

- TypeScript strict (`strict`, `noUncheckedIndexedAccess`); explicit `.ts`
  imports, `import type` for types, workspace package `@bunstation/shared`.
  `bun fmt` is the style authority (double quotes, semicolons, 2-space,
  trailing commas). Services own validation/rules with injected deps; routes
  stay thin. No new dependencies unless asked; no Zod/Valibot.
- UI: React function components + hooks, plain CSS under `apps/ui/src/styles/`
  (layered: `tokens`, `fonts`/`base`, `layout`, `components/*`, `utilities`),
  no UI/CSS dependencies. Style with the Tailwind-lite utilities in
  `styles/utilities.css` (`flex`, `grid-cols-2`, `gap-14`, `mt-16`, `text-12`,
  `text-ink-2`, `lt-900:grid-cols-1`; spacing suffixes are px) plus shared
  components (`btn`, `field`, `card`, `list-card`, `facts`, `notice`,
  `table-wrap`, `dialog-*`). New views compose those in TSX; add CSS only for
  a reusable component or a state utilities cannot express. All network calls
  in `apps/ui/src/lib/api.ts`. Use existing views/classes (`loading-note`,
  `empty-note`, `ErrorBanner`, `form-error`, `env-saved`); add station views
  in `apps/ui/src/App.tsx`/`apps/ui/src/components/TopBar.tsx`.
  `lib/app-form.ts` holds the app draft, shape, artifact and deploy-mode
  choices, validation, API error mapping and plan summary shared by
  `setup/NewAppDialog.tsx` (three steps plus a CI token step: repo/name/root
  with repo inspection; How it runs with a confirmed plan or one plain
  question for ambiguous repos — React Router SPA vs server, Vite static vs
  server, unknown — and a Change app type override; Deploy and environment
  with push/CI readiness, env template and plan notice; artifact mode only
  under Advanced for Bun servers, Nitro/Fullstack start-script lock Source)
  and `sections/AppSettingsSection.tsx`; `components/AppFormFields.tsx`,
  `Choice.tsx` and `Disclosure.tsx` render them. Follow
  `apps/ui/DESIGN.md` (paper/ink/tangerine, one bold env pair, quiet tables;
  dark only logs/revealed tokens).
- Landing page CSS: plain CSS under `site/styles/`, linked only through
  `site/styles/main.css` (layered: `tokens`, `fonts`/`base`, `layout`,
  `components/*` per section, `motion`, `utilities`; no build step). Edit the
  matching `site/styles/components/` file for a `site/index.html` section and
  keep its states and responsive `@media` rules in that same file (shared
  pieces: `buttons.css`, `sections.css`, `lamp.css`; keyframes and
  reduced-motion in `motion.css`; fonts stay in `site/fonts/`, referenced as
  `../fonts/` from `fonts.css`).
- Adding an API route: add the entry to `ManagementRoutes`/`DeployRoutes` in
  `packages/shared/src/api.ts` → register it in the `api.ts` route table with
  validation in the service → `apps/ui/src/lib/api.ts` method using the same
  route key (one generic `request()` is typed by the route map) → service test
  - `http.test.ts` for paths/statuses/envelopes/405s, and `client.test.ts`
    when the dashboard client method changes.
- Adding a service: construct in `createCore` (`server.ts`), expose on
  `AgentCore`, pass options/env from `index.ts`, inject fakes in tests. Keep
  `createCore` sync and side-effect-light (front doors restored once).
- Use `newId()`/`nowIso()` (`lib/ids.ts`), `appPaths()` (`lib/paths.ts`),
  `SecretBox` (`lib/secrets.ts`) for secrets, `HttpError` helpers for failures.
  Never hand-edit `dist/`, `node_modules/`, `.data*` or `.tools/`.
- Git: don't commit, branch, push or open PRs unless asked. When asked, keep
  focused commits using `feat: ...`/`fix: ...`/`docs: ...`/`dev: ...`, no
  signatures or tool attributions.

## Decisions and boundaries

- **Plain REST router + shared types** (no oRPC/Zod/Valibot): validation in
  services, one small `Router` and a type-only route map (`packages/shared/src/api.ts`)
  keep the AOT small (~3.8 MB); wrong routes/params/bodies/responses fail
  `bun check`, and `http.test.ts` / `client.test.ts` pin paths, statuses and
  envelopes. Revisit only if a generated OpenAPI document is needed.
- **"Separate per-env secret files"** means existing per-environment root-owned
  env files (`apps/<app>/env/*.env`, including `production-blue/green.env`),
  encrypted DB values and agent backups; no separate mechanism in v1.
- **Out of v1:** container runtimes, managed Postgres/Redis addons,
  direct-domain HTTPS, one-click catalog, teams/roles, PR previews, autoscaling,
  non-Bun builds, automated agent-backup restore, automatic snapshot upload.

## Verify outside this repo

`./scripts/vm.sh` runs an Ubuntu 24.04 Lima VM (`brew install lima`; needs
network): `test` runs the full check and build on Linux, `smoke` installs the
local AOT as `bunstation.service` and checks meta/upgradeSupported, the
dashboard and the CORS guard, `upgrade` installs a published release with
`scripts/install.sh` and upgrades it through `POST /system/upgrade` (same
version tests the helper; pass consecutive tags when available). It does not
cover Cloudflare, GitHub or S3.

Local tests use fakes; verify for real before shipping: systemd VPS
(`bunstation.service`, app/tunnel units, builder scope/user, chown,
`cloudflared`), Cloudflare account/tunnel/custom domains, GitHub OAuth/webhooks
and private codeload downloads, Bun runtime download/SHA-256, S3-compatible
upload, and GitHub Pages deploy (push `main`; landing page at
`https://rifaldhiaw.github.io/bunstation/`).
