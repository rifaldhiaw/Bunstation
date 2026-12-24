# Bunstation dashboard design

The dashboard and the landing page in `site/` share one identity: the
one-person studio. The dashboard is the working side of the same tool, so
it uses the same paper, ink, tangerine signal and rounded forms as the
page, not a separate admin look.

## Who it is for and what it must do

A solo developer running several Bun apps on one VPS. The job: see what
is live on which port, deploy a commit to staging, promote that release
to production, read the build log, manage env vars and deploy tokens, and
recover quickly when a deploy fails. It is used through an SSH tunnel (or,
optionally, at `bunstation.<zone>` behind Cloudflare Access), so it is a focused
control desk, not a marketing page.

## Direction: top bar, paper sheet, clear sides

- **Ground:** paper `#f3f4ef`, flat, with the working sheet on white
  rounded cards. No dot grid, no cream, no gradient washes.
- **Top bar:** a slim sticky bar on paper with a hairline below it, max
  1240px and aligned with the sheet. The ink and tangerine mark and the
  wordmark sit at the left; the brand goes to the Apps screen. On the right
  are **Apps**, **Activity**, **Health**, **Cloudflare** and **GitHub**, each
  connection with its dot, **Runtime**, and the orange **New app** pill. There
  is no permanent side column, so the sheet gets the full width.
- **Apps screen:** the home view lists every app as a white row in one
  hairline card: name and repo on the left, and the Preview and Public
  sides with their lamp, hostname, release and port on the right. Choosing
  a row opens the app. The station plate (Bunstation version, Bun, control
  port, deploy API port, and a quiet **Check for updates** action) sits at
  the bottom of the Apps screen: when a newer release exists it adds a
  notice with an orange **Upgrade** button (confirm dialog, rolls back on
  failed health; the CLI command when the agent cannot upgrade itself). On
  narrow screens the rows stack the environment sides under the name.
- **Routes:** navigation lives in the hash, so refresh, Back/Forward and
  bookmarks work: `#/apps`, `#/apps/<id>`, `#/apps/<id>/logs`,
  `#/apps/<id>/logs/<env>`, `#/apps/<id>/settings`, `#/activity`, `#/health`,
  `#/cloudflare`, `#/github` and `#/runtime`. An unknown app id lands back on
  `#/apps`.
- **Signals:** orange is reserved for actions that move something (New
  app, promote, deploy, create, save) and for focus rings. Filled orange
  controls carry ink text on `--signal-fill`; `--signal` stays for the
  mark, rules and rings. Green marks health: live lamps, the production
  edge and the Public sign. Amber is for building, red for failed, gray
  for queued, superseded and never.
- **Environments are the one bold pair:** staging is a dashed gray card
  with an outlined **Preview** sign (eye); production is a green-edged
  card with a green left marker and a solid green **Public** sign
  (globe). Each card shows the hostname with a quiet icon that opens the
  environment URL in a new tab when Cloudflare is connected, the loopback
  port and release, the latest deploy, and a full-width action:
  **Deploy to staging** is quiet, **Promote staging release** turns
  orange when a staging release can move to production.
- **First-run setup:** when no app exists and setup has not been skipped,
  the Apps screen is a setup sheet instead of the empty state: a compact
  station-ready strip (Bunstation and Bun versions, control port, deploy
  API port), then three numbered steps in one white card, in order:
  Connect Cloudflare,
  Connect GitHub, Add your first app. The next unfinished step is open with
  a tangerine number; done steps carry a green check and collapse to a done
  line; later steps are outlined rings. Only the open step shows its form or
  button, and the connect forms are the same ones on the Cloudflare and
  GitHub pages. After the steps a quiet **Optional, anytime** card links to
  failed-deploy alerts (Activity) and Bun runtimes (Runtime). **Skip setup**
  leaves the plain empty state, with a way back to the guide; the guide
  disappears as soon as an app exists.
- **Quiet everywhere else:** tables, white cards with hairline rules and
  pill controls do the work. Logs and the revealed token value are the
  only dark blocks, like the log in the landing page demo.

## App page: three tabs, nothing buried

The app header is the name and repo. Under it, **Overview**, **Logs** and
**Settings** sit as pill tabs in a sticky bar just below the top bar,
with a blurred paper backdrop, so they stay reachable while a long log
or token table scrolls. There is no need to scroll to the bottom of the
page to reach env vars or tokens.

- **Overview** is the daily screen: the two environment cards and their
  actions, the staging deploy form when open, the Versions table with each
  release's build mode (Static, Source, Bundle, AOT) and promote and rollback,
  and the Deploys table with an expanding log.
  Each environment card links to its running logs.
- **Logs** is the running app's stdout and stderr, streamed live while
  the tab is open. A Staging/Production switch picks the environment, the
  dark pane follows the newest lines with a Pause scroll / Follow live
  control, and production follows whichever blue/green release is
  serving. Build and deploy output stays in the Deploys table.
- **Settings** is configuration: the app spec card (root, entry, health
  path, staging branch), Env vars, Data snapshots, Deploy tokens and the
  Delete app card at the end, away from the daily controls. Data
  snapshots lists what Bunstation kept (time, why, SQLite files and size)
  with a quiet **Take snapshot** action in the section head and a
  **Restore** action per row; restoring asks in a confirm dialog and
  reads back as a status line after the restart.

Changing apps resets to Overview, and Overview, Logs and Settings are
routes under the app's hash. Error banners stay above the active panel.

## Dialogs

Dialogs are native `<dialog>` elements with a blurred backdrop and one
scroll region: the dialog clips its overflow and the body scrolls. The
**Add an app** dialog is wide (`860px`) and three steps plus a CI token
step, in name, then build order: (1) repo URL, app name and an optional Root
directory disclosure, with a quick repo inspection card; (2) **How it runs** —
a confirmed plan from reliable repo signals (Nitro, Bun entry) or one
plain-language question when the repo is ambiguous (React Router SPA vs
server-rendered, Vite static vs server, or unknown), plus shape fields and a
quiet **Change app type** override; (3) **Deploy and environment** — the
Deploys pills (On push, From CI) with readiness, env vars from the detected
template and the plan notice. Artifact mode sits under Advanced settings,
defaults to Source and is only offered for Bun server apps; Nitro and Fullstack
server (package `scripts.start`) run from Source. A CI app ends on the token
step that reveals its deploy token once with a copy-ready curl. Root, entry,
build output, health path and staging branch sit in the relevant step or
**Advanced settings** disclosure with a defaults summary line; errors show
under their field and the first invalid field is focused. App settings reuses the
same pills, shape cards, fields, disclosure and notice, so editing looks
like adding. Confirm dialogs (promote, delete, disconnect) stay `560px`.

## Tokens

| Token            | Value     | Use                                       |
| ---------------- | --------- | ----------------------------------------- |
| `--paper`        | `#f3f4ef` | page ground, active app row               |
| `--white`        | `#ffffff` | top bar menu, cards, tables, inputs       |
| `--ink`          | `#12130f` | text, headings, active pills              |
| `--ink-2`        | `#55594f` | secondary text                            |
| `--ink-3`        | `#6e7267` | hints, table heads, labels, station plate |
| `--line`         | `#e0e3d9` | soft dividers inside cards                |
| `--line-2`       | `#c6cabb` | control borders, staging dashed edge      |
| `--signal`       | `#ff5a2a` | brand mark, rules, focus ring, underlines |
| `--signal-fill`  | `#ff7a52` | filled actions carrying ink text          |
| `--signal-deep`  | `#c4350d` | orange text and link hovers on light      |
| `--night`        | `#10140f` | logs and the revealed token value         |
| `--cream`        | `#eef0e6` | text on night, inverted pills             |
| `--cream-2`      | `#9aa294` | secondary text on night                   |
| `--live`         | `#1a7f52` | live status, production edge, Public sign |
| `--live-bright`  | `#7fe3ab` | live lamps and dots on night              |
| `--building`     | `#d97706` | building lamps                            |
| `--building-ink` | `#b4530a` | building text on light                    |
| `--queued`       | `#6b7280` | queued status                             |
| `--failed`       | `#c3352b` | failed status and errors                  |
| `--danger`       | `#c3352b` | destructive buttons                       |
| `--superseded`   | `#6e7267` | superseded and never statuses on light    |
| `--never`        | `#8d9185` | never-deployed lamp                       |

Type:

- **Archivo** 100–900 for the wordmark, app and view titles,
  section titles, environment names, dialog titles and the brand mark.
  It is a neutral grotesk, quieter than a display face.
- **Instrument Sans** 400–700 for body, labels, buttons, table cells and
  hints.
- **JetBrains Mono** 400/500 for ports, refs, SHAs, tokens, release IDs
  and logs.
- Self-hosted Latin WOFF2 files in `src/fonts` with their SIL Open Font
  License texts; no external font requests, so the dashboard works
  offline through an SSH tunnel.

## Layout

The window is one column: a sticky top bar over a working sheet, max
1240px wide, sharing the same gutter. The bar holds the mark and
wordmark, then Apps, Activity, Health, Cloudflare, GitHub, Runtime and New
app. The sheet holds the Apps screen, the app header with the sticky
Overview/Settings tabs and the active panel, or the selected station
view. **Activity** is a global newest-first deploy table; **Health** holds
the live CPU, memory and data-disk cards with a short trend and the
storage-by-app list, polled every 3 seconds; **Cloudflare**
holds the connect form or the zone plate, hostnames table, deploy ingress and
dashboard access (off by default; Cloudflare Access on an editable
`bunstation.<zone>` hostname);
**GitHub** holds the token connect form or the account plate,
webhook URL, webhook table and sync/disconnect actions.

Below 1020px the environment cards stack, and the Apps rows put the
environment sides under the app name. Below 900px the bar is 56px, the
gutter 16px, and the bar links tighten. Below 720px the top bar keeps
the brand and **New app**, and the destinations move to a fixed bottom
tab bar (Apps, Activity, Health, Cloudflare, GitHub, Runtime) with the same
active pill; the sheet leaves room for it. Below 520px the Apps row
sides stack one per line and below 380px the wordmark hides to keep the
bar room. Tables scroll inside their rounded card; forms go single
column; dialogs fit the viewport.

## Styling system

The dashboard CSS in `src/styles/` is split by layer, imported in cascade
order from `src/styles/main.css`:

- **tokens** (`tokens.css`): custom properties only.
- **base** (`fonts.css`, `base.css`): self-hosted fonts, reset and element
  defaults.
- **layout** (`layout.css`): page frame and container.
- **components** (`components/*.css`): reusable components, each file keeping
  its own responsive rules; `components/motion.css` holds the reduced-motion
  overrides.
- **utilities** (`utilities.css`): atomic Tailwind-lite utilities plus their
  responsive variants at the bottom.

The layer order (`tokens, base, layout, components, utilities`) does the
overriding, so utilities win over component defaults and no `!important` is
needed. Utilities are hand-written, no dependencies:

- **Spacing:** suffix is pixels, `p-18`, `px-20`, `mt-26`, `gap-14`,
  `gap-x-24`, `gap-y-10`, `mt-auto`.
- **Layout:** `flex`, `inline-flex`, `flex-col`, `flex-wrap`, `grid`,
  `grid-cols-2`, `items-center`, `justify-between`, `min-w-0`, `max-w-820`,
  `w-full`, `hidden`.
- **Type and colour:** `text-12`/`text-135`, `font-medium`/`font-semibold`,
  `text-ink`, `text-ink-2`, `text-ink-3`, `mono`, `nowrap`, `wrap-anywhere`.
- **Responsive:** `lt-<px>:` variants (`lt-900:grid-cols-1`,
  `lt-520:grid-cols-1`) defined in the responsive block at the bottom of
  `utilities.css`; desktop is the default, as before.
- **Components:** buttons, fields, cards (`card`, `list-card`, `list-row`),
  fact grids (`facts`, `facts-plate`), notices (`notice`, `notice--warn`),
  action rows (`actions`), choice cards and pills (`choices`, `choice`,
  `choice-pills`), the advanced disclosure (`disclosure`), tables, dialogs,
  tabs, lamps, environment strips and the setup guide keep their own
  classes.

A new view should compose those utilities and components in TSX and add no
new CSS. Add a component class only when a pattern is reused across views or
needs states (`hover`, `focus`, `data-*`) that utilities cannot express; add
a new utility to the scale in `utilities.css` rather than a one-off rule, and
a new component in its own `components/*.css` file imported from `main.css`.

## Motion, focus and voice

- The only repeating motion is the lamp pulse while a deploy is building
  or queued. It stops under `prefers-reduced-motion`, along with button,
  tab, nav link and app row transitions.
- The dialog is a native `<dialog>` with a blurred backdrop: focus is
  trapped, Escape closes, the first field is focused. Focus rings are
  signal orange throughout.
- Navigation is anchors over hash routes, so links open in a new tab and
  the browser Back button walks the views. Active destinations carry
  `aria-current="page"`.
- Copy is plain and specific: errors say what failed; empty states point
  to the next action; buttons name the action they perform.
- The token reveal is the one orange-edged card in the sheet: a white
  card with a night value block, shown once, with the copy button
  focused.

## Why not the defaults

It avoids the usual generated-dashboard kit: no dark full-height sidebar,
no drafting-paper dot grid, no ticket stubs or condensed signage, no
uniform card grid with a soft shadow under everything, no all-caps
eyebrows or middle-dot metadata, no arrow suffixes on buttons. The two
environment signs carry meaning (Preview vs Public), and the green
production edge says healthy rather than warning. The studio vocabulary
comes from the product's actual units (apps, environments, ports, refs,
releases, logs).
